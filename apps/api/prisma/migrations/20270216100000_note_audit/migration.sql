-- The auditor's tables and its lease (#1436, docs/features/88 § The row).
-- Additive and expand-only: three nullable columns on `notes` and two new
-- tables, no foreign keys and no backfill, so the previous release never reads
-- any of it and a rollback drops nothing it wrote. Nothing reads these tables
-- yet — 3.2 walks the workspaces, 3.3 runs the agent, 3.4 persists and reads.
-- `audit_skipped` holds a string[] (the workspaces a capped pass did not read);
-- a `withheld` finding's state is derived on read, never stored.
ALTER TABLE "notes" ADD COLUMN     "audit_claimed_at" TIMESTAMPTZ,
ADD COLUMN     "audit_skipped" JSONB,
ADD COLUMN     "audited_at" TIMESTAMPTZ;

CREATE TABLE "note_references" (
    "id" UUID NOT NULL,
    "note_id" UUID NOT NULL,
    "origin" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "segment_index" INTEGER,
    "document_id" UUID,
    "revision_id" UUID,
    "url" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_references_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "note_findings" (
    "id" UUID NOT NULL,
    "note_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID,
    "document_id" UUID,
    "revision_id" UUID,
    "kind" TEXT NOT NULL,
    "quote" TEXT,
    "segment_index" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_findings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "note_references_note_id_idx" ON "note_references"("note_id");

CREATE INDEX "note_references_document_id_idx" ON "note_references"("document_id");

CREATE INDEX "note_findings_note_id_idx" ON "note_findings"("note_id");

CREATE INDEX "note_findings_workspace_id_idx" ON "note_findings"("workspace_id");

CREATE INDEX "note_findings_document_id_idx" ON "note_findings"("document_id");
