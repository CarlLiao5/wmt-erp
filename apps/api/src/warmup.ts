import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Self-warm the two-tier response cache (L1 in-process, L2 Redis) right after
 * the API starts listening, so the first real user of each analytics endpoint
 * hits a warm L2 instead of paying the cold cross-province aggregate query.
 *
 * Why self-request over a cron: it needs no external scheduler and no stored
 * token — it logs in as the built-in admin over loopback on every boot and
 * issues ordinary GETs against this process, so the requests flow through the
 * normal middleware stack (including cachePaths) and populate L1 + L2 exactly
 * as a user request would.
 *
 * Caveat: the cache key varies by `${tenantId}|${role}` (see app.ts
 * cacheScopeVary), so an admin-keyed warm entry is only served to other admin
 * sessions. It covers the most common (admin) case; non-admin roles still get
 * their own entry on first use.
 *
 * Every step fails open: any error is logged and warming stops quietly, never
 * affecting request serving.
 */

// The seven analytics routes worth pre-warming. `storeId` is interpolated per
// store so each store gets its own cache key, mirroring how the UI queries.
const WARM_ROUTES: Array<{ name: string; path: (storeId: string, from: string, to: string, month: string) => string }> = [
  { name: 'dashboard', path: (s, f, t) => `/api/dashboard?storeId=${s}&from=${f}&to=${t}` },
  { name: 'orders', path: (s) => `/api/orders?storeId=${s}&page=1&pageSize=20` },
  { name: 'items', path: (s) => `/api/items?storeId=${s}` },
  { name: 'inventory', path: (s) => `/api/inventory?storeId=${s}` },
  { name: 'wfs-shipments', path: (s) => `/api/wfs/shipments?storeId=${s}&view=summary` },
  { name: 'wfs-reconciliations', path: (s) => `/api/wfs/reconciliations?storeId=${s}` },
  { name: 'targets-performance', path: (s, _f, _t, m) => `/api/targets/performance?month=${m}&storeId=${s}` },
];

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function loginAdmin(port: number): Promise<string | null> {
  const body = JSON.stringify({
    username: (process.env.ERP_ADMIN_EMAIL ?? 'admin@example.com').trim(),
    password: process.env.ERP_ADMIN_PASSWORD ?? 'admin123',
    tenantId: process.env.DEFAULT_TENANT_ID ?? 'default',
  });
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { data?: { token?: string } };
  return json.data?.token ?? null;
}

async function listStoreIds(port: number): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${port}/api/stores`);
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  return (json.data ?? []).map((s) => s.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * Poll server.address() until the port is bound, or timeout after 10s.
 * Returns the bound port number, or null on timeout.
 */
function resolvePort(server: Server): Promise<number | null> {
  return new Promise((resolve) => {
    const fallback = Number(process.env.PORT ?? 3100);
    let waited = 0;
    const tick = () => {
      const addr = server.address();
      if (addr !== null && typeof addr === 'object') return resolve((addr as AddressInfo).port);
      waited += 200;
      if (waited >= 10000) return resolve(null);
      setTimeout(tick, 200);
    };
    tick();
  });
}

export function startWarmup(server: Server): void {
  // Run detached so boot is never delayed. The port may not be bound yet when
  // this is called (listen() is non-blocking and address() is null until the
  // listening callback fires), so poll for it before issuing any request.
  void (async () => {
    const port = await resolvePort(server);
    if (!port) return void console.log('[warmup] could not resolve listen port, skipping cache warm');
    const now = new Date();
    const from = ymd(new Date(now.getTime() - 30 * 86400000));
    const to = ymd(now);
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    try {
      const token = await loginAdmin(port);
      if (!token) return void console.error('[warmup] admin login failed — cache will not be pre-warmed. Check ERP_ADMIN_EMAIL / ERP_ADMIN_PASSWORD env vars.');
      const stores = await listStoreIds(port);
      if (!stores.length) return void console.log('[warmup] no stores, skipping cache warm');
      const headers = { Authorization: `Bearer ${token}` };
      let warmed = 0;
      for (const store of stores) {
        for (const route of WARM_ROUTES) {
          const url = `http://127.0.0.1:${port}${route.path(store, from, to, month)}`;
          try {
            // Single request per URL: it misses and populates L1 + L2, which is
            // the goal. The response body is discarded.
            await fetch(url, { headers });
            warmed += 1;
          } catch {
            /* individual route failure never aborts warming */
          }
        }
      }
      console.log(`[warmup] warmed ${warmed} endpoint responses across ${stores.length} stores`);
    } catch (e) {
      console.log(`[warmup] skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  })();
}
