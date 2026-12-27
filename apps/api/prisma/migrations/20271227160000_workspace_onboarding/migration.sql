-- An absent row means no additions. No publication, attempt or answer changes.
CREATE TABLE "workspace_onboarding_drafts" (
    "workspace_id" UUID PRIMARY KEY,
    "revision" UUID NOT NULL,
    "content" JSONB NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL
);
