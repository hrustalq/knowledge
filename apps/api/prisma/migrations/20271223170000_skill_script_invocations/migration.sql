-- CreateTable
CREATE TABLE "skill_script_invocations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "reserved_at" TIMESTAMPTZ NOT NULL,
    "timeout_ms" INTEGER NOT NULL,
    "output_bytes" INTEGER NOT NULL,

    CONSTRAINT "skill_script_invocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "skill_script_invocations_workspace_id_run_id_idx" ON "skill_script_invocations"("workspace_id", "run_id");

-- CreateIndex
CREATE INDEX "skill_script_invocations_workspace_id_reserved_at_idx" ON "skill_script_invocations"("workspace_id", "reserved_at");
