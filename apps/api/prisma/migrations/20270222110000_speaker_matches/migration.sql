-- The machine's answers (#1416, docs/features/89 § Matches): one jsonb array of
-- `SpeakerMatch[]` per resource, beside `participants`, which is what the
-- recording says rather than what the machine resolved. Phase 1 writes the
-- exact rows (`track`, `metadata`); phase 3 writes `voice` into the same array.
--
-- `notes` gets the column too although nothing writes it until phase 3: the
-- doc's § Operations assigns both to this migration, and one additive migration
-- now beats a second later one. `[]` — not NULL — is "no machine answer", the
-- empty state `participants` already uses.
--
-- Additive and reversible: two columns with a default, no backfill, no index.
-- A rollback drops them.
ALTER TABLE "memos" ADD COLUMN     "speaker_matches" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "notes" ADD COLUMN     "speaker_matches" JSONB NOT NULL DEFAULT '[]';
