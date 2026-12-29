-- CreateTable
CREATE TABLE "board_tasks" (
    "id" SERIAL NOT NULL,
    "project_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "tags" TEXT[],
    "release_id" UUID,
    "parent_id" INTEGER,
    "blocked_by" INTEGER[],
    "related" INTEGER[],
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "board_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_BoardTaskToDocument" (
    "A" INTEGER NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_BoardTaskToDocument_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "board_tasks_project_id_id_idx" ON "board_tasks"("project_id", "id");

-- CreateIndex
CREATE INDEX "board_tasks_release_id_idx" ON "board_tasks"("release_id");

-- CreateIndex
CREATE INDEX "_BoardTaskToDocument_B_index" ON "_BoardTaskToDocument"("B");

-- AddForeignKey
ALTER TABLE "board_tasks" ADD CONSTRAINT "board_tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_tasks" ADD CONSTRAINT "board_tasks_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "release_tags"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_BoardTaskToDocument" ADD CONSTRAINT "_BoardTaskToDocument_A_fkey" FOREIGN KEY ("A") REFERENCES "board_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_BoardTaskToDocument" ADD CONSTRAINT "_BoardTaskToDocument_B_fkey" FOREIGN KEY ("B") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
