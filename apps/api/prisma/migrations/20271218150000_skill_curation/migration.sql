-- Attribution follows the source event's own retention. No transcript or derived counts.
ALTER TABLE "assistant_messages" ADD COLUMN "skill_signals" JSONB;
ALTER TABLE "agent_runs" ADD COLUMN "applied_skills" JSONB;
ALTER TABLE "personal_skills"
  ADD COLUMN "curation" TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN "review_after" TIMESTAMPTZ,
  ADD COLUMN "auto_archive" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ai_skills"
  ADD COLUMN "curation" TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN "review_after" TIMESTAMPTZ;
CREATE INDEX "mcp_skill_uses" ON "mcp_tool_calls" ("workspace_id","skill_id","skill_version") WHERE "skill_id" IS NOT NULL;
CREATE INDEX "run_skill_uses" ON "agent_runs" USING gin ("applied_skills" jsonb_path_ops);
CREATE INDEX "reply_skill_uses" ON "assistant_messages" USING gin ("skill_signals" jsonb_path_ops);
