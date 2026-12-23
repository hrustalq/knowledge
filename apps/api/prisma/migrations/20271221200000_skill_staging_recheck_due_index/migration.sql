-- Index for the bounded, ordered recurring staging-recheck batch (#1908,
-- review pass 5): status = cancelled, error_code = staging-expired and
-- staging_recheck_after <= now, ordered by (staging_recheck_after, id) with a
-- LIMIT. Additive index only; no data change.

-- CreateIndex
CREATE INDEX "skill_import_jobs_status_error_code_staging_recheck_after_id_idx"
ON "skill_import_jobs" ("status", "error_code", "staging_recheck_after", "id");
