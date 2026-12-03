-- Who the recording says was in the room (#1411/#1413, docs/features/89 § Participants):
-- one jsonb holding `MemoParticipant[]`, read on the memo's detail only (the list
-- route omits it). Not nullable: the default backfills every existing row, so the
-- read never meets NULL in the column — an empty list is "nobody was named", which
-- is not the same as "unknown".
--
-- Additive and reversible: it adds no row, constraint or index, and a rollback
-- drops the column. No backfill and no other table.
ALTER TABLE "memos" ADD COLUMN     "participants" JSONB NOT NULL DEFAULT '[]';
