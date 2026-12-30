-- AlterTable
ALTER TABLE "connectors" ADD COLUMN     "code_submodules" JSONB NOT NULL DEFAULT '[]';

-- CreateTable
CREATE TABLE "code_repositories" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "repo_url" TEXT NOT NULL,
    "branch" TEXT NOT NULL DEFAULT '',
    "head_sha" TEXT,
    "indexed_at" TIMESTAMPTZ,
    "pending_id" UUID,
    "failed" BOOLEAN NOT NULL DEFAULT false,
    "submodules" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "code_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "code_bindings" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "target" TEXT NOT NULL,
    "project_id" UUID,
    "document_id" UUID,
    "folder" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "code_bindings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "code_repository_imports" (
    "repository_id" UUID NOT NULL,
    "importer_path" TEXT NOT NULL,
    "imported_path" TEXT NOT NULL,
    "names" TEXT[],

    CONSTRAINT "code_repository_imports_pkey" PRIMARY KEY ("repository_id","imported_path","importer_path")
);

-- CreateIndex
CREATE INDEX "code_repositories_workspace_id_idx" ON "code_repositories"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "code_repositories_connection_id_repo_url_branch_key" ON "code_repositories"("connection_id", "repo_url", "branch");

-- CreateIndex
CREATE INDEX "code_bindings_project_id_idx" ON "code_bindings"("project_id");

-- CreateIndex
CREATE INDEX "code_bindings_document_id_idx" ON "code_bindings"("document_id");

-- CreateIndex
CREATE UNIQUE INDEX "code_bindings_repository_id_target_folder_key" ON "code_bindings"("repository_id", "target", "folder");

-- AddForeignKey
ALTER TABLE "code_repositories" ADD CONSTRAINT "code_repositories_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_bindings" ADD CONSTRAINT "code_bindings_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_bindings" ADD CONSTRAINT "code_bindings_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_bindings" ADD CONSTRAINT "code_bindings_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "code_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_repository_imports" ADD CONSTRAINT "code_repository_imports_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "code_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
