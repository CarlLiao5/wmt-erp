-- Performance indexes for three slow-query paths identified in the
-- 2026-11-30 production smoke test.
-- Compatible with MySQL < 8.0.31 (no CREATE INDEX IF NOT EXISTS).

-- 1. return_records: listReturnsPage dedup CTE sorts by updated_at DESC
--    inside the window function. The existing scope_date_idx covers the
--    WHERE clause (tenant_id, store_id) but MySQL still has to sort every
--    matching row for ROW_NUMBER(); this index lets it skip that sort.
SET @exists := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'return_records'
    AND index_name = 'return_records_updated_idx'
);
SET @sql := IF(@exists = 0,
  'CREATE INDEX `return_records_updated_idx` ON `return_records` (`tenant_id`, `store_id`, `updated_at` DESC, `id` ASC)',
  'SELECT ''index return_records_updated_idx already exists'''
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2. skus: items endpoint without storeId does WHERE tenant_id=? only.
--    The existing skus_scope_idx starts with (tenant_id, store_id) which
--    helps single-store queries, but a cross-store scan reads every row for
--    all tenants. This narrower index confines the scan to one tenant.
SET @exists := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'skus'
    AND index_name = 'skus_tenant_idx'
);
SET @sql := IF(@exists = 0,
  'CREATE INDEX `skus_tenant_idx` ON `skus` (`tenant_id`)',
  'SELECT ''index skus_tenant_idx already exists'''
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3. wfs_inventory_logs: reconciliations without storeId queries
--    WHERE tenant_id=? AND transaction_time BETWEEN ? AND ?
--    ORDER BY transaction_time. The existing scope_idx leads with
--    (tenant_id, store_id, sku, transaction_time) so the time range can't
--    be used without a storeId. This index covers the cross-store time-range
--    scan directly.
SET @exists := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'wfs_inventory_logs'
    AND index_name = 'wfs_inventory_logs_tenant_time_idx'
);
SET @sql := IF(@exists = 0,
  'CREATE INDEX `wfs_inventory_logs_tenant_time_idx` ON `wfs_inventory_logs` (`tenant_id`, `transaction_time`)',
  'SELECT ''index wfs_inventory_logs_tenant_time_idx already exists'''
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. return_records: cross-store date-range queries filter by
--    pacificReturnDate() which wraps returned_at in CONVERT_TZ — not sargable.
--    The new sargable pre-filter in appendReturnFilters uses a raw returned_at
--    range; this index lets MySQL narrow the scan before evaluating the
--    expensive timezone expression.
SET @exists := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'return_records'
    AND index_name = 'return_records_returned_at_idx'
);
SET @sql := IF(@exists = 0,
  'CREATE INDEX `return_records_returned_at_idx` ON `return_records` (`tenant_id`, `returned_at`)',
  'SELECT ''index return_records_returned_at_idx already exists'''
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
