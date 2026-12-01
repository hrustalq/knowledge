-- Who the source system said was in the room (#1474, docs/features/88 § Model):
-- one nullable jsonb holding `{ name }[]`, read on the note's detail only.
--
-- Additive and reversible: it adds no row, constraint or index, and a rollback
-- drops the column. No backfill — a note created before this migration reads
-- `participants: null`, which is what "the source named nobody" says.
ALTER TABLE "notes" ADD COLUMN "participants" JSONB;
