-- Delayed staging recheck (#1908, milestone 17 "Install and reuse Agent Skills
-- across Knowledge agents", Phase 2 "Source adapters").
--
-- One additive nullable column on skill_import_jobs: when a cancelled job's
-- staging prefix is due for its late-write recheck. A PUT started before its
-- presigned URL expired can finish after the first sweeper purge, so the
-- sweeper clears the marker only after a delayed purge; null outside that
-- window. No existing column or row is rewritten and there is no backfill.

-- AlterTable
ALTER TABLE "skill_import_jobs" ADD COLUMN "staging_recheck_after" TIMESTAMPTZ;
