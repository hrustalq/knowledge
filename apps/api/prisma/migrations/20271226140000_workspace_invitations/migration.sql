-- Separate from password setup links. No implicit grants or changes to existing accounts.
CREATE TABLE "workspace_invitations" (
    "id" UUID NOT NULL PRIMARY KEY,
    "workspace_id" UUID NOT NULL,
    "inviter_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "recipient_id" UUID,
    "token_hash" TEXT NOT NULL UNIQUE,
    "role" TEXT NOT NULL CHECK ("role" IN ('viewer', 'editor', 'admin')),
    "project_id" UUID,
    "document_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "revoked_at" TIMESTAMPTZ,
    "accepted_at" TIMESTAMPTZ,
    CHECK ("accepted_at" IS NULL OR ("recipient_id" IS NOT NULL AND "revoked_at" IS NULL))
);
CREATE INDEX "workspace_invitations_workspace_id_email_idx" ON "workspace_invitations" ("workspace_id", "email");
