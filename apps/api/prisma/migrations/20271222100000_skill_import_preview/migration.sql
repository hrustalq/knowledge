-- Existing manual reservations remain valid. Pending previews use the same
-- staging prefix and expiry path, including cleanup by the previous image.
ALTER TABLE "skill_import_jobs"
  ADD COLUMN "preview_state" TEXT,
  ADD COLUMN "preview" JSONB,
  ADD COLUMN "stage_key" UUID,
  ADD CONSTRAINT "skill_import_jobs_preview_check" CHECK (
    ("preview_state" IS NULL AND "preview" IS NULL AND "stage_key" IS NULL) OR
    ("preview_state" IS NOT NULL AND "preview_state" IN ('queued','choices','selected','ready','failed')
      AND "preview" IS NOT NULL AND jsonb_typeof("preview") = 'object')
  );
CREATE UNIQUE INDEX "skill_import_jobs_actor_key" ON "skill_import_jobs" ("created_by", "stage_key");
CREATE INDEX "skill_import_jobs_preview_due" ON "skill_import_jobs" ("preview_state", "expires_at");
