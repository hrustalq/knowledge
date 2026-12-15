-- Mention builders (#1708): the exported names of every file at the connector's
-- head, so `knowledge.symbol-mentions` can claim a page names one. Additive and
-- defaulted, so the previous release ignores the column and a rollback is safe.
-- Nothing to backfill: the next pull of each connector fills it.

-- AlterTable
ALTER TABLE "code_files" ADD COLUMN "exports" TEXT[] DEFAULT ARRAY[]::TEXT[];
