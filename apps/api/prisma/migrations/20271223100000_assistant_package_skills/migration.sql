-- Existing immutable versions remain explicit-only. New imports derive this from verified bytes.
ALTER TABLE "skill_package_versions" ADD COLUMN "invocation" JSONB;
ALTER TABLE "assistant_threads" ADD COLUMN "private_package" BOOLEAN NOT NULL DEFAULT false;
