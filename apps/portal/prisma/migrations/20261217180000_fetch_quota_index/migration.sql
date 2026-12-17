CREATE INDEX CONCURRENTLY gateway_calls_fetch_quota_idx
ON gateway_calls ("appId", env, "createdAt")
WHERE capability = 'fetch'
  AND outcome NOT IN ('quota_blocked', 'forbidden', 'too_large');
