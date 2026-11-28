-- The note row (docs/features/88, #1407). Additive and expand-only: one new
-- table, no foreign keys and no backfill (its NOT NULL columns start on an
-- empty table), so the previous release never reads it and a rollback drops
-- nothing it wrote.
CREATE TABLE "notes" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "workspace_id" UUID,
    "project_id" UUID,
    "occurred_at" TIMESTAMPTZ,
    "title" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "external_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "stage" TEXT,
    "error" TEXT,
    "transcript" JSONB,
    "language" TEXT,
    "summary" TEXT,
    "audit_scope" JSONB,
    "locale" TEXT NOT NULL DEFAULT 'en',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

-- One note per source record per person; NULLs never collide in PostgreSQL.
CREATE UNIQUE INDEX "notes_owner_id_source_external_id_key" ON "notes"("owner_id", "source", "external_id");

-- The owner's library, newest first.
CREATE INDEX "notes_owner_id_created_at_idx" ON "notes"("owner_id", "created_at");

-- A pinned key's scope and the `/notes` library's workspace filter.
CREATE INDEX "notes_owner_id_workspace_id_idx" ON "notes"("owner_id", "workspace_id");

-- The status sweeps and the list's `?status=` filter.
CREATE INDEX "notes_status_idx" ON "notes"("status");
