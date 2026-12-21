-- Manual skill imports (#1908, milestone 17 "Install and reuse Agent Skills
-- across Knowledge agents", Phase 2 "Source adapters").
--
-- One additive nullable column on skill_import_jobs plus its CHECK: no
-- existing table, column or row is touched, and there is no backfill. The
-- column holds the server-only manual-upload reservation snapshot
-- (`{ form, taskRoles, files: [{ path, sizeBytes, versionId? }] }`): a pasted
-- SKILL.md, a declared folder's files or one ZIP archive, together with the
-- normalized role assignment and expiry recorded at reserve time. It is never
-- returned in a response; the staging bytes themselves live in object storage
-- under skillStagingPrefix(workspace_id, job.id) (#1906).

-- AlterTable
ALTER TABLE "skill_import_jobs" ADD COLUMN "manual_import" JSONB;

-- A manual_import is either absent (every other source kind) or a JSON object
-- envelope; never an array or a scalar. Prisma cannot express a CHECK.
ALTER TABLE "skill_import_jobs" ADD CONSTRAINT "skill_import_jobs_manual_import_check"
  CHECK ("manual_import" IS NULL OR jsonb_typeof("manual_import") = 'object');
