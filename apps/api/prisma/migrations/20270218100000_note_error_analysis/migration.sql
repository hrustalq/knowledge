-- The note auditor's stored error analysis (#1448, docs/features/88 §
-- Cross-workspace audit). One nullable jsonb holding the last successful
-- pass's `{ wentWrong, cause, fix, findingIds }`; `findingIds` are
-- `note_findings` ids of that pass.
--
-- Additive and reversible: it adds no row, constraint or index, and a rollback
-- drops the column. No backfill — a note audited before this migration reads
-- `errorAnalysis: null`, which is exactly what a note with no analysis says.
ALTER TABLE "notes" ADD COLUMN "error_analysis" JSONB;
