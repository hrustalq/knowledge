ALTER TABLE "mcp_tool_calls"
    ADD COLUMN "skill_id" UUID,
    ADD COLUMN "skill_version" TIMESTAMPTZ;
