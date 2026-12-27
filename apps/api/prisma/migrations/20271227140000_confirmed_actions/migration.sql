-- One owner, revision lock and erasure boundary for the draft and its outcomes.
-- Older binaries omit this nullable column on both inserts and updates.
ALTER TABLE "questionnaire_attempts" ADD COLUMN "application" JSONB;
