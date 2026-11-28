-- The person's own notes switch (docs/features/88 § Auth, #1408). Additive and
-- expand-only: one new table, no foreign keys and no backfill, so the previous
-- release never reads it and a rollback drops nothing it wrote. An absent row
-- reads as off; `NOTES_ENABLED` remains the server ceiling.
CREATE TABLE "note_settings" (
    "user_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "note_settings_pkey" PRIMARY KEY ("user_id")
);
