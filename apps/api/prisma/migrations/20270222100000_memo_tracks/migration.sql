-- Per-speaker tracks (#1415, docs/features/89 § Separate tracks): one jsonb
-- holding `MemoTrack[]`, the manifest of a recording that arrived as separate
-- tracks. NULL — not `[]` — is "no manifest": the mixed file takes the existing
-- diarization path, and an empty list means the same thing to the reader.
--
-- Additive and reversible: it adds no row, constraint or index, existing memos
-- read NULL (no manifest), and a rollback drops the column. No backfill.
ALTER TABLE "memos" ADD COLUMN     "tracks" JSONB;
