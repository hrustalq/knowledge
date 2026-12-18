ALTER TABLE "assistant_messages" ADD COLUMN "author_id" UUID;

CREATE TABLE "assistant_thread_shares" (
    "thread_id" UUID NOT NULL REFERENCES "assistant_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "user_id" UUID NOT NULL,
    "mode" TEXT NOT NULL CHECK ("mode" IN ('read-only', 'cowork')),
    PRIMARY KEY ("thread_id", "user_id")
);

CREATE INDEX "assistant_thread_shares_user_id_idx" ON "assistant_thread_shares"("user_id");
