-- A note's audio and its work outbox (#1425, docs/features/88 § The row).
-- Additive and expand-only: five nullable/defaulted columns on `notes` and one
-- new table, no foreign keys and no backfill, so the previous release never
-- reads any of it and a rollback drops nothing it wrote. `size_bytes` defaults
-- to 0 for the transcript creates that already exist; `payload` stays null
-- until phase 2.3 has something to carry.
ALTER TABLE "notes" ADD COLUMN     "audio_key" TEXT,
ADD COLUMN     "audio_purged_at" TIMESTAMPTZ,
ADD COLUMN     "content_type" TEXT,
ADD COLUMN     "duration_seconds" INTEGER,
ADD COLUMN     "size_bytes" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "note_jobs" (
    "id" UUID NOT NULL,
    "note_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "payload" JSONB,
    "error" JSONB,
    "started_at" TIMESTAMPTZ,
    "completed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "note_jobs_status_created_at_idx" ON "note_jobs"("status", "created_at");

CREATE INDEX "note_jobs_note_id_idx" ON "note_jobs"("note_id");
