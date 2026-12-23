// ---------------------------------------------------------------------------
// Manual skill imports (#1908, milestone 17 "Install and reuse Agent Skills
// across Knowledge agents", Phase 2 "Source adapters").
//
// The manual source adapter: reserve a short-lived upload handle for a pasted
// SKILL.md, an individual SKILL.md, a folder or one ZIP archive, then finalize
// it into an immutable SkillPackageVersion against a resolved SkillInstallation.
// PostgreSQL (`skill_import_jobs`, `skill_installations`, `skill_package_versions`)
// is the metadata truth; the bytes live in the private versioned bucket under
// server-generated keys — the staging prefix `skillStagingPrefix(workspaceId,
// importId)` at reserve, and the version prefix (`SkillStorageService.storeVersion`)
// at finalize. No client ever names an object key, reads the reservation
// snapshot back, or receives a bucket version id.
//
// All four forms converge on the same two builders before any version is
// stored: `validateSkillTree` produces the manifest and tree digest, and
// `parseSkillManifest` validates SKILL.md. A ZIP is decoded only through
// `decodeSkillZip` (#1907) and then takes that same path; a folder's declared
// files go through `resolveSkillPackageRoot`, the identical root rule #1907
// applies to an archive. Finalize never enables, activates, confirms or
// executes anything: the handle's status is `staged`.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type SkillImportJob } from '@prisma/client';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_MANUAL_IMPORT_FORMS,
  SKILL_MANUAL_IMPORT_TTL_SECONDS,
  SKILL_MANUAL_TEXT_MAX_BYTES,
  validateSkillTargetInput,
  type FinalizeSkillImportRequest,
  type ReserveManualSkillImportResponse,
  type SkillFileDescriptor,
  type SkillProvenance,
  type SkillManualImportForm,
  type SkillManualUploadTarget,
  type SkillPackageErrorCode,
  type SkillPackageReviewResponse,
  type SkillTarget,
  type SkillTargetInput,
  type SkillTaskRole,
  type StagedSkillImportResponse,
} from '@knowledge/contracts/ai/skills';
import { escapeHtml } from '@knowledge/editor-schema/nodes';
import type { Principal } from '../auth/principal.js';
import { lockSubject } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { knowledgeToken } from './skill-script-text.js';
import { pathCarriesCredentialShape, REDACTED_PATH_LABEL, SKILL_PREFLIGHT_POLICY_VERSION } from './skill-preflight.js';
import { parseSkillManifest } from './skill-manifest.js';
import { SkillPolicyService, targetOfInstallation, versionNotFound } from './skill-policy.service.js';
import { MAX_REVIEW_RUNS, originalReviewActor, outstandingReview, reviewEvidence } from './skill-review.js';
import { normalizeSkillTaskRoles } from './skill-roles.js';
import { SkillStorageService, type SkillPackageVersionMetadata } from './skill-storage.service.js';
import { SKILL_STAGING_CLEANUP_PENDING, isSkillManifestPath, skillObjectKey, skillStagingPrefix, SkillStorageTargetError } from './skill-storage.js';
import {
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_TOTAL_BYTES,
  mediaTypeForSkillPath,
  validateSkillTree,
  type SkillTreeEntry,
} from './skill-tree.js';
import { decodeSkillZip, SKILL_ZIP_MAX_ARCHIVE_BYTES } from './skill-zip.js';

/** A resolved manual-import target: the three scopes a client may pick (built-in is never one). */
type ManualTarget = Extract<SkillTarget, { workspaceId: string }>;

/**
 * Internal signal from the version transaction's `attach` callback: the atomic
 * claim matched no pending, unexpired job. Throwing it rolls back the version
 * insertion and lets the caller reconcile against the job's current row.
 */
class SkillImportClaimLost extends Error {
  constructor() {
    super('skill-import-claim-lost');
    this.name = 'SkillImportClaimLost';
  }
}

/** The keys a manual reservation request may carry at its top level. */
const RESERVE_KEYS: readonly string[] = ['workspaceId', 'target', 'taskRoles', 'form', 'text', 'files'];

/** Whether `value` is a plain JSON object (Object or null prototype); arrays and class instances are not. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** Whether a storage client error means the object or object version is absent. */
function isMissingObjectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (candidate.name === 'NoSuchKey' || candidate.name === 'NoSuchVersion' || candidate.name === 'NotFound') return true;
  return candidate.$metadata?.httpStatusCode === 404;
}

/** A refusal from a package validator: the closed contract code and its stable non-empty reason. */
interface PackageRefusal {
  ok: false;
  code: SkillPackageErrorCode;
  reason: string;
}

/** The root layout of a manually declared package: the enclosing folder (null at the root) and the stripped paths. */
export type ManualRootResolution =
  | { ok: true; folderName: string | null; paths: string[] }
  | PackageRefusal;

/**
 * The root rule a manual `file`/`folder` upload shares with #1907's ZIP
 * decoder, applied to declared paths: either `SKILL.md` sits at the package
 * root (every declared path is a root path), or exactly one top-level folder
 * holds `SKILL.md` and every declared file sits under that same folder — which
 * is then stripped from every returned path. No root `SKILL.md` is
 * `missing-skill-md` / `skill-md-missing`; a second top-level candidate (or a
 * root one beside a nested one) is `duplicate-skill-md` /
 * `skill-md-duplicate:<path>`; a file outside the one enclosing folder is
 * `invalid-manifest` / `ambiguous-root`. `paths` follows input order so a
 * caller can pair each stripped path with its declared file.
 */
export function resolveSkillPackageRoot(paths: readonly string[]): ManualRootResolution {
  const hasRootSkill = paths.includes('SKILL.md');
  const topSkills = paths.filter((path) => {
    if (!path.endsWith('/SKILL.md')) return false;
    return !path.slice(0, -'/SKILL.md'.length).includes('/');
  });

  if (hasRootSkill) {
    if (topSkills.length > 0) {
      return { ok: false, code: 'duplicate-skill-md', reason: `skill-md-duplicate:${topSkills[0]}` };
    }
    return { ok: true, folderName: null, paths: [...paths] };
  }
  if (topSkills.length === 0) return { ok: false, code: 'missing-skill-md', reason: 'skill-md-missing' };
  if (topSkills.length > 1) {
    return { ok: false, code: 'duplicate-skill-md', reason: `skill-md-duplicate:${topSkills[1]}` };
  }
  const enclosing = topSkills[0]!.slice(0, -'/SKILL.md'.length);
  const prefix = `${enclosing}/`;
  for (const path of paths) {
    if (!path.startsWith(prefix)) return { ok: false, code: 'invalid-manifest', reason: 'ambiguous-root' };
  }
  return { ok: true, folderName: enclosing, paths: paths.map((path) => path.slice(prefix.length)) };
}

/** One declared file of a manual upload: a package path and its exact byte length. */
interface DeclaredFile {
  path: string;
  sizeBytes: number;
}

/** One file of the reservation snapshot stored in `skill_import_jobs.manual_import`. */
interface SnapshotFile extends DeclaredFile {
  /** Only the server-stored pasted SKILL.md carries this: the bucket version id `putObjectBytesVersioned` recorded. */
  versionId?: string | null;
}

/** The server-only reservation snapshot: what a manual handle was reserved for. */
interface ManualImportSnapshot {
  form: SkillManualImportForm;
  taskRoles: SkillTaskRole[];
  files: SnapshotFile[];
}

/** A validated reservation request: the shared fields plus the form's own payload. */
type ValidatedReservation =
  | {
      workspaceId: string;
      target: SkillTargetInput;
      taskRoles: SkillTaskRole[];
      form: 'text';
      /** The pasted SKILL.md encoded as UTF-8. */
      textBytes: Uint8Array;
    }
  | {
      workspaceId: string;
      target: SkillTargetInput;
      taskRoles: SkillTaskRole[];
      form: 'file' | 'folder' | 'zip';
      /** The declared files (for `zip`, the single archive). */
      files: DeclaredFile[];
    };

/** The 404 every missing, foreign or malformed manual handle answers with — one message, one shape. */
export const importNotFound = (): NotFoundException => new NotFoundException(t('error.skill.import.notFound'));

/** The 403 when the caller may see the target but not manage packages at it. */
export const manageRequired = (): ForbiddenException => new ForbiddenException(t('error.skill.import.manageRequired'));

/** 400 with the localized message and the stable machine reason in `details`. */
export function invalidRequest(reason: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: t('error.skill.import.invalidRequest', { reason }),
    reason,
  });
}

function invalidTarget(reason: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: t('error.skill.import.invalidTarget', { reason }),
    reason,
  });
}

export function invalidTaskRoles(reason: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: t('error.skill.import.invalidTaskRoles', { reason }),
    reason,
  });
}

/** 400 for a refusal of the package validators, carrying the contract code and its reason in `details`. */
function invalidPackage(code: SkillPackageErrorCode, reason: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: t('error.skill.import.invalidPackage', { code, reason }),
    reason,
    packageCode: code,
  });
}

/** 400 when a declared upload never arrived or its exact version vanished. */
function uploadMissing(path: string): BadRequestException {
  return new BadRequestException(t('error.skill.import.uploadMissing', { path }));
}

/** 400 when a stored object's length disagrees with the declared size. */
function sizeMismatch(path: string, expected: number, actual: number): BadRequestException {
  return new BadRequestException(t('error.skill.import.sizeMismatch', { path, expected, actual }));
}

/** 409 when the handle is no longer a pending upload (confirmed, failed or cancelled). */
function notPending(status: string): ConflictException {
  return new ConflictException(t('error.skill.import.notPending', { status }));
}

/** 410 when the handle outlived its expiry. */
export const reservationExpired = (): GoneException => new GoneException(t('error.skill.import.expired'));

/**
 * Validate one reservation body strictly and return its narrowed parts. A
 * value the DTO already refused never reaches here over HTTP; this is the
 * single rule both the route and a direct caller get, with the same localized
 * refusal and stable reason:
 *
 * - a plain object with no unknown top-level key, a UUID `workspaceId`, a
 *   `SkillTargetInput` that names no server-derived id (`validateSkillTargetInput`),
 *   and task roles that normalize non-empty ({@link normalizeSkillTaskRoles});
 * - form `text`: no `files`, a non-empty string `text` whose UTF-8 length is
 *   at most {@link SKILL_MANUAL_TEXT_MAX_BYTES} (`error.skill.import.textTooLarge`);
 * - form `file`: exactly one declared file; `folder`: 1–`SKILL_TREE_MAX_FILES`;
 *   `zip`: exactly one declared file ending `.zip`, at most
 *   `SKILL_ZIP_MAX_ARCHIVE_BYTES`;
 * - every declared file: exactly `{ path, sizeBytes }` (no extra key), a valid
 *   manifest path (`isSkillManifestPath`), no duplicate path, an integer
 *   `sizeBytes` from 0 to `SKILL_TREE_MAX_FILE_BYTES`, the declared count at
 *   most `SKILL_TREE_MAX_FILES` and the running total at most
 *   `SKILL_TREE_MAX_TOTAL_BYTES`;
 * - `file`/`folder`: the declared paths must satisfy
 *   {@link resolveSkillPackageRoot}, answered with `invalidPackage` and the
 *   same code/reason vocabulary a finalize refusal uses.
 */
function validateReservation(input: unknown): ValidatedReservation {
  if (!isPlainRecord(input)) throw invalidRequest('body-not-object');
  for (const key of Object.keys(input)) {
    if (!RESERVE_KEYS.includes(key)) throw invalidRequest(`unknown-key:${key}`);
  }

  const workspaceId = input.workspaceId;
  if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) throw invalidRequest('workspaceId-invalid');
  // PostgreSQL stores UUID columns lowercase and returns them lowercase, while
  // object keys are case-sensitive: every id reaching policy, storage or a
  // comparison is canonicalised here before it is used (#1908).
  const canonicalWorkspaceId = workspaceId.toLowerCase();

  const parsedTarget = validateSkillTargetInput(input.target);
  if (!parsedTarget.ok) throw invalidTarget(parsedTarget.reason);
  const target: SkillTargetInput =
    parsedTarget.target.kind === 'project'
      ? { kind: 'project', projectId: parsedTarget.target.projectId.toLowerCase() }
      : parsedTarget.target;

  const roles = normalizeSkillTaskRoles(input.taskRoles);
  if (!roles.ok) throw invalidTaskRoles(roles.reason);

  const rawForm = input.form;
  if (typeof rawForm !== 'string' || !(SKILL_MANUAL_IMPORT_FORMS as readonly string[]).includes(rawForm)) {
    throw invalidRequest('form-invalid');
  }
  const form = rawForm as SkillManualImportForm;

  if (form === 'text') {
    if (input.files !== undefined) throw invalidRequest('files-not-allowed');
    if (typeof input.text !== 'string' || input.text.length === 0) throw invalidRequest('text-required');
    const textBytes = new TextEncoder().encode(input.text);
    if (textBytes.length > SKILL_MANUAL_TEXT_MAX_BYTES) {
      throw new BadRequestException({
        statusCode: 400,
        message: t('error.skill.import.textTooLarge', { bytes: textBytes.length, limit: SKILL_MANUAL_TEXT_MAX_BYTES }),
        reason: 'text-too-large',
      });
    }
    return { workspaceId: canonicalWorkspaceId, target, taskRoles: roles.taskRoles, form: 'text', textBytes };
  }

  if (input.text !== undefined) throw invalidRequest('text-not-allowed');
  const rawFiles = input.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw invalidRequest('files-required');
  if ((form === 'file' || form === 'zip') && rawFiles.length !== 1) throw invalidRequest('file-count');
  if (form === 'folder' && rawFiles.length > SKILL_TREE_MAX_FILES) throw invalidRequest('too-many-files');

  const files: DeclaredFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const raw of rawFiles) {
    if (!isPlainRecord(raw)) throw invalidRequest('file-not-object');
    for (const key of Object.keys(raw)) {
      if (key !== 'path' && key !== 'sizeBytes') throw invalidRequest(`file-unknown-key:${key}`);
    }
    if (Object.keys(raw).length !== 2) throw invalidRequest('file-fields');

    const path = raw.path;
    if (typeof path !== 'string' || !isSkillManifestPath(path)) throw invalidRequest('path-invalid');
    if (seen.has(path)) throw invalidRequest(`duplicate-path:${path}`);
    seen.add(path);

    const sizeBytes = raw.sizeBytes;
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw invalidRequest('size-invalid');
    }

    if (form === 'zip') {
      if (!path.endsWith('.zip')) throw invalidRequest('zip-path');
      if (sizeBytes > SKILL_ZIP_MAX_ARCHIVE_BYTES) throw invalidRequest('archive-too-large');
    } else {
      if (sizeBytes > SKILL_TREE_MAX_FILE_BYTES) throw invalidRequest(`file-too-large:${path}`);
      totalBytes += sizeBytes;
      if (totalBytes > SKILL_TREE_MAX_TOTAL_BYTES) throw invalidRequest('total-too-large');
    }
    files.push({ path, sizeBytes });
  }

  if (form !== 'zip') {
    const root = resolveSkillPackageRoot(files.map((file) => file.path));
    if (!root.ok) throw invalidPackage(root.code, root.reason);
  }

  return {
    workspaceId: canonicalWorkspaceId,
    target,
    taskRoles: roles.taskRoles,
    form,
    files,
  };
}

/**
 * Read the server-written `manual_import` snapshot back into its typed shape,
 * or null when any field is missing, extra or outside its vocabulary. The
 * column is written only by this service, so a malformed snapshot is a handle
 * that answers like a missing one (never a 500 or a partial read).
 */
function readManualSnapshot(value: unknown): ManualImportSnapshot | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes('form') || !keys.includes('taskRoles') || !keys.includes('files')) return null;

  const rawForm = value.form;
  if (typeof rawForm !== 'string' || !(SKILL_MANUAL_IMPORT_FORMS as readonly string[]).includes(rawForm)) return null;
  const form = rawForm as SkillManualImportForm;

  const roles = normalizeSkillTaskRoles(value.taskRoles);
  if (!roles.ok) return null;

  const rawFiles = value.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null;

  const files: SnapshotFile[] = [];
  const seen = new Set<string>();
  for (const raw of rawFiles) {
    if (!isPlainRecord(raw)) return null;
    const rawKeys = Object.keys(raw);
    if (rawKeys.length < 2 || rawKeys.length > 3) return null;
    if (!rawKeys.includes('path') || !rawKeys.includes('sizeBytes')) return null;
    // A third key is the server-written bucket version and nothing else.
    if (rawKeys.length === 3 && !rawKeys.includes('versionId')) return null;

    const path = raw.path;
    const sizeBytes = raw.sizeBytes;
    if (typeof path !== 'string' || !isSkillManifestPath(path) || seen.has(path)) return null;
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
    seen.add(path);

    const file: SnapshotFile = { path, sizeBytes };
    if (rawKeys.includes('versionId')) {
      const versionId = raw.versionId;
      if (versionId !== null && (typeof versionId !== 'string' || versionId.length === 0)) return null;
      file.versionId = versionId;
    }
    files.push(file);
  }

  if (form === 'text' && (files.length !== 1 || files[0]!.path !== 'SKILL.md')) return null;
  if (form === 'zip' && (files.length !== 1 || !files[0]!.path.endsWith('.zip'))) return null;

  return { form, taskRoles: roles.taskRoles, files };
}

/**
 * Canonicalise the caller's user id before any policy check, target
 * derivation or row filter: PostgreSQL stores UUID columns lowercase and
 * returns them lowercase, and `decideSkillPolicy` compares the principal's
 * user id against a personal target's lowercase owner id verbatim (#1908).
 * Everything downstream of this call sees the same spelling the database
 * returns, including a direct caller whose principal carried uppercase hex.
 */
export function canonicalPrincipal(principal: Principal): Principal {
  const userId = principal.userId.toLowerCase();
  return userId === principal.userId ? principal : { ...principal, userId };
}

/**
 * Whether `error` is Prisma's unique-constraint conflict (P2002): another
 * finalize created the same installation between this call's lookup and its
 * create, so the bounded finalize retry must look the winner up again.
 */
export function isUniqueConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** The server-side scope shape of a validated target input: the owner of `personal` is always the caller. */
export function serverTarget(input: SkillTargetInput, workspaceId: string, principal: Principal): ManualTarget {
  switch (input.kind) {
    case 'workspace':
      return { kind: 'workspace', workspaceId };
    case 'project':
      return { kind: 'project', workspaceId, projectId: input.projectId.toLowerCase() };
    case 'personal':
      return { kind: 'personal', workspaceId, ownerId: principal.userId.toLowerCase() };
  }
}

export function skillDisplayLabel(value: string) {
  if (knowledgeToken.test(value) || pathCarriesCredentialShape(value)) return REDACTED_PATH_LABEL;
  return escapeHtml(value.replace(/[\p{Cc}\p{Cf}]/gu, '�'));
}

export const previewConflict = () => new ConflictException(t('error.skill.import.previewConflict'));

interface PreviewClaim {
  key: string;
  updateInstallationId: string | null;
  provenance: SkillProvenance;
  preview: Prisma.InputJsonValue;
}

@Injectable()
export class SkillImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly policy: SkillPolicyService,
    private readonly skillStorage: SkillStorageService,
  ) {}

  async packageReview(
    principal: Principal, workspaceId: string, versionId: string, operation: 'status' | 'retry',
  ): Promise<SkillPackageReviewResponse> {
    const action = operation === 'retry' ? 'manage' : 'inspect-candidate';
    const version = await this.policy.requireVersion(canonicalPrincipal(principal), action, versionId, {
      workspaceId: workspaceId.toLowerCase(),
    });
    const target = { versionId: version.id, digest: version.digest, policyVersion: SKILL_PREFLIGHT_POLICY_VERSION };
    if (operation === 'retry') {
      const queued = await this.prisma.skillReviewAttempt.updateMany({
        where: {
          ...target, status: 'inconclusive', failureCode: 'transient', runCount: { lt: MAX_REVIEW_RUNS },
          actorId: { not: null }, dueAt: { not: null },
        },
        data: { status: 'pending' },
      });
      if (!queued.count) throw new ConflictException(t('error.skill.import.reviewNotRetryable'));
    }
    const row = await this.prisma.skillReviewAttempt.findUnique({
      where: { versionId_digest_policyVersion: target },
    });
    if (!row) throw versionNotFound();
    // Only the worker writes these reports. Legacy findings have no trusted
    // preflight envelope and are never returned.
    const evidence = row.actorId ? reviewEvidence.safeParse(row).data : undefined;
    const preflight = evidence?.preflight ?? null;
    return {
      ...target,
      status: row.status as SkillPackageReviewResponse['status'],
      preflight: preflight && {
        ...preflight, entries: preflight.entries.map(entry => ({ ...entry, path: skillDisplayLabel(entry.path) })),
      },
      findings: evidence?.findings.map(f => ({ ...f, path: skillDisplayLabel(f.path) })) ?? [],
      coverage: evidence?.coverage ?? null,
      runCount: row.runCount,
      retryAt: row.failureCode === 'transient' ? row.dueAt?.toISOString() ?? null : null,
    };
  }

  /**
   * Reserve one manual upload: validate the request strictly, authorize the
   * resolved target through `SkillPolicyService.decide(principal, 'manage', …)`,
   * insert the `skill_import_jobs` handle and return the presigned PUTs (none
   * for form `text`, whose bytes the server writes itself).
   *
   * Authorization answer: a target the caller may not even discover is the
   * same localized 404 a missing handle gives (the `requireInstallation` hide
   * rule); a visible target the caller may not manage is a localized 403
   * `error.skill.import.manageRequired`. The handle's `id` is generated first
   * so the staging prefix `skillStagingPrefix(workspaceId, importId)` exists
   * before any byte is written; every object key is built from that prefix and
   * the declared manifest path, never from a client-supplied key. One `now`
   * computes the single `expiresAt` for the handle and every upload target;
   * each presigned PUT takes one timestamp — used as its X-Amz-Date — and
   * the exact remaining lifetime. Both instants use the whole-second
   * precision of the signature. A reservation
   * already at expiry refuses to sign (#1908).
   * Form `text` writes its bytes after the row exists: a failed put records a
   * durable cleanup obligation (`cancelled` + `staging-purge-pending`) for the
   * staging sweeper and rethrows — the acknowledgement may have been lost
   * after the object was stored; a failed snapshot update leaves the job
   * `pending-upload` so the staging sweeper expires and purges it.
   */
  async reserveManualImport(principal: Principal, input: unknown): Promise<ReserveManualSkillImportResponse> {
    const validated = validateReservation(input);
    const caller = canonicalPrincipal(principal);
    const target = serverTarget(validated.target, validated.workspaceId, caller);
    const context = { workspaceId: validated.workspaceId };

    const decision = await this.policy.decide(caller, 'manage', target, context);
    if (!decision.allowed) {
      const discover = await this.policy.decide(caller, 'discover', target, context);
      if (!discover.allowed) throw importNotFound();
      throw manageRequired();
    }

    const importId = randomUUID();
    const expiresAt = new Date(Date.now() + SKILL_MANUAL_IMPORT_TTL_SECONDS * 1000);
    // X-Amz-Date and X-Amz-Expires have whole-second precision. Round the
    // upload deadline down once so every URL expires exactly with the handle.
    if (validated.form !== 'text') expiresAt.setUTCMilliseconds(0);
    const stagingPrefix = skillStagingPrefix(validated.workspaceId, importId);

    if (validated.form === 'text') {
      const textBytes = validated.textBytes;
      const reserved: ManualImportSnapshot = {
        form: 'text',
        taskRoles: validated.taskRoles,
        files: [{ path: 'SKILL.md', sizeBytes: textBytes.length }],
      };
      await this.createJob(importId, target, caller, expiresAt, reserved);

      let versionId: string | null;
      try {
        versionId = await this.storage.putObjectBytesVersioned(
          skillObjectKey(stagingPrefix, 'SKILL.md'),
          textBytes,
          mediaTypeForSkillPath('SKILL.md'),
        );
      } catch (error) {
        // The put may have stored the object before its acknowledgement was
        // lost: leave a durable cleanup obligation the staging sweeper retries
        // instead of stranding staging bytes under a `failed` row it never
        // scans (#1908).
        await this.prisma.skillImportJob
          .update({ where: { id: importId }, data: { status: 'cancelled', errorCode: SKILL_STAGING_CLEANUP_PENDING } })
          .catch(() => undefined);
        throw error;
      }
      const stored: ManualImportSnapshot = {
        form: 'text',
        taskRoles: validated.taskRoles,
        files: [{ path: 'SKILL.md', sizeBytes: textBytes.length, versionId }],
      };
      await this.prisma.skillImportJob.update({
        where: { id: importId },
        data: { manualImport: stored as unknown as Prisma.InputJsonValue },
      });
      return {
        importId,
        target: validated.target,
        form: 'text',
        status: 'pending-upload',
        expiresAt: expiresAt.toISOString(),
        uploads: [],
      };
    }

    const files = validated.files;
    const reserved: ManualImportSnapshot = {
      form: validated.form,
      taskRoles: validated.taskRoles,
      files: files.map((file) => ({ path: file.path, sizeBytes: file.sizeBytes })),
    };
    await this.createJob(importId, target, caller, expiresAt, reserved);

    const uploads: SkillManualUploadTarget[] = [];
    for (const file of files) {
      const mediaType = mediaTypeForSkillPath(file.path);
      const signedAt = new Date();
      signedAt.setUTCMilliseconds(0);
      const remainingSeconds = (expiresAt.getTime() - signedAt.getTime()) / 1000;
      if (remainingSeconds < 1) throw reservationExpired();
      const url = await this.storage.presignPut(
        skillObjectKey(stagingPrefix, file.path),
        mediaType,
        remainingSeconds,
        { bindContentType: true, contentLength: file.sizeBytes, signingDate: signedAt },
      );
      uploads.push({
        path: file.path,
        url,
        method: 'PUT',
        headers: { 'Content-Type': mediaType },
        expiresAt: expiresAt.toISOString(),
      });
    }
    return {
      importId,
      target: validated.target,
      form: validated.form,
      status: 'pending-upload',
      expiresAt: expiresAt.toISOString(),
      uploads,
    };
  }

  /**
   * Finalize one manual handle into a staged package version.
   *
   * Rules, in order:
   * 1. the handle is loaded by `(id, workspaceId, createdBy = caller)`; a
   *    missing row, another user's or another workspace's handle, a non-manual
   *    job and a malformed snapshot all answer the same localized 404;
   * 2. the target is rebuilt from the stored row and `decide(manage)` is asked
   *    again — authority revoked since reserve is a localized 403;
   * 3. an expired handle (`expiresAt <= now`) is 410 with no storage read and
   *    no version write;
   * 4. `staged` is an immutable replay: the stored handle is rebuilt from the
   *    job and its version row without reading staging or writing anything;
   *    `confirmed`/`failed`/`cancelled` are a localized 409; only
   *    `pending-upload` proceeds;
   * 5. every declared file is head-checked (missing → 400, job stays
   *    `pending-upload`), its length compared to the declared size (mismatch →
   *    400) and read pinned to the observed object version — a missing version
   *    id is refused like a missing object — and the downloaded length is
   *    checked again; a `text` job reads the recorded bucket version id instead;
   * 6. all four forms run `validateSkillTree` and `parseSkillManifest`; a
   *    `text` package is one root `SKILL.md` (`rootName: null`), a ZIP is
   *    decoded only through `decodeSkillZip`, and `file`/`folder` declared
   *    paths take {@link resolveSkillPackageRoot} — refusals are a localized
   *    400 carrying the validator's code and reason;
   * 7. the installation is resolved by its target tuple + declared name or
   *    created disabled (the reservation's normalized roles), then
   *    `SkillStorageService.storeVersion` finds or creates the version and
   *    claims the job in the same transaction after locking the job row and
   *    sampling the clock only once that lock is held (`status:
   *    'pending-upload'` and `expiresAt > now` are part of the claim). A claim
   *    that matches nothing rolls the version back, reclaims an installation
   *    this call created while it is still unused, and reconciles against the
   *    job's current row: expired → 410, staged winner → its handle, otherwise
   *    409. The installation lookup/create and the version write share one
   *    bounded retry, covering a target reclaimed concurrently and a
   *    uniqueness conflict whose apparent winner was reclaimed before its
   *    recovery read. An existing same-digest version is shared, never
   *    deleted.
   *
   * Never enables, activates, confirms or executes anything; `enabled` stays
   * false and no `skill_activation_events` row is written.
   */
  async finalizeManualImport(
    principal: Principal,
    importId: string,
    input: FinalizeSkillImportRequest,
  ): Promise<StagedSkillImportResponse> {
    const workspaceId = isPlainRecord(input) ? input.workspaceId : undefined;
    if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) throw invalidRequest('workspaceId-invalid');
    if (!UUID_RE.test(importId)) throw importNotFound();
    const caller = canonicalPrincipal(principal);
    const canonicalWorkspaceId = workspaceId.toLowerCase();
    const canonicalImportId = importId.toLowerCase();

    const job = await this.prisma.skillImportJob.findFirst({
      where: { id: canonicalImportId, workspaceId: canonicalWorkspaceId, createdBy: caller.userId },
    });
    if (job === null || job.sourceKind !== 'manual') throw importNotFound();
    const snapshot = readManualSnapshot(job.manualImport);
    if (snapshot === null) throw importNotFound();

    const target = targetOfInstallation(job);
    if (target === null || target.kind === 'built-in' || target.workspaceId !== canonicalWorkspaceId) {
      throw importNotFound();
    }

    const context = { workspaceId: canonicalWorkspaceId };
    const decision = await this.policy.decide(caller, 'manage', target, context);
    if (!decision.allowed) throw manageRequired();

    const expiresAt = job.expiresAt;
    if (expiresAt === null || expiresAt.getTime() <= Date.now()) throw reservationExpired();

    const updateInstallationId = input.updateInstallationId?.toLowerCase();
    if (job.previewState) throw previewConflict();
    if (job.status === 'staged') {
      if (job.installationId === null || job.stagedVersionId === null) throw notPending(job.status);
      if (updateInstallationId && updateInstallationId !== job.installationId) throw previewConflict();
      return this.stagedHandle(job.id, snapshot, job.installationId, job.stagedVersionId, expiresAt);
    }
    if (job.status !== 'pending-upload') throw notPending(job.status);

    const pkg = await this.readManualPackage(job);
    return this.persist(caller, target, job.id, expiresAt, {
      taskRoles: pkg.taskRoles, updateInstallationId, name: pkg.skill.virtualRoot, files: pkg.manifest.files, bytesByPath: pkg.bytesByPath,
    });
  }

  async readManualPackage(job: SkillImportJob) {
    const snapshot = readManualSnapshot(job.manualImport);
    if (!snapshot || !job.workspaceId || job.sourceKind !== 'manual') throw importNotFound();
    const stagingPrefix = skillStagingPrefix(job.workspaceId, job.id);
    const stagedFiles: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const file of snapshot.files) {
      stagedFiles.push({ path: file.path, bytes: await this.readStagedFile(stagingPrefix, snapshot.form, file) });
    }

    const { entries, folderName } = this.packageEntries(snapshot.form, stagedFiles);
    const tree = validateSkillTree(entries);
    if (!tree.ok) throw invalidPackage(tree.code, tree.reason);
    const skillEntry = entries.find((entry) => entry.path === 'SKILL.md');
    if (skillEntry?.bytes === undefined) throw invalidPackage('missing-skill-md', 'skill-md-missing');
    const parsed = parseSkillManifest({ rootName: folderName, bytes: skillEntry.bytes });
    if (!parsed.ok) throw invalidPackage(parsed.code, parsed.reason);

    const bytesByPath = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.bytes !== undefined) bytesByPath.set(entry.path, entry.bytes);
    }

    return { taskRoles: snapshot.taskRoles, manifest: tree.manifest, skill: parsed.manifest, bytesByPath };
  }

  async persist(
    caller: Principal, target: ManualTarget, importId: string, expiresAt: Date,
    pkg: { updateInstallationId?: string; taskRoles: SkillTaskRole[]; name: string; files: SkillFileDescriptor[]; bytesByPath: ReadonlyMap<string, Uint8Array> },
    claim?: PreviewClaim,
  ): Promise<StagedSkillImportResponse> {
    const { taskRoles, name, files, bytesByPath } = pkg;
    const updateInstallationId = claim?.updateInstallationId ?? pkg.updateInstallationId;
    let installation: { id: string; name: string; created: boolean } | null = null;
    let storedVersion: SkillPackageVersionMetadata | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      installation = null;
      try {
        // Both the lookup/create and the version+claim transaction share one
        // bounded retry: a P2002 whose creator was already reclaimed leaves
        // nothing to recover from, and storeVersion can see the installation
        // vanish between the check and its transaction (#1908).
        installation = await this.resolveInstallation(caller, target, name, taskRoles, updateInstallationId);
        storedVersion = await this.stageVersionAndClaim(
          importId,
          target,
          installation.id,
          files,
          bytesByPath,
          updateInstallationId,
          claim,
        );
        break;
      } catch (error) {
        if (installation?.created) await this.reclaimInstallation(installation.id, target, name);
        if (error instanceof SkillImportClaimLost) {
          return this.resolveLostClaim(importId, { taskRoles });
        }
        if (attempt > 0 || !(error instanceof SkillStorageTargetError || isUniqueConflict(error))) throw error;
      }
    }
    if (installation === null || storedVersion === null) throw new SkillStorageTargetError();

    return {
      importId,
      status: 'staged',
      installationId: installation.id,
      versionId: storedVersion.id,
      digest: storedVersion.digest,
      name: installation.name,
      fileCount: files.length,
      taskRoles,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Store (or reuse) the package version and claim the import job in the same
   * transaction: `storeVersion`'s `attach` callback runs under the
   * installation+digest advisory lock, so two handles finalizing the same
   * digest can never observe each other's unclaimed version row and delete it
   * (#1908).
   *
   * The claim locks the job row first (`SELECT … FOR UPDATE`) and samples the
   * clock only after the lock is held: an updateMany bound to a Date captured
   * before waiting on another transaction's row lock could compare expiry
   * against a stale instant and stage an already expired handle. Eligibility
   * (still `pending-upload`, non-null expiry in the future) is checked against
   * the post-lock instant, then the guarded update records `staged`. A failed
   * claim throws {@link SkillImportClaimLost}, rolling the transaction back
   * and purging this call's candidate objects.
   */
  private async stageVersionAndClaim(
    importId: string,
    target: ManualTarget,
    installationId: string,
    manifest: readonly SkillFileDescriptor[],
    bytesByPath: ReadonlyMap<string, Uint8Array>,
    updateInstallationId?: string,
    claim?: PreviewClaim,
  ): Promise<SkillPackageVersionMetadata> {
    const { workspaceId } = target;
    let attached: SkillPackageVersionMetadata | undefined;
    return this.skillStorage.storeVersion({
      workspaceId,
      installationId,
      manifest,
      provenance: claim?.provenance ?? { source: 'manual', locator: null, revision: null, root: null, fetchedAt: new Date().toISOString() },
      bytesByPath,
      attach: async (tx, version, created) => {
        const [current] = await tx.$queryRaw<Array<{ status: string; expiresAt: Date | null; previewState: string | null; createdBy: string | null }>>`
          SELECT "status", "expires_at" AS "expiresAt", "preview_state" AS "previewState", "created_by" AS "createdBy"
          FROM "skill_import_jobs"
          WHERE "id" = ${importId}::uuid
          FOR UPDATE`;
        const now = new Date();
        if (
          current === undefined ||
          current.status !== 'pending-upload' ||
          !current.createdBy ||
          current.expiresAt === null ||
          current.expiresAt.getTime() <= now.getTime()
        ) {
          throw new SkillImportClaimLost();
        }
        if ((current.previewState ?? null) !== (claim ? 'ready' : null)) throw previewConflict();
        const installation = await tx.skillInstallation.findUnique({
          where: { id: installationId }, select: { activeVersionId: true },
        });
        if (!installation) throw new SkillStorageTargetError();
        const unchanged = installation.activeVersionId === version.id;
        if (installation.activeVersionId && !unchanged && !updateInstallationId) {
          throw previewConflict();
        }
        if (claim) {
          // The installation lock in storeVersion serializes first installs,
          // including different digests racing for the same target and name.
          const { source, locator, root } = claim.provenance;
          if (locator) {
            // Different names take different installation locks. Serialize
            // the source as well so an upstream rename cannot fork an install.
            const projectId = target.kind === 'project' ? target.projectId : null;
            const ownerId = target.kind === 'personal' ? target.ownerId : null;
            await lockSubject(tx, JSON.stringify(['skill-source', workspaceId, projectId, ownerId, source, locator, root]));
            const conflict = await tx.skillImportJob.findFirst({
              where: {
                workspaceId, targetKind: target.kind, projectId, ownerId, sourceKind: source, sourceLocator: locator,
                installationId: { not: installationId }, stagedVersionId: { not: null },
                preview: { path: ['summary', 'provenance', 'root'], equals: root ?? Prisma.JsonNull },
              },
              select: { id: true },
            });
            if (conflict) throw previewConflict();
          }
          const origin = version.provenance as unknown as SkillProvenance;
          const sameSource = origin.source === source && origin.locator === locator && origin.root === root;
          const other = await tx.skillPackageVersion.findFirst({
            where: { installationId, id: { not: version.id } }, select: { id: true },
          });
          if (!updateInstallationId && ((!unchanged && other) || !sameSource)) throw previewConflict();
        }
        const claimed = await tx.skillImportJob.updateMany({
          where: { id: importId, status: 'pending-upload', expiresAt: { not: null, gt: new Date() } },
          data: {
            status: 'staged', installationId, stagedVersionId: version.id,
            ...(claim && { stageKey: claim.key, preview: claim.preview }),
          },
        });
        if (claimed.count !== 1) throw new SkillImportClaimLost();
        // Attaching an identical live tree must not supersede another pending candidate.
        if (unchanged) {
          attached = version;
          return;
        }
        const review = { versionId: version.id, digest: version.digest, policyVersion: SKILL_PREFLIGHT_POLICY_VERSION };
        const actorId = created ? current.createdBy : await originalReviewActor(tx, version.id, version.digest, {
          importId, actorId: current.createdBy,
        });
        if (!actorId) throw previewConflict();
        const inserted = await tx.skillReviewAttempt.createMany({
          data: [{ ...review, actorId, status: 'pending' }],
          skipDuplicates: true,
        });
        // The installation lock serializes replacements. Keep the due time so
        // returning to a superseded digest cannot bypass backoff or a live lease.
        await tx.skillReviewAttempt.updateMany({
          where: { ...outstandingReview, version: { installationId }, NOT: review },
          data: { status: 'inconclusive', failureCode: 'superseded' },
        });
        if (!inserted.count) {
          await tx.skillReviewAttempt.updateMany({
            where: { ...review, status: 'inconclusive', failureCode: 'superseded', runCount: { lt: MAX_REVIEW_RUNS } },
            data: { status: 'pending', failureCode: null },
          });
        }
        attached = version;
      },
    }).catch(async (error: unknown) => {
      // A lost COMMIT reply on a reused version cannot be reconciled by
      // looking up the discarded candidate. Only this job's exact attachment
      // proves the claim committed.
      if (!attached) throw error;
      const committed = await this.prisma.skillImportJob.findFirst({
        where: { id: importId, workspaceId, status: 'staged', installationId, stagedVersionId: attached.id },
        select: { id: true },
      });
      if (!committed) throw error;
      return attached;
    });
  }

  /** Insert the `pending-upload` handle; `manualImport` stays server-only and is never selected into a response. */
  private async createJob(
    id: string,
    target: ManualTarget,
    principal: Principal,
    expiresAt: Date,
    snapshot: ManualImportSnapshot,
  ): Promise<void> {
    await this.prisma.skillImportJob.create({
      data: {
        id,
        targetKind: target.kind,
        workspaceId: target.workspaceId,
        projectId: target.kind === 'project' ? target.projectId : null,
        ownerId: target.kind === 'personal' ? target.ownerId : null,
        installationId: null,
        stagedVersionId: null,
        sourceKind: 'manual',
        sourceLocator: null,
        sourceRevision: null,
        status: 'pending-upload',
        errorCode: null,
        manualImport: snapshot as unknown as Prisma.InputJsonValue,
        createdBy: principal.userId.toLowerCase(),
        expiresAt,
      },
    });
  }

  /**
   * Read one declared upload from the staging prefix and return its bytes:
   * a `text` job reads the recorded bucket version id (no head), every other
   * form head-checks the key, requires the length to equal the declared size
   * and reads the observed version — a HEAD without a version id is refused
   * like a missing object, because an unpinned read would take whatever is
   * latest at the key — and the downloaded bytes are length-checked again so a
   * concurrent rewrite between HEAD and GET cannot slip past the declared size
   * (#1908). Missing and length-mismatched uploads are localized 400s; the
   * job has not been written yet, so it stays `pending-upload` for a retry.
   */
  private async readStagedFile(
    stagingPrefix: string,
    form: SkillManualImportForm,
    file: SnapshotFile,
  ): Promise<Uint8Array> {
    const key = skillObjectKey(stagingPrefix, file.path);

    let versionId = file.versionId;
    if (form !== 'text') {
      const head = await this.storage.headObject(key);
      if (head === null) throw uploadMissing(file.path);
      if (head.contentLength !== file.sizeBytes) throw sizeMismatch(file.path, file.sizeBytes, head.contentLength);
      versionId = head.versionId;
    }
    // With bucket versioning suspended, a PUT can replace S3's literal
    // "null" version without changing its id. It cannot pin a read.
    if (!versionId || versionId === 'null') throw uploadMissing(file.path);
    let bytes: Uint8Array;
    try {
      bytes = await this.storage.getObjectBytes(key, versionId);
    } catch (error) {
      if (isMissingObjectError(error)) throw uploadMissing(file.path);
      throw error;
    }
    if (bytes.length !== file.sizeBytes) throw sizeMismatch(file.path, file.sizeBytes, bytes.length);
    return bytes;
  }

  /**
   * Turn the verified declared files into the tree entries and enclosing
   * folder name every form then shares: `text` is one root `SKILL.md`, a ZIP
   * is decoded only through `decodeSkillZip` (its entries already carry the
   * archive's executable bits), and `file`/`folder` declared paths take
   * {@link resolveSkillPackageRoot} with the bytes paired by declared path.
   * Root refusals surface as `invalidPackage` with the validator's own code
   * and reason.
   */
  private packageEntries(
    form: SkillManualImportForm,
    staged: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
  ): { entries: SkillTreeEntry[]; folderName: string | null } {
    if (form === 'text') {
      return { entries: [{ path: 'SKILL.md', type: 'file', bytes: staged[0].bytes }], folderName: null };
    }

    if (form === 'zip') {
      const decoded = decodeSkillZip(staged[0].bytes);
      if (!decoded.ok) throw invalidPackage(decoded.code, decoded.reason);
      return { entries: decoded.package.entries, folderName: decoded.package.folderName };
    }

    const root = resolveSkillPackageRoot(staged.map((file) => file.path));
    if (!root.ok) throw invalidPackage(root.code, root.reason);
    const entries: SkillTreeEntry[] = staged.map((file, index) => ({
      path: root.paths[index],
      type: 'file',
      bytes: file.bytes,
    }));
    return { entries, folderName: root.folderName };
  }

  /**
   * Resolve the installation for `(target, name)` or create it disabled: the
   * unique partial indexes per target kind are the arbiter, so a concurrent
   * create that hits the unique constraint is re-read rather than failing the
   * finalize. A reused installation keeps its own role assignment — only a
   * freshly created one carries the reservation's normalized roles; `created`
   * tells the caller whether a failure later in finalize may reclaim it.
   */
  private async resolveInstallation(
    principal: Principal,
    target: ManualTarget,
    name: string,
    taskRoles: readonly SkillTaskRole[],
    updateInstallationId?: string,
  ): Promise<{ id: string; name: string; created: boolean }> {
    const scope = {
      workspaceId: target.workspaceId,
      projectId: target.kind === 'project' ? target.projectId : null,
      ownerId: target.kind === 'personal' ? target.ownerId : null,
    };
    const where = { targetKind: target.kind, ...scope, name, ...(updateInstallationId && { id: updateInstallationId }) };
    const existing = await this.prisma.skillInstallation.findFirst({ where, select: { id: true, name: true } });
    if (existing !== null) return { ...existing, created: false };
    if (updateInstallationId) throw previewConflict();

    try {
      const created = await this.prisma.skillInstallation.create({
        data: {
          id: randomUUID(),
          targetKind: target.kind,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          ownerId: scope.ownerId,
          name,
          enabled: false,
          activeVersionId: null,
          activatedAt: null,
          taskRoles: taskRoles as unknown as Prisma.InputJsonValue,
          createdBy: principal.userId.toLowerCase(),
        },
        select: { id: true, name: true },
      });
      return { ...created, created: true };
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      const raced = await this.prisma.skillInstallation.findFirst({ where, select: { id: true, name: true } });
      if (raced !== null) return { ...raced, created: false };
      throw error;
    }
  }

  /** Build the stored staged handle from the job, the staged version row and its installation — never a key or bucket version id. */
  private async stagedHandle(
    importId: string,
    snapshot: Pick<ManualImportSnapshot, 'taskRoles'>,
    installationId: string,
    versionId: string,
    expiresAt: Date,
  ): Promise<StagedSkillImportResponse> {
    const version = await this.prisma.skillPackageVersion.findUnique({
      where: { id: versionId },
      select: { id: true, installationId: true, digest: true, manifest: true },
    });
    if (version === null || version.installationId !== installationId) throw importNotFound();
    const installation = await this.prisma.skillInstallation.findUnique({
      where: { id: installationId },
      select: { id: true, name: true },
    });
    if (installation === null) throw importNotFound();
    const manifest = version.manifest;
    const fileCount = Array.isArray(manifest) ? manifest.length : 0;
    return {
      importId,
      status: 'staged',
      installationId,
      versionId: version.id,
      digest: version.digest,
      name: installation.name,
      fileCount,
      taskRoles: snapshot.taskRoles,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * The atomic claim matched nothing: re-read the job and answer from its
   * current row. The version this call wrote was rolled back inside
   * `storeVersion` (a shared same-digest row is never deleted), and an
   * installation this call created was already reclaimed when unused. An
   * expired handle is the localized 410 — even when the sweeper has not
   * cancelled the row yet; a staged winner returns its handle; anything else
   * is the localized 409.
   */
  private async resolveLostClaim(
    importId: string,
    snapshot: Pick<ManualImportSnapshot, 'taskRoles'>,
  ): Promise<StagedSkillImportResponse> {
    const current = await this.prisma.skillImportJob.findUnique({ where: { id: importId } });
    if (current === null) throw importNotFound();
    const expiresAt = current.expiresAt;
    if (expiresAt === null || expiresAt.getTime() <= Date.now()) throw reservationExpired();
    if (current.status === 'staged' && current.installationId !== null && current.stagedVersionId !== null) {
      return this.stagedHandle(current.id, snapshot, current.installationId, current.stagedVersionId, expiresAt);
    }
    throw notPending(current.status);
  }

  /**
   * Best-effort removal of an installation this finalize created but staged
   * nothing into (#1908). The guarded delete is the concurrency guard: it
   * matches only while the row is still disabled, inactive, unreferenced by
   * any import job or activation event and carries no version row — a
   * concurrent finalize that staged into it makes one of those true and keeps
   * it. The `skill-installation:` subject lock serialises the delete with
   * `SkillStorageService.storeVersion`'s transaction, which holds the same
   * lock and re-checks the installation before inserting a version.
   */
  private async reclaimInstallation(installationId: string, target: ManualTarget, name: string): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockSubject(tx, `skill-installation:${installationId}`);
        await tx.skillInstallation.deleteMany({
          where: {
            id: installationId,
            workspaceId: target.workspaceId,
            targetKind: target.kind,
            projectId: target.kind === 'project' ? target.projectId : null,
            ownerId: target.kind === 'personal' ? target.ownerId : null,
            name,
            enabled: false,
            activeVersionId: null,
            versions: { none: {} },
            importJobs: { none: {} },
            activationEvents: { none: {} },
          },
        });
      });
    } catch {
      // An installation left behind is inert (disabled, unversioned); never mask the finalize failure.
    }
  }
}
