-- Recurring late-write cleanup eligibility for abandoned manual skill
-- staging prefixes (#1908, milestone 17 "Install and reuse Agent Skills
-- across Knowledge agents", Phase 2 "Source adapters", review pass 4).
--
-- Counts completed delayed rechecks so the sweeper can back off from the
-- one-minute sweep cadence to a daily recheck while keeping cleanup
-- eligibility forever instead of clearing it after one extra pass. Existing
-- rows read the default 0; no backfill and no existing column is rewritten.

-- AlterTable
ALTER TABLE "skill_import_jobs" ADD COLUMN "staging_recheck_count" INTEGER NOT NULL DEFAULT 0;
