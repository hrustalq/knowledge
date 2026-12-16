-- The context window a model accepts (#1790), in tokens: stored from provider
-- discovery or typed by an admin. Nullable and additive — the previous image
-- ignores the column, so a rollback needs no database step.
ALTER TABLE "ai_models" ADD COLUMN "context_limit" INTEGER;
