-- Portable Agent Skills persistence (#1904, milestone 17 "Install and reuse Agent
-- Skills across Knowledge agents"). Five new tables only: no existing table,
-- column or row is touched, and there is no backfill. Nothing here is an AiSkill
-- or PersonalSkill. The vocabulary (SkillTargetKind, SkillSourceKind,
-- SkillReviewStatus, SkillTaskRole, SkillFileDescriptor, SkillProvenance,
-- SkillPackageErrorCode) lives in packages/contracts/src/ai/skills.ts.
--
-- Hand-written parts: the scope/role/vocabulary CHECKs, the per-target partial
-- unique indexes (null cases are four different predicates), the composite FKs
-- that keep a pointer inside one installation, and the immutability/monotonicity
-- triggers. Scope id columns (workspace_id, project_id, owner_id, created_by,
-- actor_id) carry no foreign keys (house policy: the dev principal has no users
-- row); the only FKs are among these five tables.

-- CreateTable
CREATE TABLE "skill_installations" (
    "id" UUID NOT NULL,
    "target_kind" TEXT NOT NULL,
    "workspace_id" UUID,
    "project_id" UUID,
    "owner_id" UUID,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "active_version_id" UUID,
    "activated_at" TIMESTAMPTZ,
    "task_roles" JSONB NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_installations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_package_versions" (
    "id" UUID NOT NULL,
    "installation_id" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "manifest" JSONB NOT NULL,
    "provenance" JSONB NOT NULL,
    "object_pointers" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_package_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_import_jobs" (
    "id" UUID NOT NULL,
    "target_kind" TEXT NOT NULL,
    "workspace_id" UUID,
    "project_id" UUID,
    "owner_id" UUID,
    "installation_id" UUID,
    "staged_version_id" UUID,
    "source_kind" TEXT NOT NULL,
    "source_locator" TEXT,
    "source_revision" TEXT,
    "status" TEXT NOT NULL,
    "error_code" TEXT,
    "created_by" UUID,
    "expires_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_import_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_review_attempts" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "policy_version" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_review_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_activation_events" (
    "id" UUID NOT NULL,
    "installation_id" UUID NOT NULL,
    "version_id" UUID,
    "action" TEXT NOT NULL,
    "actor_id" UUID,
    "task_roles" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_activation_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "skill_installations_workspace_id_target_kind_idx" ON "skill_installations"("workspace_id", "target_kind");

-- CreateIndex
CREATE INDEX "skill_package_versions_installation_id_idx" ON "skill_package_versions"("installation_id");

-- CreateIndex
CREATE INDEX "skill_import_jobs_installation_id_status_idx" ON "skill_import_jobs"("installation_id", "status");

-- CreateIndex
CREATE INDEX "skill_import_jobs_status_expires_at_idx" ON "skill_import_jobs"("status", "expires_at");

-- CreateIndex
CREATE INDEX "skill_review_attempts_status_idx" ON "skill_review_attempts"("status");

-- CreateIndex
CREATE INDEX "skill_activation_events_installation_id_created_at_idx" ON "skill_activation_events"("installation_id", "created_at");

-- Uniqueness per target, including the null cases: a single unique index over
-- (workspace_id, project_id, owner_id, name) would treat nulls as distinct and
-- let a second built-in / workspace / project row slip through. One partial
-- unique index per target kind.
CREATE UNIQUE INDEX "skill_installations_builtin_name" ON "skill_installations"("name") WHERE "target_kind" = 'built-in';
CREATE UNIQUE INDEX "skill_installations_workspace_name" ON "skill_installations"("workspace_id", "name") WHERE "target_kind" = 'workspace';
CREATE UNIQUE INDEX "skill_installations_project_name" ON "skill_installations"("workspace_id", "project_id", "name") WHERE "target_kind" = 'project';
CREATE UNIQUE INDEX "skill_installations_personal_name" ON "skill_installations"("workspace_id", "owner_id", "name") WHERE "target_kind" = 'personal';

-- The target of the composite FKs that keep a version pointer inside its own
-- installation: (version id, installation id) is unique by construction.
CREATE UNIQUE INDEX "skill_package_versions_id_installation" ON "skill_package_versions"("id", "installation_id");

-- One review attempt per (version, digest, policy): a retry updates the row.
CREATE UNIQUE INDEX "skill_review_attempts_version_digest_policy" ON "skill_review_attempts"("version_id", "digest", "policy_version");

-- AddForeignKey
-- Creation order is deliberate: the installation's own AFTER DELETE actions
-- fire in constraint order, so import jobs are unlinked and activation events
-- are removed before the version cascade runs (the composite FKs back onto
-- skill_package_versions are MATCH SIMPLE and then find no referencing rows).
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "skill_installations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_activation_events" ADD CONSTRAINT "skill_activation_events_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "skill_installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_package_versions" ADD CONSTRAINT "skill_package_versions_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "skill_installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_review_attempts" ADD CONSTRAINT "skill_review_attempts_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "skill_package_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: a staged version must belong to the same installation. MATCH
-- SIMPLE (the default) lets a row with either column null through.
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_staged_version_fkey" FOREIGN KEY ("staged_version_id", "installation_id") REFERENCES "skill_package_versions"("id", "installation_id") ON UPDATE CASCADE;

-- AddForeignKey: an activation event may name only a version of its own
-- installation (or no version for a disable / role change).
ALTER TABLE "skill_activation_events" ADD CONSTRAINT "skill_activation_events_version_fkey" FOREIGN KEY ("version_id", "installation_id") REFERENCES "skill_package_versions"("id", "installation_id") ON UPDATE CASCADE;

-- AddForeignKey: the live version must be a version of THIS installation.
-- Only active_version_id is nulled when the row goes (PG 15+ column list), so
-- deleting an installation cascades without touching the primary key.
ALTER TABLE "skill_installations" ADD CONSTRAINT "skill_installations_active_version_fk" FOREIGN KEY ("active_version_id", "id") REFERENCES "skill_package_versions"("id", "installation_id") ON DELETE SET NULL ("active_version_id") ON UPDATE CASCADE;

-- Hand-written: Prisma cannot express a CHECK. Scope combinations follow
-- SKILL_TARGET_KINDS / SkillTarget in @knowledge/contracts ai/skills.ts:
-- built-in carries no tenant data, workspace needs workspace_id, project needs
-- workspace_id+project_id, personal needs workspace_id+owner_id.
ALTER TABLE "skill_installations" ADD CONSTRAINT "skill_installations_scope_check" CHECK (
  ("target_kind" = 'built-in'  AND "workspace_id" IS NULL     AND "project_id" IS NULL     AND "owner_id" IS NULL) OR
  ("target_kind" = 'workspace' AND "workspace_id" IS NOT NULL AND "project_id" IS NULL     AND "owner_id" IS NULL) OR
  ("target_kind" = 'project'   AND "workspace_id" IS NOT NULL AND "project_id" IS NOT NULL AND "owner_id" IS NULL) OR
  ("target_kind" = 'personal'  AND "workspace_id" IS NOT NULL AND "project_id" IS NULL     AND "owner_id" IS NOT NULL)
);

ALTER TABLE "skill_installations" ADD CONSTRAINT "skill_installations_name_check"
  CHECK (char_length("name") BETWEEN 1 AND 64 AND "name" ~ '^[a-z0-9]+(-[a-z0-9]+)*$');

-- A non-empty subset of SKILL_TASK_ROLES: activation with no valid role is
-- impossible, and the roles are explicit installer data, never package bytes.
ALTER TABLE "skill_installations" ADD CONSTRAINT "skill_installations_task_roles_check"
  CHECK (jsonb_typeof("task_roles") = 'array' AND jsonb_array_length("task_roles") >= 1 AND "task_roles" <@ '["documentation","handoff-backend","handoff-frontend","handoff-ui"]'::jsonb);

ALTER TABLE "skill_installations" ADD CONSTRAINT "skill_installations_active_version_check"
  CHECK ("active_version_id" IS NULL OR "activated_at" IS NOT NULL);

ALTER TABLE "skill_package_versions" ADD CONSTRAINT "skill_package_versions_digest_check"
  CHECK ("digest" ~ '^[a-f0-9]{64}$');

ALTER TABLE "skill_package_versions" ADD CONSTRAINT "skill_package_versions_manifest_check"
  CHECK (jsonb_typeof("manifest") = 'array');

ALTER TABLE "skill_package_versions" ADD CONSTRAINT "skill_package_versions_provenance_check"
  CHECK (jsonb_typeof("provenance") = 'object');

ALTER TABLE "skill_package_versions" ADD CONSTRAINT "skill_package_versions_object_pointers_check"
  CHECK (jsonb_typeof("object_pointers") = 'object');

-- Same scope combinations as skill_installations.
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_scope_check" CHECK (
  ("target_kind" = 'built-in'  AND "workspace_id" IS NULL     AND "project_id" IS NULL     AND "owner_id" IS NULL) OR
  ("target_kind" = 'workspace' AND "workspace_id" IS NOT NULL AND "project_id" IS NULL     AND "owner_id" IS NULL) OR
  ("target_kind" = 'project'   AND "workspace_id" IS NOT NULL AND "project_id" IS NOT NULL AND "owner_id" IS NULL) OR
  ("target_kind" = 'personal'  AND "workspace_id" IS NOT NULL AND "project_id" IS NULL     AND "owner_id" IS NOT NULL)
);

-- SKILL_SOURCE_KINDS in @knowledge/contracts ai/skills.ts.
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_source_kind_check"
  CHECK ("source_kind" IN ('github', 'skills-sh', 'skills-hub', 'manual', 'bundled'));

ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_status_check"
  CHECK ("status" IN ('pending-upload', 'staged', 'confirmed', 'failed', 'cancelled'));

-- A staged version is only meaningful inside an installation: MATCH SIMPLE on
-- the composite FK would otherwise let (null installation_id, some
-- staged_version_id) through. Pending uploads (no staged version) stay valid.
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_staged_version_check"
  CHECK ("staged_version_id" IS NULL OR "installation_id" IS NOT NULL);

ALTER TABLE "skill_review_attempts" ADD CONSTRAINT "skill_review_attempts_digest_check"
  CHECK ("digest" ~ '^[a-f0-9]{64}$');

-- SKILL_REVIEW_STATUSES in @knowledge/contracts ai/skills.ts.
ALTER TABLE "skill_review_attempts" ADD CONSTRAINT "skill_review_attempts_status_check"
  CHECK ("status" IN ('pending', 'reviewing', 'passed', 'blocked', 'inconclusive'));

ALTER TABLE "skill_review_attempts" ADD CONSTRAINT "skill_review_attempts_findings_check"
  CHECK (jsonb_typeof("findings") = 'array');

ALTER TABLE "skill_activation_events" ADD CONSTRAINT "skill_activation_events_action_check"
  CHECK ("action" IN ('activated', 'disabled', 'rolled-back', 'roles-changed'));

-- The roles in force after the event, including a role change: non-empty subset
-- of SKILL_TASK_ROLES, same rule as skill_installations.
ALTER TABLE "skill_activation_events" ADD CONSTRAINT "skill_activation_events_task_roles_check"
  CHECK (jsonb_typeof("task_roles") = 'array' AND jsonb_array_length("task_roles") >= 1 AND "task_roles" <@ '["documentation","handoff-backend","handoff-frontend","handoff-ui"]'::jsonb);

-- Hand-written: Prisma cannot express temporal triggers.

-- Versions are immutable bytes metadata: an UPDATE is always refused. DELETE
-- stays allowed, because removing the installation cascades through it.
CREATE FUNCTION "skill_package_versions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'skill_package_versions rows are immutable';
END $$;

CREATE TRIGGER "skill_package_versions_immutable"
BEFORE UPDATE ON "skill_package_versions"
FOR EACH ROW EXECUTE FUNCTION "skill_package_versions_immutable"();

-- Activation is monotonic: once stamped, activated_at cannot be cleared or moved
-- earlier. Clearing active_version_id (a disable) leaves the stamp in place.
CREATE FUNCTION "skill_installations_activation_monotonic"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."activated_at" IS NOT NULL AND (NEW."activated_at" IS NULL OR NEW."activated_at" < OLD."activated_at") THEN
    RAISE EXCEPTION 'activation timestamp must not decrease or be cleared';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "skill_installations_activation_monotonic"
BEFORE UPDATE ON "skill_installations"
FOR EACH ROW EXECUTE FUNCTION "skill_installations_activation_monotonic"();

-- An import job's target and its installation's target are the same tuple,
-- compared null-safely (IS DISTINCT FROM): the per-table scope CHECKs only
-- validate each row on its own and the composite version FK only matches
-- version/installation, so without this a workspace A job could point at
-- workspace B's installation and version.
CREATE FUNCTION "skill_import_jobs_target_matches_installation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inst RECORD;
BEGIN
  IF NEW."installation_id" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT "target_kind", "workspace_id", "project_id", "owner_id"
    INTO inst
    FROM "skill_installations"
   WHERE "id" = NEW."installation_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the installation_id FK reports the missing row
  END IF;
  IF inst."target_kind" IS DISTINCT FROM NEW."target_kind"
     OR inst."workspace_id" IS DISTINCT FROM NEW."workspace_id"
     OR inst."project_id" IS DISTINCT FROM NEW."project_id"
     OR inst."owner_id" IS DISTINCT FROM NEW."owner_id" THEN
    RAISE EXCEPTION 'skill_import_jobs target must match its installation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "skill_import_jobs_target_matches_installation"
BEFORE INSERT OR UPDATE OF "target_kind", "workspace_id", "project_id", "owner_id", "installation_id"
ON "skill_import_jobs"
FOR EACH ROW EXECUTE FUNCTION "skill_import_jobs_target_matches_installation"();

-- The same invariant from the installation side: a scope tuple is stable
-- identity, so an installation's target never changes (no linked-row race).
CREATE FUNCTION "skill_installations_target_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."target_kind" IS DISTINCT FROM OLD."target_kind"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."project_id" IS DISTINCT FROM OLD."project_id"
     OR NEW."owner_id" IS DISTINCT FROM OLD."owner_id" THEN
    RAISE EXCEPTION 'installation target is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "skill_installations_target_immutable"
BEFORE UPDATE OF "target_kind", "workspace_id", "project_id", "owner_id"
ON "skill_installations"
FOR EACH ROW EXECUTE FUNCTION "skill_installations_target_immutable"();

-- Unlinking a job (by hand or by the installation FK's ON DELETE SET NULL)
-- clears staged_version_id together with installation_id, and a staged job
-- that loses its link is cancelled rather than left claiming live staged work.
CREATE FUNCTION "skill_import_jobs_unlink_staged"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."installation_id" IS NOT NULL AND NEW."installation_id" IS NULL THEN
    NEW."staged_version_id" := NULL;
    IF OLD."staged_version_id" IS NOT NULL AND NEW."status" = 'staged' THEN
      NEW."status" := 'cancelled';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "skill_import_jobs_unlink_staged"
BEFORE UPDATE ON "skill_import_jobs"
FOR EACH ROW EXECUTE FUNCTION "skill_import_jobs_unlink_staged"();
