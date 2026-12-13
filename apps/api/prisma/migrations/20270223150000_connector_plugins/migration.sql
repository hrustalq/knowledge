-- CreateTable
CREATE TABLE "connector_plugins" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "plugin_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "manifest" JSONB NOT NULL,
    "artifact" BYTEA NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'repo',
    "source_repo" TEXT NOT NULL,
    "source_commit" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'approved',
    "approved_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ,

    CONSTRAINT "connector_plugins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "connector_plugins_workspace_id_plugin_id_idx" ON "connector_plugins"("workspace_id", "plugin_id");

-- CreateIndex
CREATE INDEX "connector_plugins_workspace_id_status_idx" ON "connector_plugins"("workspace_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "connector_plugins_workspace_id_plugin_id_version_key" ON "connector_plugins"("workspace_id", "plugin_id", "version");

