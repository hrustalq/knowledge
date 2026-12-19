-- Legacy steps have no known attempt or invocation. Old workers may still append them.
ALTER TABLE "agent_run_steps"
    ADD COLUMN "attempt" INTEGER,
    ADD COLUMN "call_id" UUID;
