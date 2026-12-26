-- CreateTable
CREATE TABLE "personal_profiles" (
    "user_id" UUID NOT NULL,
    "answers" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "personal_profiles_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "workspace_personalizations" (
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "overrides" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "workspace_personalizations_pkey" PRIMARY KEY ("user_id","workspace_id")
);

-- CreateIndex
CREATE INDEX "workspace_personalizations_workspace_id_idx" ON "workspace_personalizations"("workspace_id");
