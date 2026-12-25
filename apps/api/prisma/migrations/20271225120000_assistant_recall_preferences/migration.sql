CREATE TABLE "assistant_recall_preferences" (
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    CONSTRAINT "assistant_recall_preferences_pkey" PRIMARY KEY ("user_id", "workspace_id")
);
