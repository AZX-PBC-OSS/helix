CREATE INDEX CONCURRENTLY gateway_calls_data_write_quota_idx
ON gateway_calls ("appId", env, "createdAt")
WHERE capability = 'data' AND outcome = 'ok'
  AND model IN ('user.put', 'collection.append', 'shared.put');
