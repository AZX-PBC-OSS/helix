-- The browser-binding proof hash for a consent attempt: the callback claims
-- the attempt only when the edge forwards the per-attempt binding secret whose
-- SHA-256 (base64url) matches this column. Nullable because rows written before
-- this migration carry no proof and are refused and burned at the callback.
ALTER TABLE "connection_consent_attempts" ADD COLUMN "browserBindingHash" TEXT;
