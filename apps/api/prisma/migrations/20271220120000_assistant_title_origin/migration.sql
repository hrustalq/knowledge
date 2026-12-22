-- Existing threads and inserts from an older image never opt into generation.
ALTER TABLE "assistant_threads"
  ADD COLUMN "title_origin" TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN "title_version" INTEGER NOT NULL DEFAULT 0;
