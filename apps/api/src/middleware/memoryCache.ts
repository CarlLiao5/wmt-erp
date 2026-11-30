import type { Request, Response, NextFunction } from 'express';
import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';

interface CacheEntry {
  body: unknown;
  expiresAt: number;
}

const store = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<void>>();

// Guard rails so a burst of large endpoints cannot OOM the API. The pricing
// endpoint alone returns ~11MB of JSON, which becomes ~33MB once held as a
// parsed object plus its serialized form. Without a cap, several distinct
// query-parameter combinations evicted nothing and the heap climbed until the
// cgroup killed the process (observed 2026-11-30 12:10, anon-rss 1039MB).
const MAX_ENTRIES = 100;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/** Approximate serialized size of a cached value; oversized entries skip L1. */
function approxBytes(value: unknown): number {
  try { return Buffer.byteLength(JSON.stringify(value)); } catch { return MAX_ENTRY_BYTES + 1; }
}

function evictIfNeeded() {
  while (store.size >= MAX_ENTRIES) {
    // Map preserves insertion order, so the first key is the oldest entry.
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

// Lazy Redis connection shared across all cache instances in this process.
// Only created when REDIS_URL is set; all failures fall back to L1 silently.
let redisClient: Redis | null = null;
let redisFailed = false;

function getRedis(): Redis | null {
  if (redisFailed || !process.env.REDIS_URL) return null;
  if (!redisClient) {
    try {
      redisClient = new Redis(process.env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 500,
        commandTimeout: 200,
        retryStrategy: () => null,
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      redisClient.on('error', () => {
        // Swallow connection errors; L1 memory cache continues to serve.
        redisFailed = true;
      });
      redisClient.connect().catch(() => {
        redisFailed = true;
      });
    } catch {
      redisFailed = true;
      return null;
    }
  }
  return redisClient;
}

export interface MemoryCacheOptions {
  /** Seconds the L1 in-memory entry stays fresh. */
  ttlSeconds: number;
  /** Seconds the L2 Redis entry stays fresh. Falls back to ttlSeconds if omitted. */
  redisTtlSeconds?: number;
  /** Only cache requests whose path starts with one of these prefixes (relative to mount point). */
  prefixes?: string[];
  /** Extra key parts (e.g. resolved visibility scope) so different tenants never share entries. May be async. */
  vary?: (req: Request) => string | Promise<string>;
}

function cacheKey(prefix: string, req: Request, vary: string): string {
  const query = new URLSearchParams(
    Object.entries(req.query).map(([k, v]) => [k, String(v)]),
  ).toString();
  const raw = `${req.baseUrl}${req.path}?${query}|${vary}`;
  return `${prefix}:${createHash('sha1').update(raw).digest('hex')}`;
}

/**
 * Build an Express middleware that applies `memoryCache` only to requests whose
 * path starts with one of `prefixes`. Use this when the target router exposes
 * multiple endpoints and only some are expensive enough to warrant caching.
 */
export function cachePaths(prefix: string, options: MemoryCacheOptions) {
  const inner = memoryCache(prefix, options);
  const prefixes = options.prefixes ?? [];
  return (req: Request, res: Response, next: NextFunction) => {
    if (prefixes.length && !prefixes.some((p) => req.path === p || req.path.startsWith(`${p}/`) || req.path.startsWith(`${p}?`))) {
      return next();
    }
    return inner(req, res, next);
  };
}

/** Session id from the compatibility Bearer token or the HttpOnly cookie. */
export function sessionVary(req: Request): string {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : undefined;
  if (bearer) return bearer;
  const cookie = req.headers.cookie ?? '';
  const match = cookie.match(/(?:^|;\s*)erp_session=([^;]+)/);
  return match?.[1] ?? '';
}

/**
 * Build the cache-key suffix from the resolved commerce visibility scope
 * (tenantId + role + store/sku grants). Using the scope instead of the raw
 * session id means logging out and back in — or a second admin on the same
 * tenant — hits the warm cache instead of re-running the 30s aggregate query,
 * while different roles or store grants still get isolated entries. The
 * function is async because resolving the scope reads the session from the
 * database; memoryCache awaits it before computing the key.
 */
export type ScopeVary = (req: Request) => Promise<string>;

/**
 * Two-tier JSON response cache for read-only analytics endpoints. The
 * production database lives on a different host from the API (cross-province
 * RTT ≈ 100ms), so aggregate dashboards pay that latency on every query.
 *
 * - L1: in-process Map. Sub-millisecond reads; survives between requests.
 * - L2: Redis (same host as MySQL). Survives API restarts so the first user
 *   after a deploy or crash does not re-pay the 30s database query.
 *
 * Reads: L1 → L2 → database. Writes: database → L1 + L2 (async, non-blocking).
 * `inflight` coalesces concurrent misses for the same key so a burst of page
 * opens does not stampede the database with duplicate queries. All Redis
 * failures degrade silently to L1-only.
 */
export function memoryCache(prefix: string, options: MemoryCacheOptions) {
  const { ttlSeconds, redisTtlSeconds = 600, vary } = options;
  const redisKey = (key: string) => `wmterp:cache:v1:${key}`;
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') return next();
    let varyPart = '';
    try { varyPart = (await vary?.(req)) ?? ''; } catch { varyPart = ''; }
    const key = cacheKey(prefix, req, varyPart);
    const now = Date.now();
    const hit = store.get(key);
    if (hit && hit.expiresAt > now) {
      res.setHeader('X-Cache', 'L1-HIT');
      return res.json({ requestId: res.locals.requestId, data: hit.body, error: null });
    }
    const pending = inflight.get(key);
    if (pending) {
      res.setHeader('X-Cache', 'COALESCED');
      return pending.then(() => {
        const entry = store.get(key);
        if (entry && entry.expiresAt > Date.now()) {
          res.setHeader('X-Cache', 'L1-HIT');
          return res.json({ requestId: res.locals.requestId, data: entry.body, error: null });
        }
        return res.status(503).json({ requestId: res.locals.requestId, data: null, error: { message: '上游查询仍在进行，请稍后重试' } });
      }).catch(() => next());
    }
    const originalJson = res.json.bind(res);
    const redis = getRedis();
    const work: Promise<void> = redis
      ? redis.get(redisKey(key)).then((raw: string | null) => {
          if (!raw) return;
          try {
            const parsed = JSON.parse(raw) as { body: unknown };
            // Same cap on the L2→L1 backfill path: a large entry stored in Redis
            // must not be promoted into the process heap past the limit.
            if (Buffer.byteLength(raw) <= MAX_ENTRY_BYTES) {
              evictIfNeeded();
              store.set(key, { body: parsed.body, expiresAt: Date.now() + Math.min(ttlSeconds, 5) * 1000 });
            }
          } catch { /* corrupt entry, ignore */ }
        }).catch(() => undefined)
      : Promise.resolve();
    inflight.set(key, work.then(() => new Promise<void>((resolve) => {
      const done = () => resolve();
      res.on('close', done);
      res.on('finish', done);
    })));
    work.then(() => {
      const entry = store.get(key);
      if (entry && entry.expiresAt > Date.now()) {
        inflight.delete(key);
        res.setHeader('X-Cache', 'L2-HIT');
        return originalJson({ requestId: res.locals.requestId, data: entry.body, error: null });
      }
      res.json = ((payload: unknown) => {
        const body = payload as { data?: unknown; error?: unknown };
        inflight.delete(key);
        if (res.statusCode >= 200 && res.statusCode < 300 && body?.error == null && 'data' in body) {
          // Oversized payloads (pricing alone is ~11MB) skip L1 entirely: holding
          // them resident is what drove the API into the cgroup OOM limit. They
          // still populate Redis (L2), which is on the NAS and not counted
          // against the API memory limit.
          if (approxBytes(body.data) <= MAX_ENTRY_BYTES) {
            evictIfNeeded();
            store.set(key, { body: body.data, expiresAt: Date.now() + ttlSeconds * 1000 });
          }
          if (redis) {
            void redis.setex(redisKey(key), redisTtlSeconds, JSON.stringify({ body: body.data }))
              .catch(() => undefined);
          }
        }
        return originalJson(payload);
      }) as typeof res.json;
      res.setHeader('X-Cache', 'MISS');
      next();
    }).catch(() => {
      inflight.delete(key);
      next();
    });
  };
}

/** Drop every entry with the given prefix (used after sync jobs complete). */
export function invalidateCache(prefix: string) {
  for (const key of store.keys()) if (key.startsWith(`${prefix}:`)) store.delete(key);
  const redis = getRedis();
  if (redis) void redis.keys(`wmterp:cache:v1:${prefix}:*`).then((keys: string[]) => {
    if (keys.length) void redis.del(...keys).catch(() => undefined);
  }).catch(() => undefined);
}
