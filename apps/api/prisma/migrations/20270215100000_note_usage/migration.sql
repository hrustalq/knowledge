-- A note's transcription has no workspace (#1426): its usage row is the owner's.
ALTER TABLE "ai_usage" ALTER COLUMN "workspace_id" DROP NOT NULL;
