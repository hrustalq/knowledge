-- CreateTable
CREATE TABLE "note_ingest_keys" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "secret_cipher" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ,
    "revoked_at" TIMESTAMPTZ,

    CONSTRAINT "note_ingest_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "note_ingest_keys_owner_id_source_idx" ON "note_ingest_keys"("owner_id", "source");

-- CreateIndex
CREATE UNIQUE INDEX "note_ingest_keys_owner_id_source_label_key" ON "note_ingest_keys"("owner_id", "source", "label");
