ALTER TABLE "assistant_threads"
  ADD COLUMN "excluded_from_agent_search" BOOLEAN NOT NULL DEFAULT false;
