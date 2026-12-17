-- Earlier replies and user messages have no breakdown.
ALTER TABLE "assistant_messages" ADD COLUMN "context_usage" JSONB;
