ALTER TABLE connection_providers
  ADD COLUMN "clientAuthentication" TEXT NOT NULL DEFAULT 'client_secret_post',
  ALTER COLUMN "clientSecretMaterial" DROP NOT NULL,
  ADD CONSTRAINT connection_providers_client_authentication_check CHECK (
    ("clientAuthentication" = 'none' AND "clientSecretMaterial" IS NULL)
    OR ("clientAuthentication" IN ('client_secret_post', 'client_secret_basic')
        AND "clientSecretMaterial" IS NOT NULL)
  );
