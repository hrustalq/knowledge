ALTER TABLE "code_repositories" ADD COLUMN     "has_inventory" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "requested_at" TIMESTAMPTZ;

ALTER TABLE "connectors" ADD COLUMN     "code_index_issue" TEXT,
ADD COLUMN     "code_indexed_at" TIMESTAMPTZ;

CREATE TABLE "code_repository_files" (
    "repository_id" UUID NOT NULL,
    "path" TEXT NOT NULL,
    "skipped" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "code_repository_files_pkey" PRIMARY KEY ("repository_id","path")
);

CREATE INDEX "code_repositories_requested_at_idx" ON "code_repositories"("requested_at");
ALTER TABLE "code_repository_files" ADD CONSTRAINT "code_repository_files_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "code_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
