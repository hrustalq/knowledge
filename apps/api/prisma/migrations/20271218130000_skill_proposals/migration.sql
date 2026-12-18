-- CreateTable
CREATE TABLE "personal_skills" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "personal_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_proposals" (
    "id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "owner_id" UUID,
    "project_id" UUID,
    "key_id" UUID,
    "session_id" UUID,
    "name" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "edit" INTEGER NOT NULL DEFAULT 0,
    "edited_by" UUID,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ,
    "skill_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_revisions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "skill_id" UUID NOT NULL,
    "revision" TIMESTAMPTZ NOT NULL,
    "instructions" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actor_id" UUID,
    "agent_key" TEXT,
    "proposal_id" UUID,
    "restored_from" UUID,

    CONSTRAINT "skill_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "personal_skills_workspace_id_owner_id_name_key" ON "personal_skills"("workspace_id", "owner_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "skill_proposals_operation_id_key" ON "skill_proposals"("operation_id");

-- CreateIndex
CREATE INDEX "skill_proposals_workspace_id_owner_id_created_at_idx" ON "skill_proposals"("workspace_id", "owner_id", "created_at");

-- CreateIndex
CREATE INDEX "skill_proposals_auto_status_created_at_idx" ON "skill_proposals"("auto", "status", "created_at");

-- CreateIndex
CREATE INDEX "skill_revisions_workspace_id_idx" ON "skill_revisions"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "skill_revisions_skill_id_revision_key" ON "skill_revisions"("skill_id", "revision");

-- AddForeignKey
ALTER TABLE "skill_proposals" ADD CONSTRAINT "skill_proposals_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "memory_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Expand the source vocabulary without relaxing the provenance check for imports.
ALTER TABLE "ai_skills"
  DROP CONSTRAINT "ai_skills_source_check",
  ADD CONSTRAINT "ai_skills_source_check" CHECK (
    "source" IN ('manual', 'generated', 'repo')
    AND ("source" <> 'repo' OR ("source_connector_id" IS NOT NULL AND "source_path" IS NOT NULL))
  );
