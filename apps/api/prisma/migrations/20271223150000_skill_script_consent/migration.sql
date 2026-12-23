-- CreateTable
CREATE TABLE "skill_script_policies" (
    "workspace_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "revision" UUID NOT NULL,

    CONSTRAINT "skill_script_policies_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateTable
CREATE TABLE "skill_script_entries" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "installation_id" UUID NOT NULL,
    "active_version_id" UUID NOT NULL,
    "activated_at" TIMESTAMPTZ,
    "active_digest" TEXT NOT NULL,
    "target" JSONB NOT NULL,
    "path" TEXT NOT NULL,

    CONSTRAINT "skill_script_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_script_grants" (
    "entry_id" UUID NOT NULL,
    "grantee" JSONB NOT NULL,
    "audience" JSONB NOT NULL,

    CONSTRAINT "skill_script_grants_pkey" PRIMARY KEY ("entry_id","grantee","audience")
);

-- CreateIndex
CREATE UNIQUE INDEX "skill_script_entry_path" ON "skill_script_entries"("workspace_id", "installation_id", "path");

-- AddForeignKey
ALTER TABLE "skill_script_grants" ADD CONSTRAINT "skill_script_grants_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "skill_script_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing tenants and installations receive no rows. Null activation is release-only.
ALTER TABLE "skill_script_entries" ADD CONSTRAINT "skill_script_entry_activation" CHECK ((
    ("target"->>'kind' = 'built-in' AND "target" = '{"kind":"built-in"}' AND "activated_at" IS NULL)
    OR ("target"->>'kind' IN ('workspace','project','personal') AND "target"->>'workspaceId' = "workspace_id"::text AND "activated_at" IS NOT NULL)
) IS TRUE);
ALTER TABLE "skill_script_entries" ADD CONSTRAINT "skill_script_entry_digest" CHECK ("active_digest" ~ '^[0-9a-f]{64}$');
