-- Existing drafts inherit the built-in rules until an editor supplies its own.
ALTER TABLE "admin_questionnaire_draft" ADD COLUMN "rules" JSONB;
