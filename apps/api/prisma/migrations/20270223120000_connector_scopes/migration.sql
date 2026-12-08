-- Repository scopes (#1663, docs/features/91): the scope rows, the run history
-- session 2.2 writes, and the two provenance columns on connectors.
-- Additive only: every existing connector keeps scope_id = NULL and
-- scope_paused = false, and the previous image ignores both columns.

-- CreateTable
CREATE TABLE "connector_scopes" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "project_id" UUID NOT NULL,
    "parent_id" UUID,
    "category" TEXT NOT NULL DEFAULT 'other',
    "provider" TEXT NOT NULL,
    "scope_type" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "recursive" BOOLEAN NOT NULL DEFAULT true,
    "include" JSONB NOT NULL DEFAULT '[]',
    "exclude" JSONB NOT NULL DEFAULT '[]',
    "include_archived" BOOLEAN NOT NULL DEFAULT false,
    "include_forks" BOOLEAN NOT NULL DEFAULT true,
    "pipeline" JSONB,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sync_interval_minutes" INTEGER,
    "locked_at" TIMESTAMPTZ,
    "last_reconciled_at" TIMESTAMPTZ,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_scope_runs" (
    "id" UUID NOT NULL,
    "scope_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "added" INTEGER NOT NULL DEFAULT 0,
    "resumed" INTEGER NOT NULL DEFAULT 0,
    "paused" INTEGER NOT NULL DEFAULT 0,
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    "errors" JSONB,
    "started_at" TIMESTAMPTZ,
    "finished_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_scope_runs_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "connectors" ADD COLUMN     "scope_id" UUID,
ADD COLUMN     "scope_paused" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "connector_scopes_workspace_id_idx" ON "connector_scopes"("workspace_id");

-- CreateIndex
CREATE INDEX "connector_scopes_connection_id_idx" ON "connector_scopes"("connection_id");

-- CreateIndex
CREATE INDEX "connector_scopes_project_id_idx" ON "connector_scopes"("project_id");

-- CreateIndex
CREATE UNIQUE INDEX "connector_scopes_connection_id_kind_scope_type_external_id__key" ON "connector_scopes"("connection_id", "kind", "scope_type", "external_id", "project_id");

-- CreateIndex
CREATE INDEX "connector_scope_runs_scope_id_created_at_idx" ON "connector_scope_runs"("scope_id", "created_at");

-- CreateIndex
CREATE INDEX "connectors_scope_id_idx" ON "connectors"("scope_id");

-- AddForeignKey
ALTER TABLE "connectors" ADD CONSTRAINT "connectors_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "connector_scopes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_scopes" ADD CONSTRAINT "connector_scopes_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_scopes" ADD CONSTRAINT "connector_scopes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_scope_runs" ADD CONSTRAINT "connector_scope_runs_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "connector_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
