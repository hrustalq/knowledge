BEGIN;

-- A current identity cannot prove which subject opened an older session.
-- Leave existing rows null and use the legacy logout rules for them.
ALTER TABLE "sessions" ADD COLUMN "idp_subject_hash" TEXT;
ALTER TABLE "sso_auth_requests" ADD COLUMN "idp_subject_hash" TEXT;

CREATE INDEX "sessions_provider_id_idp_subject_hash_idx"
  ON "sessions" ("provider_id", "idp_subject_hash");
CREATE INDEX "sso_auth_requests_provider_id_idp_subject_hash_idx"
  ON "sso_auth_requests" ("provider_id", "idp_subject_hash");

COMMIT;
