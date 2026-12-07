-- A pending row authorizes one grandfathering pass on an existing install.
-- Fresh databases start closed. Completion consumes the row transactionally.
CREATE TABLE credential_destination_cutover (version integer PRIMARY KEY);
INSERT INTO credential_destination_cutover SELECT 1 WHERE EXISTS (SELECT FROM apps);
REVOKE INSERT, UPDATE ON credential_destination_cutover FROM helix_portal;
GRANT SELECT, DELETE ON credential_destination_cutover TO helix_portal;
