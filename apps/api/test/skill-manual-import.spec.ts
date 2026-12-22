import { randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_MANUAL_IMPORT_FORMS,
  SKILL_MANUAL_IMPORT_TTL_SECONDS,
  SKILL_MANUAL_TEXT_MAX_BYTES,
  type SkillFileDescriptor,
  type SkillTarget,
} from '@knowledge/contracts/ai/skills';
import type { Principal } from '../src/auth/principal.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ReserveManualSkillImportDto, FinalizeSkillImportDto } from '../src/skill-packages/skill-imports.dto.js';
import { SkillImportsModule } from '../src/skill-packages/skill-imports.module.js';
import { resolveSkillPackageRoot, SkillImportsService } from '../src/skill-packages/skill-imports.service.js';
import { SKILL_MD_MAX_BYTES } from '../src/skill-packages/skill-manifest.js';
import type { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import {
  SKILL_STAGING_CLEANUP_PENDING,
  SKILL_STAGING_EXPIRED,
  SKILL_STAGING_RECHECK_BATCH_SIZE,
  SKILL_STAGING_RECHECK_DELAY_MS,
  SKILL_STAGING_RECHECK_LEASE_MS,
  SkillStagingSweeper,
} from '../src/skill-packages/skill-staging.sweeper.js';
import type { SkillStorageService } from '../src/skill-packages/skill-storage.service.js';
import {
  skillObjectKey,
  skillStagingPrefix,
  skillVersionPrefix,
  SkillStorageTargetError,
} from '../src/skill-packages/skill-storage.js';
import {
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_TOTAL_BYTES,
  skillTreeDigest,
} from '../src/skill-packages/skill-tree.js';
import { decodeSkillZip, SKILL_ZIP_MAX_ARCHIVE_BYTES } from '../src/skill-packages/skill-zip.js';
import { StorageService } from '../src/storage/storage.service.js';

/**
 * Unit acceptance spec for the manual skill import adapter (#1908, milestone 17
 * "Install and reuse Agent Skills across Knowledge agents", Phase 2).
 *
 * No Nest app, no Docker, no MinIO: the service is driven directly with an
 * in-memory Prisma fake (which applies the query predicates it is given), a
 * versioned in-memory bucket, a recording fake of SkillStorageService and a
 * scripted SkillPolicyService. The real DB + HTTP path is `skill-imports.e2e-spec.ts`.
 *
 * Pinned here: the contract constants against the parser's own ceiling, the
 * strict request validation matrix with stable reasons, the shared root rule
 * against the ZIP adapter (both are table-tested), policy 403/404 answers, the
 * finalize state machine (missing/foreign/expired/replay/not-pending), staged
 * read verification (missing part, size mismatch, pinned version ids on every
 * form, re-checked downloaded length), the atomic claim (expiry inside it,
 * shared-version preservation, installation reclaim), presign signature and
 * lifetime against the real offline presigner, UUID canonicalisation, the
 * durable cleanup obligation for an ambiguous text put, and response shapes
 * that never carry object keys, object_pointers or manual_import.
 */

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const OTHER_WORKSPACE = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const PRINCIPAL: Principal = {
  userId: '44444444-4444-4444-8444-444444444444',
  email: 'importer@example.test',
  displayName: 'Importer',
  avatarUrl: null,
  mode: 'api-key',
  isAdmin: false,
  locale: 'en',
};
const OTHER_USER = '55555555-5555-4555-8555-555555555555';

const encoder = new TextEncoder();
const utf8 = (value: string): Uint8Array => encoder.encode(value);

const SKILL_MD = utf8(
  '---\nname: release-notes\ndescription: Draft release notes from merged changes.\n---\n# Release notes\n\nWrite the notes.\n',
);
const REFERENCE_MD = utf8('# Checklist\n\n- Verify the version.\n');

/** A tiny two-entry package: root SKILL.md plus references/checklist.md. */
function twoFilePackage(): { files: Array<{ path: string; sizeBytes: number }>; bytes: Map<string, Uint8Array> } {
  return {
    files: [
      { path: 'SKILL.md', sizeBytes: SKILL_MD.length },
      { path: 'references/checklist.md', sizeBytes: REFERENCE_MD.length },
    ],
    bytes: new Map([
      ['SKILL.md', SKILL_MD],
      ['references/checklist.md', REFERENCE_MD],
    ]),
  };
}

// ---------------------------------------------------------------------------
// In-memory fakes (each applies the where-clause it is handed)
// ---------------------------------------------------------------------------

interface JobRow {
  id: string;
  targetKind: string;
  workspaceId: string | null;
  projectId: string | null;
  ownerId: string | null;
  installationId: string | null;
  stagedVersionId: string | null;
  sourceKind: string;
  sourceLocator: string | null;
  sourceRevision: string | null;
  status: string;
  errorCode: string | null;
  stagingRecheckAfter: Date | null;
  stagingRecheckCount: number;
  manualImport: unknown;
  createdBy: string | null;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface InstallationRow {
  id: string;
  targetKind: string;
  workspaceId: string | null;
  projectId: string | null;
  ownerId: string | null;
  name: string;
  enabled: boolean;
  activeVersionId: string | null;
  activatedAt: Date | null;
  taskRoles: unknown;
  createdBy: string | null;
}

interface VersionRow {
  id: string;
  installationId: string;
  digest: string;
  manifest: unknown;
  provenance: unknown;
  objectPointers: unknown;
}

/**
 * Whether `actual` satisfies one Prisma predicate `expected`: an exact value
 * (null matches null), a `Date` compared by time, or a filter object carrying
 * the operators the service uses (`in`, `not`, `lt`, `lte`, `gt`, `gte`).
 */
function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    return Object.entries(expected as Record<string, unknown>).every(([operator, operand]) => {
      switch (operator) {
        case 'in':
          return Array.isArray(operand) && operand.some((item) => matchesValue(actual, item));
        case 'not':
          return operand === null ? actual !== null : !matchesValue(actual, operand);
        case 'lt':
          return actual instanceof Date && operand instanceof Date && actual.getTime() < operand.getTime();
        case 'lte':
          return actual instanceof Date && operand instanceof Date && actual.getTime() <= operand.getTime();
        case 'gt':
          return actual instanceof Date && operand instanceof Date && actual.getTime() > operand.getTime();
        case 'gte':
          return actual instanceof Date && operand instanceof Date && actual.getTime() >= operand.getTime();
        default:
          return false;
      }
    });
  }
  return actual === expected;
}

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
  if (where === undefined) return true;
  return Object.entries(where).every(([key, value]) => matchesValue(row[key], value));
}

class FakePrisma {
  readonly jobs = new Map<string, JobRow>();
  readonly installations = new Map<string, InstallationRow>();
  readonly versions = new Map<string, VersionRow>();
  readonly activationEvents = new Map<
    string,
    { versionId: string | null; installationId: string | null }
  >();
  readonly calls = {
    jobFindFirst: 0,
    jobCreate: 0,
    jobUpdate: 0,
    jobUpdateMany: 0,
    installationCreate: 0,
    installationDeleteMany: 0,
    versionDeleteMany: 0,
  };
  /** Advisory-lock subject keys `lockSubject` was called with (inside $transaction). */
  readonly lockedKeys: string[] = [];
  /** Test hook: runs right before the next `skillImportJob.updateMany` evaluates its `where`. */
  beforeUpdateMany: (() => void) | null = null;
  /** Test hook: runs after the next job-row lock is acquired, before the row is returned. */
  beforeJobLock: ((jobId: string) => void) | null = null;

  /** A transaction seam for the guarded installation reclaim; the fake has no rollback log. */
  async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    return fn(this);
  }

  /** Records the `lockSubject` advisory-lock key; no other raw statement is sent by the service. */
  async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number> {
    if (strings.join('?').includes('pg_advisory_xact_lock')) this.lockedKeys.push(String(values[0]));
    return 0;
  }

  /**
   * The one raw-row read the service sends: the claim's `SELECT … FOR UPDATE`
   * on the import job. Applies the fake's test hook after "acquiring" the row
   * and returns the current row values (empty when the row is gone).
   */
  async $queryRaw<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T> {
    const sql = strings.join('?');
    if (!sql.includes('FROM "skill_import_jobs"') || !sql.includes('FOR UPDATE')) {
      throw new Error(`fake prisma: unexpected $queryRaw: ${sql}`);
    }
    const id = String(values[0]);
    const row = this.jobs.get(id);
    if (row === undefined) return [] as unknown as T;
    const hook = this.beforeJobLock;
    this.beforeJobLock = null;
    hook?.(id);
    const current = this.jobs.get(id);
    if (current === undefined) return [] as unknown as T;
    return [{ id: current.id, status: current.status, expiresAt: current.expiresAt, createdBy: current.createdBy }] as unknown as T;
  }

  readonly skillReviewAttempt = {
    findMany: vi.fn().mockResolvedValue([{ actorId: 'original-stager' }]),
    createMany: vi.fn().mockResolvedValue({ count: 1 }),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  };

  readonly skillImportJob = {
    create: async ({ data }: { data: Partial<JobRow> }): Promise<JobRow> => {
      this.calls.jobCreate += 1;
      const now = new Date();
      const row: JobRow = {
        id: data.id ?? randomUUID(),
        targetKind: data.targetKind ?? 'workspace',
        workspaceId: data.workspaceId ?? null,
        projectId: data.projectId ?? null,
        ownerId: data.ownerId ?? null,
        installationId: data.installationId ?? null,
        stagedVersionId: data.stagedVersionId ?? null,
        sourceKind: data.sourceKind ?? 'manual',
        sourceLocator: data.sourceLocator ?? null,
        sourceRevision: data.sourceRevision ?? null,
        status: data.status ?? 'pending-upload',
        errorCode: data.errorCode ?? null,
        stagingRecheckAfter: data.stagingRecheckAfter ?? null,
        stagingRecheckCount: data.stagingRecheckCount ?? 0,
        manualImport: data.manualImport ?? null,
        createdBy: data.createdBy ?? null,
        expiresAt: data.expiresAt ?? null,
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      };
      this.jobs.set(row.id, row);
      return { ...row };
    },
    findFirst: async ({ where }: { where: Record<string, unknown> }): Promise<JobRow | null> => {
      this.calls.jobFindFirst += 1;
      for (const row of this.jobs.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) return { ...row };
      }
      return null;
    },
    findUnique: async ({ where }: { where: { id: string } }): Promise<JobRow | null> => {
      const row = this.jobs.get(where.id);
      if (row === undefined) return null;
      return { ...row };
    },
    findMany: async ({
      where,
      orderBy,
      take,
    }: {
      where?: Record<string, unknown>;
      select?: Record<string, unknown>;
      orderBy?: Array<Record<string, 'asc' | 'desc'>> | Record<string, 'asc' | 'desc'>;
      take?: number;
    } = {}): Promise<JobRow[]> => {
      let rows: JobRow[] = [];
      for (const row of this.jobs.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) rows.push({ ...row });
      }
      if (orderBy !== undefined) {
        const terms = Array.isArray(orderBy) ? orderBy : [orderBy];
        rows = rows.sort((left, right) => {
          for (const term of terms) {
            const [field, direction] = Object.entries(term)[0]!;
            const a = left[field as keyof JobRow];
            const b = right[field as keyof JobRow];
            if (a === b) continue;
            const aValue = a instanceof Date ? a.getTime() : a;
            const bValue = b instanceof Date ? b.getTime() : b;
            if (aValue === bValue) continue;
            if (aValue === null || aValue === undefined) return -1;
            if (bValue === null || bValue === undefined) return 1;
            const order = aValue < bValue ? -1 : 1;
            return direction === 'desc' ? -order : order;
          }
          return 0;
        });
      }
      if (take !== undefined) rows = rows.slice(0, take);
      return rows;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<JobRow> }): Promise<JobRow> => {
      this.calls.jobUpdate += 1;
      const row = this.jobs.get(where.id);
      if (row === undefined) throw new Error(`fake prisma: no job ${where.id}`);
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    },
    count: async ({ where }: { where: Record<string, unknown> }): Promise<number> => {
      let count = 0;
      for (const row of this.jobs.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) count += 1;
      }
      return count;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: Partial<JobRow>;
    }): Promise<{ count: number }> => {
      this.calls.jobUpdateMany += 1;
      const hook = this.beforeUpdateMany;
      this.beforeUpdateMany = null;
      hook?.();
      let count = 0;
      for (const row of this.jobs.values()) {
        if (!matchesWhere(row as unknown as Record<string, unknown>, where)) continue;
        Object.assign(row, data, { updatedAt: new Date() });
        count += 1;
      }
      return { count };
    },
  };

  readonly skillInstallation = {
    findFirst: async ({ where }: { where: Record<string, unknown> }): Promise<InstallationRow | null> => {
      for (const row of this.installations.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) return { ...row };
      }
      return null;
    },
    findUnique: async ({ where }: { where: { id: string } }): Promise<InstallationRow | null> => {
      const row = this.installations.get(where.id);
      if (row === undefined) return null;
      return { ...row };
    },
    create: async ({ data }: { data: Partial<InstallationRow> }): Promise<Pick<InstallationRow, 'id' | 'name'>> => {
      this.calls.installationCreate += 1;
      const duplicate = [...this.installations.values()].find(
        (row) =>
          row.targetKind === data.targetKind &&
          row.name === data.name &&
          row.workspaceId === (data.workspaceId ?? null) &&
          row.projectId === (data.projectId ?? null) &&
          row.ownerId === (data.ownerId ?? null),
      );
      if (duplicate !== undefined) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      const row: InstallationRow = {
        id: data.id ?? randomUUID(),
        targetKind: data.targetKind ?? 'workspace',
        workspaceId: data.workspaceId ?? null,
        projectId: data.projectId ?? null,
        ownerId: data.ownerId ?? null,
        name: data.name ?? '',
        enabled: data.enabled ?? false,
        activeVersionId: data.activeVersionId ?? null,
        activatedAt: data.activatedAt ?? null,
        taskRoles: data.taskRoles ?? [],
        createdBy: data.createdBy ?? null,
      };
      this.installations.set(row.id, row);
      return { id: row.id, name: row.name };
    },
    count: async ({ where }: { where: Record<string, unknown> }): Promise<number> => {
      let count = 0;
      for (const row of this.installations.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) count += 1;
      }
      return count;
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }): Promise<{ count: number }> => {
      this.calls.installationDeleteMany += 1;
      const { versions, importJobs, activationEvents, ...scalars } = where as {
        versions?: { none?: Record<string, unknown> };
        importJobs?: { none?: Record<string, unknown> };
        activationEvents?: { none?: Record<string, unknown> };
        [key: string]: unknown;
      };
      // Apply the relation filters the guarded reclaim relies on against this fake's tables.
      const hasNoRelated = (row: InstallationRow): boolean => {
        if (versions?.none !== undefined && [...this.versions.values()].some((v) => v.installationId === row.id)) {
          return false;
        }
        if (importJobs?.none !== undefined && [...this.jobs.values()].some((j) => j.installationId === row.id)) {
          return false;
        }
        if (
          activationEvents?.none !== undefined &&
          [...this.activationEvents.values()].some((e) => e.installationId === row.id)
        ) {
          return false;
        }
        return true;
      };
      let count = 0;
      for (const [id, row] of [...this.installations]) {
        if (!matchesWhere(row as unknown as Record<string, unknown>, scalars)) continue;
        if (!hasNoRelated(row)) continue;
        this.installations.delete(id);
        count += 1;
      }
      return { count };
    },
  };

  readonly skillPackageVersion = {
    findUnique: async ({
      where,
    }: {
      where: { id: string };
    }): Promise<Pick<VersionRow, 'id' | 'installationId' | 'digest' | 'manifest'> | null> => {
      const row = this.versions.get(where.id);
      if (row === undefined) return null;
      return { id: row.id, installationId: row.installationId, digest: row.digest, manifest: row.manifest };
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }): Promise<{ count: number }> => {
      this.calls.versionDeleteMany += 1;
      let count = 0;
      for (const [id, row] of [...this.versions]) {
        if (!matchesWhere(row as unknown as Record<string, unknown>, where)) continue;
        this.versions.delete(id);
        count += 1;
      }
      return { count };
    },
  };

  readonly skillActivationEvent = {
    count: async ({ where }: { where: Record<string, unknown> }): Promise<number> => {
      let count = 0;
      for (const row of this.activationEvents.values()) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) count += 1;
      }
      return count;
    },
  };
}

interface StoredVersion {
  versionId: string | null;
  bytes: Uint8Array;
  contentType: string;
}

class FakeBucket {
  versioned = true;
  failPurge = false;
  private nextVersion = 0;
  private readonly objects = new Map<string, StoredVersion[]>();
  readonly presigns: Array<{
    key: string;
    contentType: string;
    expiresInSeconds: number;
    bindContentType: boolean;
    contentLength?: number;
  }> = [];
  counts = { heads: 0, gets: 0, puts: 0 };
  readonly purges: string[] = [];

  private versionId(): string | null {
    if (!this.versioned) return null;
    this.nextVersion += 1;
    return `bucket-v${this.nextVersion}`;
  }

  async presignPut(
    key: string,
    contentType: string,
    expiresInSeconds = 900,
    opts: { bindContentType?: boolean; contentLength?: number; signingDate?: Date } = {},
  ): Promise<string> {
    this.presigns.push({
      key,
      contentType,
      expiresInSeconds,
      bindContentType: opts.bindContentType === true,
      contentLength: opts.contentLength,
    });
    return `https://bucket.test/${key}?sig=test`;
  }

  async putObjectBytesVersioned(key: string, bytes: Uint8Array, contentType: string): Promise<string | null> {
    this.counts.puts += 1;
    const versionId = this.versionId();
    const list = this.objects.get(key) ?? [];
    list.push({ versionId, bytes: Uint8Array.from(bytes), contentType });
    this.objects.set(key, list);
    return versionId;
  }

  async headObject(key: string): Promise<{ contentLength: number; versionId: string | null; contentType: string | null } | null> {
    this.counts.heads += 1;
    const list = this.objects.get(key);
    const latest = list?.[list.length - 1];
    if (latest === undefined) return null;
    return { contentLength: latest.bytes.length, versionId: latest.versionId, contentType: latest.contentType };
  }

  async getObjectBytes(key: string, versionId?: string | null): Promise<Uint8Array> {
    this.counts.gets += 1;
    const list = this.objects.get(key);
    if (list === undefined || list.length === 0) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    if (versionId === undefined || versionId === null) {
      const latest = list[list.length - 1];
      if (latest === undefined) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return Uint8Array.from(latest.bytes);
    }
    const found = list.find((item) => item.versionId === versionId);
    if (found === undefined) throw Object.assign(new Error('NoSuchVersion'), { name: 'NoSuchVersion' });
    return Uint8Array.from(found.bytes);
  }

  async purgePrefix(prefix: string): Promise<void> {
    if (this.failPurge) throw new Error('simulated purge failure');
    this.purges.push(prefix);
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  versionsOf(key: string): StoredVersion[] {
    return [...(this.objects.get(key) ?? [])];
  }

  resetCounts(): void {
    this.counts = { heads: 0, gets: 0, puts: 0 };
  }
}

interface StoredVersionMeta {
  id: string;
  installationId: string;
  digest: string;
  manifest: unknown;
  provenance: unknown;
  createdAt: Date;
}

class FakeSkillStorage {
  readonly calls: Array<{
    workspaceId: string;
    installationId: string;
    manifest: readonly SkillFileDescriptor[];
    provenance: unknown;
    bytesByPath: ReadonlyMap<string, Uint8Array>;
    attach?: (tx: FakePrisma, version: StoredVersionMeta, created: boolean) => Promise<void>;
  }> = [];
  nextVersionId: string | null = null;
  private seq = 0;

  constructor(
    private readonly db: FakePrisma,
    private readonly bucket: FakeBucket,
  ) {}

  /**
   * Mirrors `SkillStorageService.storeVersion`: candidate objects are written
   * under a fresh version prefix, then one transaction dedupes by
   * (installationId, digest) and runs the attach callback. An existing row is
   * shared and never deleted; a row created here is rolled back when attach
   * throws, and the candidate prefix is purged in every non-committed outcome.
   */
  async storeVersion(input: {
    workspaceId: string;
    installationId: string;
    manifest: readonly SkillFileDescriptor[];
    provenance: unknown;
    bytesByPath: ReadonlyMap<string, Uint8Array>;
    attach?: (tx: FakePrisma, version: StoredVersionMeta, created: boolean) => Promise<void>;
  }): Promise<StoredVersionMeta> {
    this.calls.push(input);
    const digest = skillTreeDigest(input.manifest);
    this.seq += 1;
    const candidateId = this.nextVersionId ?? `version-${this.seq}`;
    const candidatePrefix = skillVersionPrefix(input.workspaceId, input.installationId, candidateId);
    for (const descriptor of input.manifest) {
      const bytes = input.bytesByPath.get(descriptor.path);
      if (bytes !== undefined) {
        await this.bucket.putObjectBytesVersioned(
          skillObjectKey(candidatePrefix, descriptor.path),
          bytes,
          descriptor.mediaType,
        );
      }
    }

    const existing = [...this.db.versions.values()].find(
      (row) => row.installationId === input.installationId && row.digest === digest,
    );
    if (existing !== undefined) {
      const metadata: StoredVersionMeta = {
        id: existing.id,
        installationId: existing.installationId,
        digest: existing.digest,
        manifest: existing.manifest,
        provenance: existing.provenance,
        createdAt: new Date(),
      };
      try {
        if (input.attach !== undefined) await input.attach(this.db, metadata, false);
      } finally {
        // The real transaction discards this call's own candidate prefix
        // whether the attach succeeded (the row is reused) or threw.
        await this.bucket.purgePrefix(`${candidatePrefix}/`);
      }
      return metadata;
    }

    const row: VersionRow = {
      id: candidateId,
      installationId: input.installationId,
      digest,
      manifest: input.manifest,
      provenance: input.provenance,
      objectPointers: { entries: [] },
    };
    this.db.versions.set(candidateId, row);
    const metadata: StoredVersionMeta = {
      id: row.id,
      installationId: row.installationId,
      digest: row.digest,
      manifest: row.manifest,
      provenance: row.provenance,
      createdAt: new Date(),
    };
    try {
      if (input.attach !== undefined) await input.attach(this.db, metadata, true);
    } catch (error) {
      // The transaction rolled back: the row is gone and the fresh prefix is unreferenced.
      this.db.versions.delete(candidateId);
      await this.bucket.purgePrefix(`${candidatePrefix}/`);
      throw error;
    }
    return metadata;
  }
}

interface PolicyScript {
  decide: (
    principal: Principal,
    action: string,
    target: SkillTarget,
    context: { workspaceId: string },
  ) => Promise<{ allowed: boolean; reason: string }>;
  calls: Array<{ action: string; target: SkillTarget; context: { workspaceId: string } }>;
}

function policyAlways(decision: { allowed: boolean; reason: string } = { allowed: true, reason: 'allowed' }): PolicyScript {
  const calls: PolicyScript['calls'] = [];
  return {
    calls,
    decide: async (_principal, action, target, context) => {
      calls.push({ action, target, context });
      return decision;
    },
  };
}

function policyByAction(decisions: Record<string, { allowed: boolean; reason: string }>): PolicyScript {
  const calls: PolicyScript['calls'] = [];
  return {
    calls,
    decide: async (_principal, action, target, context) => {
      calls.push({ action, target, context });
      return decisions[action] ?? { allowed: true, reason: 'allowed' };
    },
  };
}

interface Rig {
  db: FakePrisma;
  bucket: FakeBucket;
  skillStorage: FakeSkillStorage;
  service: SkillImportsService;
}

function rig(policy: PolicyScript | null = null): Rig {
  const db = new FakePrisma();
  const bucket = new FakeBucket();
  const skillStorage = new FakeSkillStorage(db, bucket);
  const service = new SkillImportsService(
    db as unknown as PrismaService,
    bucket as unknown as StorageService,
    (policy ?? policyAlways()) as unknown as SkillPolicyService,
    skillStorage as unknown as SkillStorageService,
  );
  return { db, bucket, skillStorage, service };
}

/** A logger the sweeper's Ticker can call without printing. */
const silentLogger = { log() {}, warn() {}, error() {} } as unknown as Logger;

/** Parse an S3 `X-Amz-Date` (`YYYYMMDDTHHMMSSZ`) into epoch milliseconds. */
function parseAmzDate(value: string | null): number {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value ?? '');
  if (match === null) throw new Error(`unexpected X-Amz-Date: ${String(value)}`);
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
}

/** A real StorageService whose AWS presigner signs offline (no MinIO needed). */
function offlineStorage(): StorageService {
  const env: Record<string, unknown> = {
    S3_ENDPOINT: 'http://minio:9000',
    S3_PUBLIC_ENDPOINT: '',
    S3_REGION: 'us-east-1',
    S3_ACCESS_KEY: 'test-access',
    S3_SECRET_KEY: 'test-secret',
    S3_BUCKET: 'knowledge',
    S3_FORCE_PATH_STYLE: true,
    REVISION_MAX_BYTES: 52_428_800,
  };
  return new StorageService({ get: (key: string) => env[key] } as never);
}

/** Error payload a Nest HttpException carries (statusCode already on the exception). */
function payloadOf(error: unknown): { status: number; message: string; reason?: string; packageCode?: string } {
  const status = (error as { getStatus?: () => number }).getStatus?.() ?? 0;
  const body = (error as { getResponse?: () => unknown }).getResponse?.() ?? error;
  const record = (typeof body === 'object' && body !== null ? body : { message: String(body) }) as {
    message?: unknown;
    reason?: unknown;
    packageCode?: unknown;
  };
  const payload: { status: number; message: string; reason?: string; packageCode?: string } = {
    status,
    message: typeof record.message === 'string' ? record.message : String(record.message),
  };
  if (typeof record.reason === 'string') payload.reason = record.reason;
  if (typeof record.packageCode === 'string') payload.packageCode = record.packageCode;
  return payload;
}

async function rejection(run: () => Promise<unknown>): Promise<ReturnType<typeof payloadOf>> {
  try {
    await run();
  } catch (error) {
    return payloadOf(error);
  }
  throw new Error('expected the call to be refused, but it resolved');
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId: WORKSPACE,
    target: { kind: 'workspace' },
    taskRoles: ['documentation'],
    form: 'text',
    text: '---\nname: release-notes\ndescription: Draft release notes.\n---\n# Notes\n',
    ...overrides,
  };
}

/** A request whose form is not `text`: the paste field is removed (its presence is refused on file forms). */
function filesRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const request = baseRequest({ form: 'folder', ...overrides });
  delete request.text;
  return request;
}

function seedJob(db: FakePrisma, overrides: Partial<JobRow> = {}): JobRow {
  const now = new Date();
  const row: JobRow = {
    id: randomUUID(),
    targetKind: 'workspace',
    workspaceId: WORKSPACE,
    projectId: null,
    ownerId: null,
    installationId: null,
    stagedVersionId: null,
    sourceKind: 'manual',
    sourceLocator: null,
    sourceRevision: null,
    status: 'pending-upload',
    errorCode: null,
    stagingRecheckAfter: null,
    stagingRecheckCount: 0,
    manualImport: {
      form: 'folder',
      taskRoles: ['documentation'],
      files: twoFilePackage().files,
    },
    createdBy: PRINCIPAL.userId,
    expiresAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  db.jobs.set(row.id, row);
  return row;
}

/** A cancelled job whose recurring late-write recheck is due at `due`. */
function seedRecheckJob(db: FakePrisma, due: Date, overrides: Partial<JobRow> = {}): JobRow {
  return seedJob(db, {
    status: 'cancelled',
    errorCode: SKILL_STAGING_EXPIRED,
    stagingRecheckAfter: due,
    stagingRecheckCount: 0,
    expiresAt: new Date(due.getTime() - 60_000),
    ...overrides,
  });
}

/** Stage the two-file package's bytes under a job's staging prefix (either all or a named subset). */
async function stagePackageBytes(bucket: FakeBucket, jobId: string, only?: readonly string[]): Promise<void> {
  const prefix = skillStagingPrefix(WORKSPACE, jobId);
  const pkg = twoFilePackage();
  for (const file of pkg.files) {
    if (only !== undefined && !only.includes(file.path)) continue;
    await bucket.putObjectBytesVersioned(
      skillObjectKey(prefix, file.path),
      pkg.bytes.get(file.path) ?? new Uint8Array(),
      'text/markdown',
    );
  }
  bucket.resetCounts();
}

interface UploadFormCase {
  label: 'file' | 'folder' | 'zip';
  stagedPath: string;
  snapshot: {
    form: 'file' | 'folder' | 'zip';
    taskRoles: string[];
    files: Array<{ path: string; sizeBytes: number }>;
  };
  stage: (bucket: FakeBucket, jobId: string) => Promise<void>;
}

/** One job snapshot and staging write per non-text form, so a read-path guard is proven for file, folder and ZIP. */
function uploadFormCases(): UploadFormCase[] {
  const zipBytes = zipOf({ 'SKILL.md': { bytes: SKILL_MD } });
  return [
    {
      label: 'file',
      stagedPath: 'SKILL.md',
      snapshot: {
        form: 'file',
        taskRoles: ['documentation'],
        files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length }],
      },
      stage: async (bucket, jobId) => {
        await bucket.putObjectBytesVersioned(
          skillObjectKey(skillStagingPrefix(WORKSPACE, jobId), 'SKILL.md'),
          SKILL_MD,
          'text/markdown',
        );
      },
    },
    {
      label: 'folder',
      stagedPath: 'SKILL.md',
      snapshot: { form: 'folder', taskRoles: ['documentation'], files: twoFilePackage().files },
      stage: async (bucket, jobId) => {
        await stagePackageBytes(bucket, jobId);
      },
    },
    {
      label: 'zip',
      stagedPath: 'skill.zip',
      snapshot: {
        form: 'zip',
        taskRoles: ['documentation'],
        files: [{ path: 'skill.zip', sizeBytes: zipBytes.length }],
      },
      stage: async (bucket, jobId) => {
        await bucket.putObjectBytesVersioned(
          skillObjectKey(skillStagingPrefix(WORKSPACE, jobId), 'skill.zip'),
          zipBytes,
          'application/octet-stream',
        );
      },
    },
  ];
}

const sortedDescriptors = (files: readonly SkillFileDescriptor[]): SkillFileDescriptor[] =>
  [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));

/** A valid archive (zip) carrying the given entries with their Unix mode bits. */
function zipOf(entries: Record<string, { bytes: Uint8Array; mode?: number }>): Uint8Array {
  const zippable: Record<string, [Uint8Array, { os: number; attrs: number }]> = {};
  for (const [path, entry] of Object.entries(entries)) {
    zippable[path] = [entry.bytes, { os: 3, attrs: (entry.mode ?? 0o100644) << 16 }];
  }
  return zipSync(zippable);
}

// ---------------------------------------------------------------------------
// Contracts constants
// ---------------------------------------------------------------------------

describe('manual skill import contracts', () => {
  it('pins the paste ceiling to the parser ceiling and the reservation TTL to 900 s', () => {
    expect(SKILL_MANUAL_TEXT_MAX_BYTES).toBe(262_144);
    expect(SKILL_MANUAL_TEXT_MAX_BYTES).toBe(SKILL_MD_MAX_BYTES);
    expect(SKILL_MANUAL_IMPORT_TTL_SECONDS).toBe(900);
    expect(SKILL_MANUAL_IMPORT_FORMS).toEqual(['text', 'file', 'folder', 'zip']);
  });

  it('registers the staging sweeper in the module that mounts the upload routes', () => {
    const providers = (Reflect.getMetadata('providers', SkillImportsModule) ?? []) as Array<unknown>;
    const registered = providers.some((provider) =>
      typeof provider === 'function'
        ? provider === SkillStagingSweeper
        : (provider as { provide?: unknown } | null)?.provide === SkillStagingSweeper,
    );
    expect(registered).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DTO structural validation (class-validator shape)
// ---------------------------------------------------------------------------

describe('ReserveManualSkillImportDto', () => {
  it('accepts a well-formed body and refuses a bad uuid, form or field type', async () => {
    const valid = plainToInstance(ReserveManualSkillImportDto, baseRequest());
    expect(await validate(valid)).toEqual([]);

    const bad = plainToInstance(ReserveManualSkillImportDto, {
      workspaceId: 'not-a-uuid',
      target: { kind: 'workspace' },
      taskRoles: ['documentation'],
      form: 'tar',
      files: 'not-an-array',
    });
    const properties = (await validate(bad)).map((error) => error.property).sort();
    expect(properties).toEqual(['files', 'form', 'workspaceId']);

    const badEntries = plainToInstance(ReserveManualSkillImportDto, {
      workspaceId: WORKSPACE,
      target: { kind: 'workspace' },
      taskRoles: ['documentation', 7],
      form: 'folder',
      files: ['not-an-object'],
    });
    expect((await validate(badEntries)).map((error) => error.property).sort()).toEqual(['files', 'taskRoles']);

    const finalize = plainToInstance(FinalizeSkillImportDto, { workspaceId: 'nope' });
    expect((await validate(finalize)).map((error) => error.property)).toEqual(['workspaceId']);
  });

  it('validates both workspace fields with the shared UUID_RE, not @IsUUID', async () => {
    // A well-formed hex UUID whose version nibble is outside 1-8: UUID_RE accepts
    // it (and the service does), while class-validator's @IsUUID() rejected it.
    const versionNine = '12345678-1234-9123-8123-123456789012';
    expect(UUID_RE.test(versionNine)).toBe(true);
    expect(UUID_RE.test(versionNine.toUpperCase())).toBe(true);
    expect(await validate(plainToInstance(ReserveManualSkillImportDto, baseRequest({ workspaceId: versionNine })))).toEqual(
      [],
    );
    expect(await validate(plainToInstance(FinalizeSkillImportDto, { workspaceId: versionNine }))).toEqual([]);
    expect(
      (await validate(plainToInstance(ReserveManualSkillImportDto, baseRequest({ workspaceId: 7 })))).map(
        (error) => error.property,
      ),
    ).toEqual(['workspaceId']);
  });
});

// ---------------------------------------------------------------------------
// Request validation matrix (service-level, localized keys + stable reasons)
// ---------------------------------------------------------------------------

describe('reserveManualImport request validation', () => {
  it('refuses a non-object body and unknown top-level keys with invalidRequest', async () => {
    for (const body of [null, [], 'x', 42]) {
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, body));
      expect(refused).toEqual({ status: 400, message: 'error.skill.import.invalidRequest', reason: 'body-not-object' });
    }
    const refused = await rejection(() =>
      rig().service.reserveManualImport(PRINCIPAL, baseRequest({ installationId: randomUUID() })),
    );
    expect(refused).toEqual({ status: 400, message: 'error.skill.import.invalidRequest', reason: 'unknown-key:installationId' });
  });

  it('refuses a missing or malformed workspaceId', async () => {
    for (const workspaceId of [undefined, '', 'workspace-1', 42]) {
      const request = baseRequest();
      request.workspaceId = workspaceId;
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, request));
      expect(refused).toEqual({ status: 400, message: 'error.skill.import.invalidRequest', reason: 'workspaceId-invalid' });
    }
  });

  it('validates the target through validateSkillTargetInput and never accepts a server-derived id', async () => {
    const cases: Array<[unknown, string]> = [
      [undefined, 'target-not-object'],
      [[], 'target-not-object'],
      ['workspace', 'target-not-object'],
      [{ kind: 'built-in' }, 'target-kind'],
      [{ kind: 'Workspace' }, 'target-kind'],
      [{ kind: 'workspace', workspaceId: WORKSPACE }, 'target-unknown-key:workspaceId'],
      [{ kind: 'personal', ownerId: PRINCIPAL.userId }, 'target-unknown-key:ownerId'],
      [{ kind: 'project', projectId: PROJECT, workspaceId: WORKSPACE }, 'target-unknown-key:workspaceId'],
      [{ kind: 'project' }, 'target-scope'],
      [{ kind: 'project', projectId: '  ' }, 'target-scope'],
      [{ kind: 'workspace', extra: true }, 'target-unknown-key:extra'],
    ];
    for (const [target, reason] of cases) {
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, baseRequest({ target })));
      expect(refused, JSON.stringify(target)).toEqual({
        status: 400,
        message: 'error.skill.import.invalidTarget',
        reason,
      });
    }
  });

  it('normalizes task roles and refuses empty, unknown, wildcard and non-string entries', async () => {
    const cases: Array<[unknown, string]> = [
      [undefined, 'not-an-array'],
      ['documentation', 'not-an-array'],
      [[], 'roles-empty'],
      [['*'], 'role-wildcard'],
      [['all'], 'role-wildcard'],
      [['reviewer'], 'role-unknown:reviewer'],
      [[7], 'role-not-string'],
      [['documentation', 'nope'], 'role-unknown:nope'],
    ];
    for (const [taskRoles, reason] of cases) {
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, baseRequest({ taskRoles })));
      expect(refused, JSON.stringify(taskRoles)).toEqual({
        status: 400,
        message: 'error.skill.import.invalidTaskRoles',
        reason,
      });
    }

    const { db, service } = rig();
    await service.reserveManualImport(
      PRINCIPAL,
      baseRequest({ taskRoles: ['handoff-ui', 'documentation', 'handoff-ui', 'handoff-backend'] }),
    );
    const row = [...db.jobs.values()][0]!;
    expect((row.manualImport as { taskRoles: string[] }).taskRoles).toEqual(['documentation', 'handoff-backend', 'handoff-ui']);
  });

  it('refuses an unknown or missing form', async () => {
    for (const form of [undefined, 'tar', 3, 'TEXT']) {
      const request = baseRequest();
      request.form = form;
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, request));
      expect(refused).toEqual({ status: 400, message: 'error.skill.import.invalidRequest', reason: 'form-invalid' });
    }
  });

  it('validates the text form: required non-empty string, no files, exact byte ceiling', async () => {
    const cases: Record<string, unknown>[] = [
      { text: undefined },
      { text: '' },
      { text: 42 },
      { files: [] },
      { files: [{ path: 'SKILL.md', sizeBytes: 1 }] },
    ];
    for (const overrides of cases) {
      const request = baseRequest(overrides);
      if ('text' in overrides && overrides.text === undefined) delete request.text;
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, request));
      expect(refused, JSON.stringify(overrides)).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason: overrides.files !== undefined ? 'files-not-allowed' : 'text-required',
      });
    }

    const oversized = await rejection(() =>
      rig().service.reserveManualImport(PRINCIPAL, baseRequest({ text: 'a'.repeat(SKILL_MANUAL_TEXT_MAX_BYTES + 1) })),
    );
    expect(oversized).toEqual({
      status: 400,
      message: 'error.skill.import.textTooLarge',
      reason: 'text-too-large',
    });

    // Multi-byte text under the character count but over the byte ceiling is refused too.
    const multibyteOversized = await rejection(() =>
      rig().service.reserveManualImport(
        PRINCIPAL,
        baseRequest({ text: '\u00e9'.repeat(SKILL_MANUAL_TEXT_MAX_BYTES / 2 + 1) }),
      ),
    );
    expect(multibyteOversized).toEqual({
      status: 400,
      message: 'error.skill.import.textTooLarge',
      reason: 'text-too-large',
    });

    // Exact UTF-8 ceiling passes: 2 bytes per 'é'.
    const atCap = '\u00e9'.repeat(SKILL_MANUAL_TEXT_MAX_BYTES / 2);
    const { db, service } = rig();
    await service.reserveManualImport(PRINCIPAL, baseRequest({ text: atCap }));
    expect(db.jobs.size).toBe(1);
  });

  it('refuses text on file/folder/zip forms and a missing or empty files array', async () => {
    for (const form of ['file', 'folder', 'zip']) {
      const refused = await rejection(() =>
        rig().service.reserveManualImport(PRINCIPAL, baseRequest({ form })),
      );
      expect(refused, form).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason: 'text-not-allowed',
      });

      for (const files of [undefined, [], 'SKILL.md']) {
        const request: Record<string, unknown> = filesRequest({ form });
        if (files !== undefined) request.files = files;
        const missing = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, request));
        expect(missing, `${form}:${JSON.stringify(files)}`).toEqual({
          status: 400,
          message: 'error.skill.import.invalidRequest',
          reason: 'files-required',
        });
      }
    }
  });

  it('enforces the declared file count per form', async () => {
    const two = [
      { path: 'SKILL.md', sizeBytes: 1 },
      { path: 'LICENSE', sizeBytes: 1 },
    ];
    for (const form of ['file', 'zip']) {
      const refused = await rejection(() =>
        rig().service.reserveManualImport(PRINCIPAL, filesRequest({ form, files: two })),
      );
      expect(refused, form).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason: 'file-count',
      });
    }

    const many = Array.from({ length: SKILL_TREE_MAX_FILES + 1 }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `files/${index}.md`,
      sizeBytes: 1,
    }));
    const refusedMany = await rejection(() =>
      rig().service.reserveManualImport(PRINCIPAL, filesRequest({ form: 'folder', files: many })),
    );
    expect(refusedMany).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'too-many-files',
    });
  });

  it('accepts the exact declared count, per-file, total and archive byte ceilings', async () => {
    const atCount = Array.from({ length: SKILL_TREE_MAX_FILES }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `files/${index}.md`,
      sizeBytes: 1,
    }));
    const countRig = rig();
    await countRig.service.reserveManualImport(PRINCIPAL, filesRequest({ form: 'folder', files: atCount }));
    expect(countRig.db.jobs.size).toBe(1);

    const atFileCap = rig();
    await atFileCap.service.reserveManualImport(
      PRINCIPAL,
      filesRequest({ form: 'file', files: [{ path: 'SKILL.md', sizeBytes: SKILL_TREE_MAX_FILE_BYTES }] }),
    );
    expect(atFileCap.db.jobs.size).toBe(1);

    const chunk = SKILL_TREE_MAX_FILE_BYTES;
    const atTotal = Array.from({ length: SKILL_TREE_MAX_TOTAL_BYTES / chunk }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `chunk-${index}.bin`,
      sizeBytes: chunk,
    }));
    const totalRig = rig();
    await totalRig.service.reserveManualImport(PRINCIPAL, filesRequest({ form: 'folder', files: atTotal }));
    expect(totalRig.db.jobs.size).toBe(1);

    const zipRig = rig();
    await zipRig.service.reserveManualImport(
      PRINCIPAL,
      filesRequest({ form: 'zip', files: [{ path: 'skill.zip', sizeBytes: SKILL_ZIP_MAX_ARCHIVE_BYTES }] }),
    );
    expect(zipRig.db.jobs.size).toBe(1);
  });

  it('validates every declared file strictly: shape, manifest path, duplicates and byte caps', async () => {
    const oneFile = (entry: unknown): Record<string, unknown> =>
      filesRequest({ form: 'folder', files: [entry] });

    const shapeCases: Array<[unknown, string]> = [
      ['SKILL.md', 'file-not-object'],
      [[], 'file-not-object'],
      [{ path: 'SKILL.md' }, 'file-fields'],
      [{ path: 'SKILL.md', sizeBytes: 1, mode: 0o755 }, 'file-unknown-key:mode'],
      [{ path: 'SKILL.md', sizeBytes: 1, executable: true }, 'file-unknown-key:executable'],
      [{ sizeBytes: 1 }, 'file-fields'],
      [{ path: 'SKILL.md', sizeBytes: 1, extra: 1 }, 'file-unknown-key:extra'],
    ];
    for (const [entry, reason] of shapeCases) {
      const refused = await rejection(() => rig().service.reserveManualImport(PRINCIPAL, oneFile(entry)));
      expect(refused, JSON.stringify(entry)).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason,
      });
    }

    const pathCases = ['', '/abs/SKILL.md', '../SKILL.md', 'a\\\\b', 'a//b', 'dir/', 'a:b', 'a/./b', 'e\u0301/SKILL.md', `${'a'.repeat(256)}`];
    for (const path of pathCases) {
      const refused = await rejection(() =>
        rig().service.reserveManualImport(PRINCIPAL, oneFile({ path, sizeBytes: 1 })),
      );
      expect(refused, path).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason: 'path-invalid',
      });
    }

    const duplicate = await rejection(() =>
      rig().service.reserveManualImport(
        PRINCIPAL,
        filesRequest({
          form: 'folder',
          files: [
            { path: 'SKILL.md', sizeBytes: 1 },
            { path: 'SKILL.md', sizeBytes: 2 },
          ],
        }),
      ),
    );
    expect(duplicate).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'duplicate-path:SKILL.md',
    });

    for (const sizeBytes of [-1, 1.5, '3', null, 2 ** 53]) {
      const refused = await rejection(() =>
        rig().service.reserveManualImport(PRINCIPAL, oneFile({ path: 'SKILL.md', sizeBytes })),
      );
      expect(refused, String(sizeBytes)).toEqual({
        status: 400,
        message: 'error.skill.import.invalidRequest',
        reason: 'size-invalid',
      });
    }

    const fileTooLarge = await rejection(() =>
      rig().service.reserveManualImport(
        PRINCIPAL,
        oneFile({ path: 'SKILL.md', sizeBytes: SKILL_TREE_MAX_FILE_BYTES + 1 }),
      ),
    );
    expect(fileTooLarge).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'file-too-large:SKILL.md',
    });

    const chunk = SKILL_TREE_MAX_FILE_BYTES;
    const overTotal = Array.from({ length: Math.ceil(SKILL_TREE_MAX_TOTAL_BYTES / chunk) + 1 }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `chunk-${index}.bin`,
      sizeBytes: chunk,
    }));
    const totalRefusal = await rejection(() =>
      rig().service.reserveManualImport(PRINCIPAL, filesRequest({ form: 'folder', files: overTotal })),
    );
    expect(totalRefusal).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'total-too-large',
    });
  });

  it('validates the zip form: exactly one .zip entry within the archive ceiling', async () => {
    const notZip = await rejection(() =>
      rig().service.reserveManualImport(
        PRINCIPAL,
        filesRequest({ form: 'zip', files: [{ path: 'SKILL.md', sizeBytes: 10 }] }),
      ),
    );
    expect(notZip).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'zip-path',
    });

    const tooLarge = await rejection(() =>
      rig().service.reserveManualImport(
        PRINCIPAL,
        filesRequest({ form: 'zip', files: [{ path: 'skill.zip', sizeBytes: SKILL_ZIP_MAX_ARCHIVE_BYTES + 1 }] }),
      ),
    );
    expect(tooLarge).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'archive-too-large',
    });

    // The archive cap is the zip entry's own limit, above the 2 MiB file cap.
    const { bucket, service } = rig();
    const response = await service.reserveManualImport(
      PRINCIPAL,
      filesRequest({ form: 'zip', files: [{ path: 'skill.zip', sizeBytes: SKILL_TREE_MAX_FILE_BYTES + 1 }] }),
    );
    expect(response.uploads).toHaveLength(1);
    expect(bucket.presigns[0]?.contentType).toBe('application/octet-stream');
  });

  it('applies the package root rule to file/folder declarations with the validator vocabulary', async () => {
    const cases: Array<[string[], { code: string; reason: string }]> = [
      [['README.md'], { code: 'missing-skill-md', reason: 'skill-md-missing' }],
      [['a/b/SKILL.md'], { code: 'missing-skill-md', reason: 'skill-md-missing' }],
      [
        ['SKILL.md', 'nested/SKILL.md'],
        { code: 'duplicate-skill-md', reason: 'skill-md-duplicate:nested/SKILL.md' },
      ],
      [
        ['a/SKILL.md', 'b/SKILL.md'],
        { code: 'duplicate-skill-md', reason: 'skill-md-duplicate:b/SKILL.md' },
      ],
      [
        ['pkg/SKILL.md', 'other/x.md'],
        { code: 'invalid-manifest', reason: 'ambiguous-root' },
      ],
    ];
    for (const [paths, expected] of cases) {
      const refused = await rejection(() =>
        rig().service.reserveManualImport(
          PRINCIPAL,
          filesRequest({ form: 'folder', files: paths.map((path) => ({ path, sizeBytes: 1 })) }),
        ),
      );
      expect(refused, paths.join(',')).toEqual({
        status: 400,
        message: 'error.skill.import.invalidPackage',
        reason: expected.reason,
        packageCode: expected.code,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Root rule shared with #1907 (table-tested against decodeSkillZip)
// ---------------------------------------------------------------------------

describe('resolveSkillPackageRoot', () => {
  const table: Array<{
    paths: string[];
    resolution:
      | { ok: true; folderName: string | null; paths: string[] }
      | { ok: false; code: string; reason: string };
  }> = [
    {
      paths: ['SKILL.md', 'LICENSE'],
      resolution: { ok: true, folderName: null, paths: ['SKILL.md', 'LICENSE'] },
    },
    {
      paths: ['pkg/SKILL.md', 'pkg/LICENSE', 'pkg/references/a.md'],
      resolution: { ok: true, folderName: 'pkg', paths: ['SKILL.md', 'LICENSE', 'references/a.md'] },
    },
    {
      paths: ['pkg/SKILL.md'],
      resolution: { ok: true, folderName: 'pkg', paths: ['SKILL.md'] },
    },
    { paths: ['README.md'], resolution: { ok: false, code: 'missing-skill-md', reason: 'skill-md-missing' } },
    { paths: ['a/b/SKILL.md'], resolution: { ok: false, code: 'missing-skill-md', reason: 'skill-md-missing' } },
    {
      paths: ['SKILL.md', 'x/SKILL.md'],
      resolution: { ok: false, code: 'duplicate-skill-md', reason: 'skill-md-duplicate:x/SKILL.md' },
    },
    {
      paths: ['a/SKILL.md', 'b/SKILL.md'],
      resolution: { ok: false, code: 'duplicate-skill-md', reason: 'skill-md-duplicate:b/SKILL.md' },
    },
    {
      paths: ['pkg/SKILL.md', 'other/x.md'],
      resolution: { ok: false, code: 'invalid-manifest', reason: 'ambiguous-root' },
    },
  ];

  it.each(table)('resolves $paths.paths the way decodeSkillZip does', (entry) => {
    expect(resolveSkillPackageRoot(entry.paths)).toEqual(entry.resolution);
    const zip = zipOf(
      Object.fromEntries(entry.paths.map((path) => [path, { bytes: path.endsWith('SKILL.md') ? SKILL_MD : utf8('x') }])),
    );
    const decoded = decodeSkillZip(zip);
    if (entry.resolution.ok) {
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(decoded.package.folderName).toBe(entry.resolution.folderName);
        expect(decoded.package.entries.map((item) => item.path).sort()).toEqual([...entry.resolution.paths].sort());
      }
    } else {
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) {
        expect({ code: decoded.code, reason: decoded.reason }).toEqual({
          code: entry.resolution.code,
          reason: entry.resolution.reason,
        });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Reserve: policy, job shape, presigned targets and text storage
// ---------------------------------------------------------------------------

describe('reserveManualImport', () => {
  it('answers a denied manage action with 403 when discover is allowed and 404 when it is hidden', async () => {
    const visible = rig(policyByAction({ manage: { allowed: false, reason: 'not-admin' }, discover: { allowed: true, reason: 'allowed' } }));
    const forbidden = await rejection(() => visible.service.reserveManualImport(PRINCIPAL, baseRequest()));
    expect(forbidden).toEqual({ status: 403, message: 'error.skill.import.manageRequired' });
    expect(visible.db.calls.jobCreate).toBe(0);
    expect(visible.bucket.presigns).toEqual([]);
    expect(visible.bucket.counts.puts).toBe(0);

    const hidden = rig(policyByAction({ manage: { allowed: false, reason: 'project-hidden' }, discover: { allowed: false, reason: 'project-hidden' } }));
    const missing = await rejection(() => hidden.service.reserveManualImport(PRINCIPAL, baseRequest()));
    expect(missing).toEqual({ status: 404, message: 'error.skill.import.notFound' });
    expect(hidden.db.calls.jobCreate).toBe(0);
    expect(hidden.bucket.presigns).toEqual([]);
    expect(hidden.bucket.counts.puts).toBe(0);
  });

  it('asks the policy for manage at the server-resolved target and creates the pending handle', async () => {
    const workspacePolicy = policyAlways();
    const workspaceRig = rig(workspacePolicy);
    const before = Date.now();
    const reserved = await workspaceRig.service.reserveManualImport(PRINCIPAL, baseRequest());
    const after = Date.now();

    expect(workspacePolicy.calls).toHaveLength(1);
    expect(workspacePolicy.calls[0]).toMatchObject({
      action: 'manage',
      target: { kind: 'workspace', workspaceId: WORKSPACE },
      context: { workspaceId: WORKSPACE },
    });
    expect(Object.keys(reserved).sort()).toEqual(['expiresAt', 'form', 'importId', 'status', 'target', 'uploads']);
    expect(reserved).toMatchObject({
      target: { kind: 'workspace' },
      form: 'text',
      status: 'pending-upload',
      uploads: [],
    });
    const expires = Date.parse(reserved.expiresAt);
    expect(expires).toBeGreaterThanOrEqual(before + 900 * 1000);
    expect(expires).toBeLessThanOrEqual(after + 900 * 1000);

    const row = workspaceRig.db.jobs.get(reserved.importId)!;
    expect(row).toMatchObject({
      targetKind: 'workspace',
      workspaceId: WORKSPACE,
      projectId: null,
      ownerId: null,
      installationId: null,
      stagedVersionId: null,
      sourceKind: 'manual',
      sourceLocator: null,
      sourceRevision: null,
      status: 'pending-upload',
      errorCode: null,
      createdBy: PRINCIPAL.userId,
    });
    expect(row.expiresAt?.toISOString()).toBe(reserved.expiresAt);
    const snapshot = row.manualImport as { form: string; taskRoles: string[]; files: Array<Record<string, unknown>> };
    expect(snapshot.form).toBe('text');
    expect(snapshot.taskRoles).toEqual(['documentation']);
    const textBytes = utf8(baseRequest().text as string);
    expect(snapshot.files).toEqual([
      { path: 'SKILL.md', sizeBytes: textBytes.length, versionId: workspaceRig.bucket.versionsOf(skillObjectKey(skillStagingPrefix(WORKSPACE, reserved.importId), 'SKILL.md'))[0]?.versionId },
    ]);
    expect(workspaceRig.bucket.counts.puts).toBe(1);
    expect(workspaceRig.bucket.keys()).toEqual([skillObjectKey(skillStagingPrefix(WORKSPACE, reserved.importId), 'SKILL.md')]);
    expect(JSON.stringify(reserved)).not.toMatch(/skills\/staging|workspaces\/|objectPointers|manualImport/);
  });

  it('derives the project target and the personal owner on the server, echoing only the input target', async () => {
    const projectPolicy = policyAlways();
    const project = rig(projectPolicy);
    const projectResponse = await project.service.reserveManualImport(
      PRINCIPAL,
      baseRequest({ target: { kind: 'project', projectId: PROJECT } }),
    );
    expect(projectResponse.target).toEqual({ kind: 'project', projectId: PROJECT });
    expect(projectPolicy.calls[0]).toMatchObject({
      action: 'manage',
      target: { kind: 'project', workspaceId: WORKSPACE, projectId: PROJECT },
      context: { workspaceId: WORKSPACE },
    });
    expect(project.db.jobs.get(projectResponse.importId)).toMatchObject({
      targetKind: 'project',
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      ownerId: null,
    });

    const personalPolicy = policyAlways();
    const personal = rig(personalPolicy);
    const personalResponse = await personal.service.reserveManualImport(
      PRINCIPAL,
      filesRequest({ target: { kind: 'personal' }, form: 'folder', files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length }] }),
    );
    expect(personalResponse.target).toEqual({ kind: 'personal' });
    expect(personalPolicy.calls[0]).toMatchObject({
      action: 'manage',
      target: { kind: 'personal', workspaceId: WORKSPACE, ownerId: PRINCIPAL.userId },
    });
    const row = personal.db.jobs.get(personalResponse.importId)!;
    expect(row).toMatchObject({ targetKind: 'personal', workspaceId: WORKSPACE, projectId: null, ownerId: PRINCIPAL.userId });
  });

  it('presigns every declared file under the job staging prefix with the tree media type and declared length', async () => {
    const { bucket, db, service } = rig();
    const files = [
      { path: 'SKILL.md', sizeBytes: 11 },
      { path: 'references/checklist.md', sizeBytes: 22 },
      { path: 'assets/badge.png', sizeBytes: 33 },
      { path: 'LICENSE', sizeBytes: 44 },
      { path: 'scripts/run.py', sizeBytes: 55 },
    ];
    const reserved = await service.reserveManualImport(PRINCIPAL, filesRequest({ form: 'folder', files }));

    expect(reserved.uploads).toHaveLength(files.length);
    const prefix = skillStagingPrefix(WORKSPACE, reserved.importId);
    const byPath = new Map(reserved.uploads.map((upload) => [upload.path, upload]));
    const expectedTypes: Record<string, string> = {
      'SKILL.md': 'text/markdown',
      'references/checklist.md': 'text/markdown',
      'assets/badge.png': 'image/png',
      LICENSE: 'text/plain',
      'scripts/run.py': 'text/x-python',
    };
    for (const file of files) {
      const upload = byPath.get(file.path)!;
      expect(upload.method).toBe('PUT');
      expect(upload.headers).toEqual({ 'Content-Type': expectedTypes[file.path] });
      expect(upload.expiresAt).toBe(reserved.expiresAt);
      expect(upload.url).toContain(skillObjectKey(prefix, file.path));
    }
    expect(bucket.presigns).toHaveLength(files.length);
    for (const presign of bucket.presigns) {
      expect(presign.expiresInSeconds).toBeGreaterThan(0);
      expect(presign.expiresInSeconds).toBeLessThanOrEqual(SKILL_MANUAL_IMPORT_TTL_SECONDS);
      expect(presign.bindContentType).toBe(true);
      expect(presign.key.startsWith(`${prefix}/`)).toBe(true);
    }
    expect(bucket.presigns.map((presign) => presign.contentLength)).toEqual(files.map((file) => file.sizeBytes));
    const snapshot = db.jobs.get(reserved.importId)!.manualImport as { files: Array<Record<string, unknown>> };
    expect(snapshot.files).toEqual(files);
    // The only place an object key may appear is inside the presigned URL itself.
    const withoutUrls = {
      ...reserved,
      uploads: reserved.uploads.map((upload) => ({ ...upload, url: 'presigned' })),
    };
    expect(JSON.stringify(withoutUrls)).not.toMatch(/skills\/staging|workspaces\//);
  });

  it('signs the declared content type and length and the remaining reservation lifetime with the real presigner', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T12:00:00.275Z'));
      const real = offlineStorage();
      const { bucket, db, service } = rig();
      const signatures: Array<{
        amzDate: string | null;
        signedHeaders: string | null;
        expires: string | null;
        expiresInSeconds: number;
        bindContentType: boolean;
      }> = [];
      let call = 0;
      // The database insert finishes at 12:00:30.400, leaving a fractional
      // number of whole seconds before the 12:15:00 handle expiry.
      const create = db.skillImportJob.create;
      db.skillImportJob.create = async (args) => {
        const row = await create(args);
        vi.setSystemTime(new Date('2026-12-21T12:00:30.400Z'));
        return row;
      };
      bucket.presignPut = async (key, contentType, expiresInSeconds = 900, opts = {}) => {
        call += 1;
        // Another 15.5 s pass before the first real signature. The signature
        // must still be dated 12:00:30 (the signedAt handed over with 870 s),
        // so signed time + duration cannot pass the handle's 12:15:00 expiry.
        if (call === 1) vi.setSystemTime(new Date('2026-12-21T12:00:45.900Z'));
        const url = await real.presignPut(key, contentType, expiresInSeconds, opts);
        const params = new URL(url).searchParams;
        signatures.push({
          amzDate: params.get('X-Amz-Date'),
          signedHeaders: params.get('X-Amz-SignedHeaders'),
          expires: params.get('X-Amz-Expires'),
          expiresInSeconds,
          bindContentType: opts.bindContentType === true,
        });
        return url;
      };

      const reserved = await service.reserveManualImport(
        PRINCIPAL,
        filesRequest({
          form: 'folder',
          files: [
            { path: 'SKILL.md', sizeBytes: 11 },
            { path: 'references/checklist.md', sizeBytes: 22 },
          ],
        }),
      );

      expect(reserved.expiresAt).toBe('2026-12-21T12:15:00.000Z');
      expect(reserved.uploads.map((upload) => upload.expiresAt)).toEqual([reserved.expiresAt, reserved.expiresAt]);
      expect(signatures).toEqual([
        {
          amzDate: '20261221T120030Z',
          signedHeaders: 'content-length;content-type;host',
          expires: '870',
          expiresInSeconds: 870,
          bindContentType: true,
        },
        {
          amzDate: '20261221T120045Z',
          signedHeaders: 'content-length;content-type;host',
          expires: '855',
          expiresInSeconds: 855,
          bindContentType: true,
        },
      ]);
      for (const signature of signatures) {
        const signedExpiry = parseAmzDate(signature.amzDate) + Number(signature.expires) * 1000;
        expect(signedExpiry).toBe(Date.parse(reserved.expiresAt));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to sign an upload URL once the reservation has reached expiry', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
      const { bucket, db, service } = rig();
      const create = db.skillImportJob.create;
      db.skillImportJob.create = async (args) => {
        const row = await create(args);
        vi.setSystemTime(new Date('2026-12-21T12:15:00.000Z'));
        return row;
      };

      const refused = await rejection(() =>
        service.reserveManualImport(
          PRINCIPAL,
          filesRequest({
            form: 'folder',
            files: [
              { path: 'SKILL.md', sizeBytes: 11 },
              { path: 'references/checklist.md', sizeBytes: 22 },
            ],
          }),
        ),
      );
      expect(refused).toEqual({ status: 410, message: 'error.skill.import.expired' });
      expect(bucket.presigns).toEqual([]);
      expect(db.jobs.size).toBe(1);
      expect([...db.jobs.values()][0]?.expiresAt?.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it('canonicalizes uppercase workspace and project UUIDs before policy, staging keys and lookups', async () => {
    const policy = policyAlways();
    const { db, bucket, service } = rig(policy);
    const reserved = await service.reserveManualImport(
      PRINCIPAL,
      filesRequest({
        workspaceId: WORKSPACE.toUpperCase(),
        target: { kind: 'project', projectId: PROJECT.toUpperCase() },
        form: 'folder',
        files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length }],
      }),
    );

    expect(policy.calls[0]?.target).toEqual({ kind: 'project', workspaceId: WORKSPACE, projectId: PROJECT });
    expect(policy.calls[0]?.context).toEqual({ workspaceId: WORKSPACE });
    // PostgreSQL round trip: UUID columns come back lowercase.
    const row = db.jobs.get(reserved.importId)!;
    row.workspaceId = row.workspaceId?.toLowerCase() ?? null;
    row.projectId = row.projectId?.toLowerCase() ?? null;
    const stagingPrefix = skillStagingPrefix(WORKSPACE, reserved.importId);
    expect(bucket.presigns[0]?.key).toBe(skillObjectKey(stagingPrefix, 'SKILL.md'));

    await bucket.putObjectBytesVersioned(
      skillObjectKey(stagingPrefix, 'SKILL.md'),
      SKILL_MD,
      'text/markdown',
    );
    bucket.resetCounts();
    const handle = await service.finalizeManualImport(PRINCIPAL, reserved.importId.toUpperCase(), {
      workspaceId: WORKSPACE.toUpperCase(),
    });
    expect(handle).toMatchObject({ status: 'staged', name: 'release-notes', installationId: expect.any(String) });
    expect(db.jobs.get(reserved.importId)).toMatchObject({
      status: 'staged',
      workspaceId: WORKSPACE,
      projectId: PROJECT,
    });
  });

  it('canonicalizes the caller principal before personal policy decisions', async () => {
    const seen: Array<{ principal: Principal; action: string; target: SkillTarget }> = [];
    const policy = {
      calls: [],
      decide: async (principal: Principal, action: string, target: SkillTarget) => {
        seen.push({ principal, action, target });
        // The personal rule from decideSkillPolicy: the owner must match verbatim.
        if (target.kind === 'personal' && principal.userId !== target.ownerId) {
          return { allowed: false, reason: 'not-owner' };
        }
        return { allowed: true, reason: 'allowed' };
      },
    } as unknown as PolicyScript;
    const { db, bucket, service } = rig(policy);
    const uppercaseUserId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const ownerId = uppercaseUserId.toLowerCase();
    const uppercasePrincipal: Principal = { ...PRINCIPAL, userId: uppercaseUserId };
    expect(uppercasePrincipal.userId).not.toBe(ownerId);

    const reserved = await service.reserveManualImport(
      uppercasePrincipal,
      filesRequest({
        target: { kind: 'personal' },
        form: 'folder',
        files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length }],
      }),
    );
    expect(db.jobs.get(reserved.importId)).toMatchObject({
      targetKind: 'personal',
      ownerId,
      createdBy: ownerId,
    });
    await bucket.putObjectBytesVersioned(
      skillObjectKey(skillStagingPrefix(WORKSPACE, reserved.importId), 'SKILL.md'),
      SKILL_MD,
      'text/markdown',
    );
    const staged = await service.finalizeManualImport(uppercasePrincipal, reserved.importId, {
      workspaceId: WORKSPACE,
    });
    expect(staged).toMatchObject({ status: 'staged', name: 'release-notes' });
    expect(seen.every((call) => call.principal.userId === ownerId)).toBe(true);
    expect(seen.map((call) => call.target)).toEqual([
      { kind: 'personal', workspaceId: WORKSPACE, ownerId },
      { kind: 'personal', workspaceId: WORKSPACE, ownerId },
    ]);
  });

  it('records a durable staging cleanup obligation for an ambiguous text put and the sweeper retries an interrupted purge', async () => {
    const { db, bucket, service } = rig();
    const original = bucket.putObjectBytesVersioned.bind(bucket);
    // The object lands in the bucket, then its acknowledgement is lost.
    bucket.putObjectBytesVersioned = async (key, bytes, contentType) => {
      await original(key, bytes, contentType);
      throw new Error('lost put acknowledgement');
    };
    await expect(service.reserveManualImport(PRINCIPAL, baseRequest())).rejects.toThrow('lost put acknowledgement');
    bucket.putObjectBytesVersioned = original;

    const row = [...db.jobs.values()][0]!;
    const stagingPrefix = skillStagingPrefix(WORKSPACE, row.id);
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toBe(SKILL_STAGING_CLEANUP_PENDING);
    expect(bucket.keys()).toEqual([skillObjectKey(stagingPrefix, 'SKILL.md')]);

    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );
    bucket.failPurge = true;
    await expect(sweeper.runOnce(new Date())).rejects.toThrow('simulated purge failure');
    expect(db.jobs.get(row.id)?.errorCode).toBe(SKILL_STAGING_CLEANUP_PENDING);
    expect(bucket.keys()).toEqual([skillObjectKey(stagingPrefix, 'SKILL.md')]);

    bucket.failPurge = false;
    await expect(sweeper.runOnce(new Date())).resolves.toBe(1);
    expect(db.jobs.get(row.id)).toMatchObject({ status: 'cancelled', errorCode: SKILL_STAGING_EXPIRED });
    expect(bucket.purges).toEqual([`${stagingPrefix}/`]);
    expect(bucket.keys()).toEqual([]);
  });

  it('keeps re-purging late staging writes after each delayed pass without touching version objects', async () => {
    const { db, bucket } = rig();
    const job = seedJob(db, {
      status: 'pending-upload',
      expiresAt: new Date('2026-12-21T12:00:00.000Z'),
    });
    const stagingPrefix = skillStagingPrefix(WORKSPACE, job.id);
    const stagingKey = skillObjectKey(stagingPrefix, 'SKILL.md');
    await bucket.putObjectBytesVersioned(stagingKey, SKILL_MD, 'text/markdown');
    // A version object under its own prefix must survive every staging purge.
    const versionPrefix = skillVersionPrefix(WORKSPACE, randomUUID(), randomUUID());
    const versionKey = skillObjectKey(versionPrefix, 'SKILL.md');
    await bucket.putObjectBytesVersioned(versionKey, REFERENCE_MD, 'text/markdown');
    bucket.purges.length = 0;

    const now = new Date('2026-12-21T12:00:01.000Z');
    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );
    expect(await sweeper.runOnce(now)).toBe(1);
    expect(db.jobs.get(job.id)).toMatchObject({
      status: 'cancelled',
      errorCode: SKILL_STAGING_EXPIRED,
      stagingRecheckAfter: new Date(now.getTime() + SKILL_STAGING_RECHECK_DELAY_MS),
      stagingRecheckCount: 0,
    });
    expect(bucket.keys()).toEqual([versionKey]);

    // The PUT started before expiry and lands after the first cleanup pass.
    await bucket.putObjectBytesVersioned(stagingKey, SKILL_MD, 'text/markdown');
    expect(bucket.keys()).toContain(stagingKey);
    bucket.purges.length = 0;

    const later = new Date(now.getTime() + SKILL_STAGING_RECHECK_DELAY_MS);
    expect(await sweeper.runOnce(later)).toBe(0);
    expect(db.jobs.get(job.id)).toMatchObject({
      status: 'cancelled',
      errorCode: SKILL_STAGING_EXPIRED,
      stagingRecheckAfter: new Date(later.getTime() + SKILL_STAGING_RECHECK_DELAY_MS),
      stagingRecheckCount: 1,
    });
    expect(bucket.keys()).toEqual([versionKey]);
    expect(bucket.purges).toEqual([`${stagingPrefix}/`]);

    // Another PUT can finish after the delayed pass; eligibility is retained
    // (the marker advances instead of clearing) and the next pass purges it.
    await bucket.putObjectBytesVersioned(stagingKey, SKILL_MD, 'text/markdown');
    expect(bucket.keys()).toContain(stagingKey);
    const afterDelayed = new Date(later.getTime() + SKILL_STAGING_RECHECK_DELAY_MS);
    expect(await sweeper.runOnce(afterDelayed)).toBe(0);
    expect(db.jobs.get(job.id)).toMatchObject({
      status: 'cancelled',
      errorCode: SKILL_STAGING_EXPIRED,
      stagingRecheckCount: 2,
    });
    expect(bucket.keys()).toEqual([versionKey]);
    expect(bucket.purges).toEqual([`${stagingPrefix}/`, `${stagingPrefix}/`]);
    expect(db.jobs.get(job.id)?.stagingRecheckAfter).not.toBeNull();
  });

  it('measures the delayed recheck from purge completion rather than sweep start', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-21T12:00:00.000Z');
      vi.setSystemTime(start);
      const { db, bucket } = rig();
      const job = seedJob(db, {
        status: 'pending-upload',
        expiresAt: new Date(start.getTime() - 1_000),
      });
      const originalPurge = bucket.purgePrefix.bind(bucket);
      bucket.purgePrefix = async (prefix) => {
        await originalPurge(prefix);
        // The purge itself takes 30 s after the sweep sampled its pass clock.
        vi.setSystemTime(new Date(start.getTime() + 30_000));
      };
      const sweeper = new SkillStagingSweeper(
        db as unknown as PrismaService,
        bucket as unknown as StorageService,
        silentLogger,
      );
      expect(await sweeper.runOnce()).toBe(1);
      expect(db.jobs.get(job.id)?.stagingRecheckAfter).toEqual(
        new Date(start.getTime() + 30_000 + SKILL_STAGING_RECHECK_DELAY_MS),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets healthy prefixes past a full batch of persistent failures', async () => {
    const { db, bucket } = rig();
    const due = new Date();
    for (let i = 0; i < SKILL_STAGING_RECHECK_BATCH_SIZE; i++) {
      seedRecheckJob(db, new Date(due.getTime() - 1_000));
    }
    const healthy = seedRecheckJob(db, due);
    const prefix = `${skillStagingPrefix(WORKSPACE, healthy.id)}/`;
    const purge = bucket.purgePrefix.bind(bucket);
    bucket.purgePrefix = async (key) => {
      if (key !== prefix) throw new Error('persistent failure');
      await purge(key);
    };
    const sweeper = new SkillStagingSweeper(db as unknown as PrismaService, bucket as unknown as StorageService, silentLogger);
    await expect(sweeper.runOnce(due)).rejects.toThrow(AggregateError);
    await expect(sweeper.runOnce(new Date(due.getTime() + SKILL_STAGING_RECHECK_LEASE_MS))).rejects.toThrow(AggregateError);
    expect(bucket.purges).toEqual([prefix]);
  });

  it('keeps a slow purge leased and skips queued prefixes another instance finished', async () => {
    vi.useFakeTimers();
    try {
      const { db, bucket } = rig();
      const jobs = [seedRecheckJob(db, new Date(Date.now() - 1_000)), seedRecheckJob(db, new Date())];
      const sweeper = () => new SkillStagingSweeper(db as unknown as PrismaService, bucket as unknown as StorageService, silentLogger);
      const purge = bucket.purgePrefix.bind(bucket);
      let slow = true;
      bucket.purgePrefix = async (prefix) => {
        if (slow) {
          slow = false;
          await vi.advanceTimersByTimeAsync(SKILL_STAGING_RECHECK_LEASE_MS + 1);
          await sweeper().runOnce();
        }
        await purge(prefix);
      };
      await sweeper().runOnce();
      expect(bucket.purges.sort()).toEqual(jobs.map((job) => `${skillStagingPrefix(WORKSPACE, job.id)}/`).sort());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry another instance’s in-flight first purge as interrupted cleanup', async () => {
    const { db, bucket } = rig();
    const now = new Date();
    const job = seedJob(db, { status: 'pending-upload', expiresAt: new Date(now.getTime() - 1_000) });
    const sweeper = () => new SkillStagingSweeper(db as unknown as PrismaService, bucket as unknown as StorageService, silentLogger);
    const purge = bucket.purgePrefix.bind(bucket);
    bucket.purgePrefix = async (prefix) => {
      bucket.purgePrefix = purge;
      expect(await sweeper().runOnce(now)).toBe(0);
      await purge(prefix);
    };
    expect(await sweeper().runOnce(now)).toBe(1);
    expect(bucket.purges).toEqual([`${skillStagingPrefix(WORKSPACE, job.id)}/`]);
  });

  it('continues other rechecks when one purge fails and retries the failed prefix next pass', async () => {
    const { db, bucket } = rig();
    const due = new Date('2026-12-21T12:00:00.000Z');
    const failing = seedRecheckJob(db, new Date(due.getTime() - 1_000));
    const healthy = seedRecheckJob(db, due);
    const failingKey = skillObjectKey(skillStagingPrefix(WORKSPACE, failing.id), 'SKILL.md');
    const healthyKey = skillObjectKey(skillStagingPrefix(WORKSPACE, healthy.id), 'SKILL.md');
    await bucket.putObjectBytesVersioned(failingKey, SKILL_MD, 'text/markdown');
    await bucket.putObjectBytesVersioned(healthyKey, SKILL_MD, 'text/markdown');
    const originalPurge = bucket.purgePrefix.bind(bucket);
    let failOnce = true;
    bucket.purgePrefix = async (prefix) => {
      if (failOnce && prefix === `${skillStagingPrefix(WORKSPACE, failing.id)}/`) {
        failOnce = false;
        throw new Error('first prefix failed');
      }
      return originalPurge(prefix);
    };
    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );

    await expect(sweeper.runOnce(due)).rejects.toThrow('first prefix failed');
    expect(bucket.keys()).not.toContain(healthyKey);
    expect(db.jobs.get(healthy.id)).toMatchObject({ stagingRecheckCount: 1 });
    expect(bucket.keys()).toContain(failingKey);
    expect(db.jobs.get(failing.id)).toMatchObject({
      stagingRecheckAfter: new Date(due.getTime() + SKILL_STAGING_RECHECK_LEASE_MS),
      stagingRecheckCount: 0,
    });

    await expect(sweeper.runOnce(new Date(due.getTime() + SKILL_STAGING_RECHECK_LEASE_MS))).resolves.toBe(0);
    expect(bucket.keys()).not.toContain(failingKey);
    expect(db.jobs.get(failing.id)).toMatchObject({ stagingRecheckCount: 1 });
  });

  it('leases due rechecks before storage so concurrent sweeps purge each prefix once', async () => {
    const { db, bucket } = rig();
    const due = new Date('2026-12-21T12:00:00.000Z');
    const jobs = Array.from({ length: 4 }, (_, index) =>
      seedRecheckJob(db, new Date(due.getTime() - 4_000 + index * 1_000)),
    );
    for (const job of jobs) {
      await bucket.putObjectBytesVersioned(
        skillObjectKey(skillStagingPrefix(WORKSPACE, job.id), 'SKILL.md'),
        SKILL_MD,
        'text/markdown',
      );
    }
    bucket.purges.length = 0;
    const observed: Array<{ lease: Date | null; count: number }> = [];
    const originalPurge = bucket.purgePrefix.bind(bucket);
    bucket.purgePrefix = async (prefix) => {
      const job = jobs.find((candidate) => prefix === `${skillStagingPrefix(WORKSPACE, candidate.id)}/`);
      if (job !== undefined) {
        const row = db.jobs.get(job.id)!;
        observed.push({ lease: row.stagingRecheckAfter, count: row.stagingRecheckCount });
      }
      return originalPurge(prefix);
    };
    const left = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );
    const right = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );

    await Promise.all([left.runOnce(due), right.runOnce(due)]);
    expect([...bucket.purges].sort()).toEqual(
      jobs.map((job) => `${skillStagingPrefix(WORKSPACE, job.id)}/`).sort(),
    );
    expect(observed).toHaveLength(jobs.length);
    for (const entry of observed) {
      expect(entry.lease?.getTime()).toBeGreaterThan(due.getTime());
      expect(entry.count).toBe(0);
    }
    for (const job of jobs) expect(db.jobs.get(job.id)?.stagingRecheckCount).toBe(1);
  });

  it('bounds and orders each recheck batch, leaving the rest for later passes', async () => {
    const { db, bucket } = rig();
    const due = new Date('2026-12-21T12:00:00.000Z');
    const total = SKILL_STAGING_RECHECK_BATCH_SIZE + 2;
    const jobs = Array.from({ length: total }, (_, index) =>
      seedRecheckJob(db, new Date(due.getTime() - (total - index) * 1_000)),
    );
    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );

    await expect(sweeper.runOnce(due)).resolves.toBe(0);
    expect(bucket.purges).toEqual(
      jobs.slice(0, SKILL_STAGING_RECHECK_BATCH_SIZE).map((job) => `${skillStagingPrefix(WORKSPACE, job.id)}/`),
    );
    for (const job of jobs.slice(0, SKILL_STAGING_RECHECK_BATCH_SIZE)) {
      expect(db.jobs.get(job.id)?.stagingRecheckCount).toBe(1);
    }
    for (const job of jobs.slice(SKILL_STAGING_RECHECK_BATCH_SIZE)) {
      expect(db.jobs.get(job.id)?.stagingRecheckCount).toBe(0);
    }

    await expect(sweeper.runOnce(due)).resolves.toBe(0);
    expect(bucket.purges).toHaveLength(total);
    for (const job of jobs.slice(SKILL_STAGING_RECHECK_BATCH_SIZE)) {
      expect(db.jobs.get(job.id)?.stagingRecheckCount).toBe(1);
    }
  });

  it('recovers a recheck lease left by a crashed pass once the lease expires', async () => {
    const { db, bucket } = rig();
    const due = new Date('2026-12-21T12:00:00.000Z');
    const leaseUntil = new Date(due.getTime() + SKILL_STAGING_RECHECK_LEASE_MS);
    const job = seedRecheckJob(db, leaseUntil);
    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      silentLogger,
    );

    await expect(sweeper.runOnce(due)).resolves.toBe(0);
    expect(bucket.purges).toEqual([]);
    expect(db.jobs.get(job.id)).toMatchObject({ stagingRecheckCount: 0, stagingRecheckAfter: leaseUntil });

    await expect(sweeper.runOnce(leaseUntil)).resolves.toBe(0);
    expect(bucket.purges).toEqual([`${skillStagingPrefix(WORKSPACE, job.id)}/`]);
    expect(db.jobs.get(job.id)).toMatchObject({
      stagingRecheckCount: 1,
      stagingRecheckAfter: new Date(leaseUntil.getTime() + SKILL_STAGING_RECHECK_DELAY_MS),
    });
  });

  it('logs routine rechecks separately from newly expired uploads', async () => {
    const { db, bucket } = rig();
    const now = new Date();
    seedJob(db, { status: 'pending-upload', expiresAt: new Date(now.getTime() - 1_000) });
    seedRecheckJob(db, new Date(now.getTime() - 1_000));
    const logs: string[] = [];
    const logger = {
      log: (line: string) => logs.push(line),
      warn: () => undefined,
      error: () => undefined,
    } as unknown as Logger;
    const sweeper = new SkillStagingSweeper(
      db as unknown as PrismaService,
      bucket as unknown as StorageService,
      logger,
    );

    await sweeper.sweep();
    expect(logs).toEqual([
      'expired 1 abandoned skill staging upload',
      'rechecked 1 expired skill staging prefix for late uploads',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Finalize: authorization, state machine, staging verification, claim recovery
// ---------------------------------------------------------------------------

describe('finalizeManualImport', () => {
  it('answers a missing, foreign, other-workspace, non-manual or malformed handle with one 404 shape', async () => {
    const { db, service } = rig();
    const staged = seedJob(db);
    const missingId = randomUUID();

    const missing = await rejection(() => service.finalizeManualImport(PRINCIPAL, missingId, { workspaceId: WORKSPACE }));
    expect(missing).toEqual({ status: 404, message: 'error.skill.import.notFound' });

    const cases: Array<[string, () => Promise<unknown>]> = [
      ['non-uuid', () => service.finalizeManualImport(PRINCIPAL, 'not-a-uuid', { workspaceId: WORKSPACE })],
      [
        'other user',
        () =>
          service.finalizeManualImport({ ...PRINCIPAL, userId: OTHER_USER }, staged.id, { workspaceId: WORKSPACE }),
      ],
      [
        'other workspace body',
        () => service.finalizeManualImport(PRINCIPAL, staged.id, { workspaceId: OTHER_WORKSPACE }),
      ],
    ];
    db.jobs.set('manual-null', { ...staged, id: 'manual-null', manualImport: null });
    db.jobs.set('manual-bad-form', {
      ...staged,
      id: 'manual-bad-form',
      manualImport: { form: 'tar', taskRoles: ['documentation'], files: [{ path: 'SKILL.md', sizeBytes: 1 }] },
    });
    db.jobs.set('manual-bad-files', {
      ...staged,
      id: 'manual-bad-files',
      manualImport: { form: 'text', taskRoles: ['documentation'], files: [] },
    });
    db.jobs.set('manual-extra-file-key', {
      ...staged,
      id: 'manual-extra-file-key',
      manualImport: {
        form: 'folder',
        taskRoles: ['documentation'],
        files: [{ path: 'SKILL.md', sizeBytes: 1, extra: 1 }],
      },
    });
    db.jobs.set('manual-four-file-keys', {
      ...staged,
      id: 'manual-four-file-keys',
      manualImport: {
        form: 'folder',
        taskRoles: ['documentation'],
        files: [{ path: 'SKILL.md', sizeBytes: 1, versionId: 'v1', extra: 1 }],
      },
    });

    // A non-manual source kind (own job so the field, not the creator, is the variable).
    db.jobs.set('source-job', { ...staged, id: 'source-job', sourceKind: 'github' });

    const named: Array<[string, string]> = [
      ['non-manual', 'source-job'],
      ['null snapshot', 'manual-null'],
      ['bad form', 'manual-bad-form'],
      ['bad files', 'manual-bad-files'],
      ['unexpected file key', 'manual-extra-file-key'],
      ['four file keys', 'manual-four-file-keys'],
    ];
    for (const [label, id] of named) {
      cases.push([label, () => service.finalizeManualImport(PRINCIPAL, id, { workspaceId: WORKSPACE })]);
    }

    for (const [label, run] of cases) {
      const refused = await rejection(run);
      expect(refused, label).toEqual(missing);
    }
    expect(db.calls.jobUpdateMany).toBe(0);
    expect(db.calls.installationCreate).toBe(0);
    expect(db.versions.size).toBe(0);
  });

  it('refuses a bad finalize workspaceId locally and re-checks manage authority before touching storage', async () => {
    const badBodyRig = rig();
    const invalidBody = await rejection(() =>
      badBodyRig.service.finalizeManualImport(PRINCIPAL, randomUUID(), { workspaceId: 'bad' }),
    );
    expect(invalidBody).toEqual({
      status: 400,
      message: 'error.skill.import.invalidRequest',
      reason: 'workspaceId-invalid',
    });
    expect(badBodyRig.db.calls.jobFindFirst).toBe(0);
    expect(badBodyRig.bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
    expect(badBodyRig.skillStorage.calls).toEqual([]);

    const policy = policyByAction({ manage: { allowed: false, reason: 'not-admin' } });
    const { db, bucket, service, skillStorage } = rig(policy);
    const job = seedJob(db);
    const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
    expect(refused).toEqual({ status: 403, message: 'error.skill.import.manageRequired' });
    expect(bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
    expect(skillStorage.calls).toEqual([]);
    expect(db.installations.size).toBe(0);
    expect(db.versions.size).toBe(0);
    expect(db.jobs.get(job.id)?.status).toBe('pending-upload');
  });

  it('refuses an expired handle with 410 and reads no staging object', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db, { expiresAt: new Date(Date.now() - 1_000) });
    const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
    expect(refused).toEqual({ status: 410, message: 'error.skill.import.expired' });
    expect(bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
    expect(skillStorage.calls).toEqual([]);
    expect(db.installations.size).toBe(0);
    expect(db.versions.size).toBe(0);
    expect(db.jobs.get(job.id)?.status).toBe('pending-upload');
  });

  it('refuses confirmed, failed and cancelled handles with 409 and leaves them untouched', async () => {
    for (const status of ['confirmed', 'failed', 'cancelled']) {
      const { db, bucket, service, skillStorage } = rig();
      const job = seedJob(db, { status });
      const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
      expect(refused, status).toEqual({ status: 409, message: 'error.skill.import.notPending' });
      expect(bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
      expect(skillStorage.calls).toEqual([]);
      expect(db.jobs.get(job.id)?.status).toBe(status);
    }
  });

  it('refuses a missing or short upload with 400 and keeps the job pending-upload', async () => {
    const missingRig = rig();
    const missingJob = seedJob(missingRig.db);
    await stagePackageBytes(missingRig.bucket, missingJob.id, ['SKILL.md']);
    const missing = await rejection(() => missingRig.service.finalizeManualImport(PRINCIPAL, missingJob.id, { workspaceId: WORKSPACE }));
    expect(missing).toEqual({ status: 400, message: 'error.skill.import.uploadMissing' });
    expect(missingRig.skillStorage.calls).toEqual([]);
    expect(missingRig.db.jobs.get(missingJob.id)?.status).toBe('pending-upload');
    expect(missingRig.db.versions.size).toBe(0);
    expect(missingRig.db.installations.size).toBe(0);

    const shortRig = rig();
    const shortJob = seedJob(shortRig.db);
    const shortPrefix = skillStagingPrefix(WORKSPACE, shortJob.id);
    await shortRig.bucket.putObjectBytesVersioned(skillObjectKey(shortPrefix, 'SKILL.md'), SKILL_MD, 'text/markdown');
    await shortRig.bucket.putObjectBytesVersioned(
      skillObjectKey(shortPrefix, 'references/checklist.md'),
      REFERENCE_MD.slice(0, 3),
      'text/markdown',
    );
    shortRig.bucket.resetCounts();
    const short = await rejection(() => shortRig.service.finalizeManualImport(PRINCIPAL, shortJob.id, { workspaceId: WORKSPACE }));
    expect(short).toEqual({ status: 400, message: 'error.skill.import.sizeMismatch' });
    expect(shortRig.skillStorage.calls).toEqual([]);
    expect(shortRig.db.jobs.get(shortJob.id)?.status).toBe('pending-upload');
    expect(shortRig.db.versions.size).toBe(0);
  });

  it.each([null, 'null'])('refuses an unpinned version (%j) for file, folder and ZIP reads', async (versionId) => {
    const cases = uploadFormCases();
    for (const item of cases) {
      const { db, bucket, service, skillStorage } = rig();
      const head = bucket.headObject.bind(bucket);
      bucket.headObject = async (key) => {
        const result = await head(key);
        return result && { ...result, versionId };
      };
      const job = seedJob(db, { manualImport: item.snapshot });
      await item.stage(bucket, job.id);
      bucket.resetCounts();

      const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
      expect(refused, item.label).toEqual({ status: 400, message: 'error.skill.import.uploadMissing' });
      expect(bucket.counts.gets, item.label).toBe(0);
      expect(skillStorage.calls, item.label).toEqual([]);
      expect(db.jobs.get(job.id)?.status, item.label).toBe('pending-upload');
      expect(db.versions.size, item.label).toBe(0);
      expect(db.installations.size, item.label).toBe(0);
    }
  });

  it('refuses an upload whose downloaded bytes differ from the declared size for file, folder and ZIP reads', async () => {
    const cases = uploadFormCases();
    for (const item of cases) {
      const { db, bucket, service, skillStorage } = rig();
      const job = seedJob(db, { manualImport: item.snapshot });
      await item.stage(bucket, job.id);
      const key = skillObjectKey(skillStagingPrefix(WORKSPACE, job.id), item.stagedPath);
      const head = bucket.headObject.bind(bucket);
      const get = bucket.getObjectBytes.bind(bucket);
      // HEAD saw the declared length; the pinned GET returns different bytes.
      bucket.headObject = async (objectKey) => head(objectKey);
      bucket.getObjectBytes = async (objectKey, versionId) => {
        const bytes = await get(objectKey, versionId);
        return objectKey === key ? bytes.slice(0, 1) : bytes;
      };

      const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
      expect(refused, item.label).toEqual({ status: 400, message: 'error.skill.import.sizeMismatch' });
      expect(skillStorage.calls, item.label).toEqual([]);
      expect(db.jobs.get(job.id)?.status, item.label).toBe('pending-upload');
      expect(db.versions.size, item.label).toBe(0);
      expect(db.installations.size, item.label).toBe(0);
    }
  });

  it('stages a folder package, strips the enclosing folder, and keeps the installation disabled', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db, {
      manualImport: {
        form: 'folder',
        taskRoles: ['documentation', 'handoff-backend'],
        files: [
          { path: 'release-notes/SKILL.md', sizeBytes: SKILL_MD.length },
          { path: 'release-notes/references/checklist.md', sizeBytes: REFERENCE_MD.length },
        ],
      },
    });
    const prefix = skillStagingPrefix(WORKSPACE, job.id);
    await bucket.putObjectBytesVersioned(skillObjectKey(prefix, 'release-notes/SKILL.md'), SKILL_MD, 'text/markdown');
    await bucket.putObjectBytesVersioned(
      skillObjectKey(prefix, 'release-notes/references/checklist.md'),
      REFERENCE_MD,
      'text/markdown',
    );
    bucket.resetCounts();

    const started = Date.now();
    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });

    expect(Object.keys(handle).sort()).toEqual([
      'digest',
      'expiresAt',
      'fileCount',
      'importId',
      'installationId',
      'name',
      'status',
      'taskRoles',
      'versionId',
    ]);
    expect(handle).toMatchObject({
      importId: job.id,
      status: 'staged',
      name: 'release-notes',
      fileCount: 2,
      taskRoles: ['documentation', 'handoff-backend'],
      expiresAt: job.expiresAt!.toISOString(),
    });

    const manifest = sortedDescriptors(
      skillStorage.calls[0]!.manifest,
    );
    expect(manifest.map((file) => file.path)).toEqual(['SKILL.md', 'references/checklist.md']);
    expect(manifest.map((file) => file.size)).toEqual([SKILL_MD.length, REFERENCE_MD.length]);
    expect(manifest.every((file) => file.executable === false)).toBe(true);
    expect(handle.digest).toBe(skillTreeDigest(manifest));
    expect([...skillStorage.calls[0]!.bytesByPath.keys()].sort()).toEqual(['SKILL.md', 'references/checklist.md']);
    expect(skillStorage.calls[0]!.bytesByPath.get('SKILL.md')).toEqual(SKILL_MD);
    expect(skillStorage.calls[0]!.bytesByPath.get('references/checklist.md')).toEqual(REFERENCE_MD);
    expect(skillStorage.calls[0]!.provenance).toMatchObject({
      source: 'manual',
      locator: null,
      revision: null,
      root: null,
    });
    expect(Date.parse((skillStorage.calls[0]!.provenance as { fetchedAt: string }).fetchedAt)).toBeGreaterThanOrEqual(started);

    const installation = db.installations.get(handle.installationId)!;
    expect(installation).toMatchObject({
      targetKind: 'workspace',
      workspaceId: WORKSPACE,
      projectId: null,
      ownerId: null,
      name: 'release-notes',
      enabled: false,
      activeVersionId: null,
      activatedAt: null,
      createdBy: PRINCIPAL.userId,
    });
    expect(installation.taskRoles).toEqual(['documentation', 'handoff-backend']);
    expect(db.activationEvents.size).toBe(0);

    const storedJob = db.jobs.get(job.id)!;
    expect(storedJob).toMatchObject({
      status: 'staged',
      installationId: handle.installationId,
      stagedVersionId: handle.versionId,
    });
    expect(JSON.stringify(handle)).not.toMatch(/objectPointers|manualImport|staging|workspaces\//);
  });

  it('reads a pasted SKILL.md at its recorded bucket version, not a newer object at the same key', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const prefixOf = (id: string) => skillStagingPrefix(WORKSPACE, id);
    const job = seedJob(db, {
      manualImport: { form: 'text', taskRoles: ['documentation'], files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length }] },
    });
    // Record the version id the server would have written at reserve time, then
    // overwrite the key with different bytes and record that newer version too.
    const recorded = await bucket.putObjectBytesVersioned(
      skillObjectKey(prefixOf(job.id), 'SKILL.md'),
      SKILL_MD,
      'text/markdown',
    );
    db.jobs.get(job.id)!.manualImport = {
      form: 'text',
      taskRoles: ['documentation'],
      files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length, versionId: recorded }],
    };
    await bucket.putObjectBytesVersioned(
      skillObjectKey(prefixOf(job.id), 'SKILL.md'),
      utf8('---\nname: other-skill\ndescription: Different bytes.\n---\nChanged.\n'),
      'text/markdown',
    );
    bucket.resetCounts();

    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    const manifest = skillStorage.calls[0]!.manifest;
    expect(manifest).toHaveLength(1);
    expect(manifest[0]).toMatchObject({ path: 'SKILL.md', kind: 'skill-md', size: SKILL_MD.length, executable: false });
    expect(handle.name).toBe('release-notes');
    expect(handle.digest).toBe(skillTreeDigest(manifest));
    expect(bucket.counts.heads).toBe(0);
    expect(bucket.counts.gets).toBe(1);
    expect(handle.status).toBe('staged');
  });

  it.each([null, 'null'])('refuses an unpinned text snapshot (%j) before reading storage', async (versionId) => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db, {
      manualImport: {
        form: 'text',
        taskRoles: ['documentation'],
        files: [{ path: 'SKILL.md', sizeBytes: SKILL_MD.length, versionId }],
      },
    });
    await bucket.putObjectBytesVersioned(
      skillObjectKey(skillStagingPrefix(WORKSPACE, job.id), 'SKILL.md'),
      SKILL_MD,
      'text/markdown',
    );
    bucket.resetCounts();

    const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
    expect(refused).toEqual({ status: 400, message: 'error.skill.import.uploadMissing' });
    expect(bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
    expect(skillStorage.calls).toEqual([]);
    expect(db.jobs.get(job.id)?.status).toBe('pending-upload');
    expect(db.versions.size).toBe(0);
  });

  it('replays a staged handle without reading staging or writing anything', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);
    const first = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    const callsAfterFirst = skillStorage.calls.length;
    bucket.resetCounts();
    bucket.purges.length = 0;

    const replay = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    expect(replay).toEqual(first);
    expect(bucket.counts).toEqual({ heads: 0, gets: 0, puts: 0 });
    expect(bucket.purges).toEqual([]);
    expect(skillStorage.calls).toHaveLength(callsAfterFirst);
    expect(db.calls.jobUpdateMany).toBe(1);
    expect(db.versions.size).toBe(1);
  });

  it('refuses a ZIP that does not decode, a tree conflict and an unparseable SKILL.md through invalidPackage', async () => {
    const zipRig = rig();
    const zipJob = seedJob(zipRig.db, {
      manualImport: { form: 'zip', taskRoles: ['documentation'], files: [{ path: 'skill.zip', sizeBytes: utf8('not a zip!!').length }] },
    });
    await zipRig.bucket.putObjectBytesVersioned(
      skillObjectKey(skillStagingPrefix(WORKSPACE, zipJob.id), 'skill.zip'),
      utf8('not a zip!!'),
      'application/octet-stream',
    );
    const zipRefusal = await rejection(() => zipRig.service.finalizeManualImport(PRINCIPAL, zipJob.id, { workspaceId: WORKSPACE }));
    expect(zipRefusal).toEqual({
      status: 400,
      message: 'error.skill.import.invalidPackage',
      reason: 'archive-malformed',
      packageCode: 'invalid-manifest',
    });
    expect(zipRig.skillStorage.calls).toEqual([]);

    const treeRig = rig();
    const treeJob = seedJob(treeRig.db, {
      manualImport: {
        form: 'folder',
        taskRoles: ['documentation'],
        files: [
          { path: 'SKILL.md', sizeBytes: SKILL_MD.length },
          { path: 'a', sizeBytes: 1 },
          { path: 'a/b', sizeBytes: 1 },
        ],
      },
    });
    const treePrefix = skillStagingPrefix(WORKSPACE, treeJob.id);
    await treeRig.bucket.putObjectBytesVersioned(skillObjectKey(treePrefix, 'SKILL.md'), SKILL_MD, 'text/markdown');
    await treeRig.bucket.putObjectBytesVersioned(skillObjectKey(treePrefix, 'a'), utf8('x'), 'application/octet-stream');
    await treeRig.bucket.putObjectBytesVersioned(skillObjectKey(treePrefix, 'a/b'), utf8('y'), 'application/octet-stream');
    const treeRefusal = await rejection(() => treeRig.service.finalizeManualImport(PRINCIPAL, treeJob.id, { workspaceId: WORKSPACE }));
    expect(treeRefusal).toMatchObject({
      status: 400,
      message: 'error.skill.import.invalidPackage',
      packageCode: 'path-conflict',
    });
    expect(treeRefusal.reason).toMatch(/^path-conflict:/);
    expect(treeRig.skillStorage.calls).toEqual([]);

    const manifestRig = rig();
    // Reserve the broken text through the real route path so the handle, recorded
    // version and stored bytes are the server's own, then let finalize refuse it.
    const reservedBroken = await manifestRig.service.reserveManualImport(
      PRINCIPAL,
      baseRequest({ text: 'no frontmatter here\n' }),
    );
    const manifestRefusal = await rejection(() =>
      manifestRig.service.finalizeManualImport(PRINCIPAL, reservedBroken.importId, { workspaceId: WORKSPACE }),
    );
    expect(manifestRefusal).toEqual({
      status: 400,
      message: 'error.skill.import.invalidPackage',
      reason: 'frontmatter-missing',
      packageCode: 'invalid-frontmatter',
    });
    expect(manifestRig.skillStorage.calls).toEqual([]);
    expect(manifestRig.db.jobs.get(reservedBroken.importId)?.status).toBe('pending-upload');
  });

  it('returns the winner handle when the atomic claim loses and rolls its own version back', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);

    // A concurrent finalize staged a different version first: its handle and row exist.
    const winnerInstallationId = randomUUID();
    db.installations.set(winnerInstallationId, {
      id: winnerInstallationId,
      targetKind: 'workspace',
      workspaceId: WORKSPACE,
      projectId: null,
      ownerId: null,
      name: 'release-notes',
      enabled: false,
      activeVersionId: null,
      activatedAt: null,
      taskRoles: ['documentation'],
      createdBy: PRINCIPAL.userId,
    });
    const winnerVersionId = randomUUID();
    db.versions.set(winnerVersionId, {
      id: winnerVersionId,
      installationId: winnerInstallationId,
      digest: 'a'.repeat(64),
      manifest: [],
      provenance: {},
      objectPointers: { entries: [] },
    });
    skillStorage.nextVersionId = 'own-version';
    db.beforeUpdateMany = () => {
      const row = db.jobs.get(job.id)!;
      row.status = 'staged';
      row.installationId = winnerInstallationId;
      row.stagedVersionId = winnerVersionId;
    };

    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    expect(handle).toMatchObject({
      importId: job.id,
      status: 'staged',
      installationId: winnerInstallationId,
      versionId: winnerVersionId,
      digest: 'a'.repeat(64),
      name: 'release-notes',
      fileCount: 0,
      taskRoles: ['documentation'],
    });
    expect(db.versions.has('own-version')).toBe(false);
    expect(db.versions.size).toBe(1);
    expect(bucket.purges).toContain(`${skillVersionPrefix(WORKSPACE, handle.installationId, 'own-version')}/`);
  });

  it.each([true, false])('reconciles a lost acknowledgement for a reused version (committed: %s)', async (committed) => {
    const { db, bucket, service, skillStorage } = rig();
    const first = seedJob(db);
    const second = seedJob(db);
    await stagePackageBytes(bucket, first.id);
    await stagePackageBytes(bucket, second.id);
    const original = await service.finalizeManualImport(PRINCIPAL, first.id, { workspaceId: WORKSPACE });

    const store = skillStorage.storeVersion.bind(skillStorage);
    skillStorage.storeVersion = async (input) => {
      const pending = { ...db.jobs.get(second.id)! };
      await store(input);
      if (!committed) db.jobs.set(second.id, pending);
      throw new Error('lost commit acknowledgement');
    };
    const result = service.finalizeManualImport(PRINCIPAL, second.id, { workspaceId: WORKSPACE });
    if (committed) {
      await expect(result).resolves.toMatchObject({ importId: second.id, versionId: original.versionId });
    } else {
      await expect(result).rejects.toThrow('lost commit acknowledgement');
    }
    expect(db.versions.size).toBe(1);
  });

  it('keeps a shared version when a second handle reuses it and loses its own claim', async () => {
    const { db, bucket, service } = rig();
    const jobB = seedJob(db);
    await stagePackageBytes(bucket, jobB.id);
    const handleB = await service.finalizeManualImport(PRINCIPAL, jobB.id, { workspaceId: WORKSPACE });
    const versionPrefixB = skillVersionPrefix(WORKSPACE, handleB.installationId, handleB.versionId);
    const versionKeysB = bucket.keys().filter((key) => key.startsWith(`${versionPrefixB}/`));
    expect(versionKeysB.length).toBeGreaterThan(0);
    bucket.purges.length = 0;

    // A second handle finalizes the same package and digest; its claim loses
    // because the sweeper cancelled it after its status was read.
    const jobA = seedJob(db);
    await stagePackageBytes(bucket, jobA.id);
    db.beforeUpdateMany = () => {
      const row = db.jobs.get(jobA.id)!;
      row.status = 'cancelled';
      row.errorCode = SKILL_STAGING_CLEANUP_PENDING;
    };
    const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, jobA.id, { workspaceId: WORKSPACE }));
    expect(refused).toEqual({ status: 409, message: 'error.skill.import.notPending' });

    // B's version row, its bytes and its handle are untouched: a shared
    // same-digest row is never deleted by the loser.
    expect(db.versions.has(handleB.versionId)).toBe(true);
    expect(db.versions.size).toBe(1);
    expect(bucket.purges.filter((prefix) => prefix.startsWith(versionPrefixB))).toEqual([]);
    for (const key of versionKeysB) expect(bucket.keys()).toContain(key);
    const skillKeyB = skillObjectKey(versionPrefixB, 'SKILL.md');
    const storedB = await bucket.getObjectBytes(skillKeyB, bucket.versionsOf(skillKeyB)[0]?.versionId ?? null);
    expect(Buffer.from(storedB).equals(Buffer.from(SKILL_MD))).toBe(true);
    const replayB = await service.finalizeManualImport(PRINCIPAL, jobB.id, { workspaceId: WORKSPACE });
    expect(replayB).toEqual(handleB);
  });

  it('reclaims an installation it created when staging fails, so a retry with other bytes starts clean', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);
    const originalStore = skillStorage.storeVersion.bind(skillStorage);
    skillStorage.storeVersion = async () => {
      throw new Error('storage unavailable');
    };

    await expect(service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE })).rejects.toThrow(
      'storage unavailable',
    );
    expect(db.installations.size).toBe(0);
    expect(db.versions.size).toBe(0);
    expect(db.jobs.get(job.id)).toMatchObject({ status: 'pending-upload', installationId: null });
    expect(db.calls.installationDeleteMany).toBe(1);
    expect(db.lockedKeys.some((key) => key.startsWith('skill-installation:'))).toBe(true);

    // Retry with different bytes: only the new name's installation exists.
    skillStorage.storeVersion = originalStore;
    const other = utf8('---\nname: other-skill\ndescription: A different package.\n---\n# Other\n');
    await bucket.putObjectBytesVersioned(
      skillObjectKey(skillStagingPrefix(WORKSPACE, job.id), 'SKILL.md'),
      other,
      'text/markdown',
    );
    db.jobs.get(job.id)!.manualImport = {
      form: 'folder',
      taskRoles: ['documentation'],
      files: [
        { path: 'SKILL.md', sizeBytes: other.length },
        { path: 'references/checklist.md', sizeBytes: REFERENCE_MD.length },
      ],
    };
    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    expect(handle.name).toBe('other-skill');
    expect([...db.installations.values()].map((row) => row.name)).toEqual(['other-skill']);
  });

  it('keeps an installation a concurrent finalize already used when reclaiming', async () => {
    for (const reference of ['version', 'job', 'event'] as const) {
      const { db, bucket, service, skillStorage } = rig();
      const job = seedJob(db);
      await stagePackageBytes(bucket, job.id);
      skillStorage.storeVersion = async (input) => {
        if (reference === 'version') {
          db.versions.set('concurrent-version', {
            id: 'concurrent-version',
            installationId: input.installationId,
            digest: 'b'.repeat(64),
            manifest: [],
            provenance: {},
            objectPointers: { entries: [] },
          });
        } else if (reference === 'job') {
          db.jobs.set('other-handle', {
            ...job,
            id: 'other-handle',
            installationId: input.installationId,
            stagedVersionId: null,
            status: 'pending-upload',
          });
        } else {
          db.activationEvents.set('concurrent-event', {
            versionId: null,
            installationId: input.installationId,
          });
        }
        throw new Error('staging failed after a concurrent finalize committed');
      };

      await expect(service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE })).rejects.toThrow(
        'staging failed after a concurrent finalize committed',
      );
      expect(db.installations.size, reference).toBe(1);
      const installationId = [...db.installations.keys()][0]!;
      expect(db.lockedKeys, reference).toContain(`skill-installation:${installationId}`);
      expect(db.calls.installationDeleteMany, reference).toBe(1);
      if (reference === 'version') expect(db.versions.has('concurrent-version')).toBe(true);
      else if (reference === 'job') expect(db.jobs.has('other-handle')).toBe(true);
      else expect(db.activationEvents.has('concurrent-event')).toBe(true);
    }
  });

  it('retries once when a concurrent reclaim deleted the installation before staging', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);
    const originalStore = skillStorage.storeVersion.bind(skillStorage);
    let calls = 0;
    skillStorage.storeVersion = async (input) => {
      calls += 1;
      if (calls === 1) {
        // A failed finalize of the same fresh installation reclaimed it concurrently.
        db.installations.delete(input.installationId);
        throw new SkillStorageTargetError();
      }
      return originalStore(input);
    };

    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    expect(handle.status).toBe('staged');
    expect(calls).toBe(2);
    expect(db.installations.size).toBe(1);
    expect([...db.installations.keys()][0]).toBe(handle.installationId);
    expect(db.jobs.get(job.id)?.status).toBe('staged');
  });

  it('retries the installation lookup when a uniqueness conflict outlives its creator', async () => {
    const { db, bucket, service } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);
    const originalFindFirst = db.skillInstallation.findFirst;
    const originalCreate = db.skillInstallation.create;
    let findCalls = 0;
    let createCalls = 0;
    db.skillInstallation.findFirst = async (args) => {
      findCalls += 1;
      // Initial lookup misses, and the recovery read after P2002 also misses
      // because the competing finalize already reclaimed its unused winner.
      if (findCalls <= 2) return null;
      return originalFindFirst(args);
    };
    db.skillInstallation.create = async (args) => {
      createCalls += 1;
      if (createCalls === 1) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      return originalCreate(args);
    };

    const handle = await service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE });
    expect(handle).toMatchObject({ status: 'staged', name: 'release-notes' });
    expect(findCalls).toBe(3);
    expect(createCalls).toBe(2);
    expect(db.installations.size).toBe(1);
    expect(db.installations.has(handle.installationId)).toBe(true);
    expect(db.jobs.get(job.id)).toMatchObject({ status: 'staged', installationId: handle.installationId });
  });

  it('refuses a claim when the job row lock outlives the reservation expiry', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
      const { db, bucket, service, skillStorage } = rig();
      const job = seedJob(db);
      await stagePackageBytes(bucket, job.id);
      const expiresAt = new Date(Date.now() + 5_000);
      db.jobs.get(job.id)!.expiresAt = expiresAt;
      db.beforeJobLock = () => {
        // The row lock was held past expiry; the clock is sampled after the
        // lock returns, so the claim must see the expired row and refuse it.
        vi.setSystemTime(new Date(expiresAt.getTime() + 1_000));
      };

      const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
      expect(refused).toEqual({ status: 410, message: 'error.skill.import.expired' });
      expect(db.beforeJobLock).toBeNull();
      expect(skillStorage.calls).toHaveLength(1);
      expect(db.versions.size).toBe(0);
      expect(db.installations.size).toBe(0);
      expect(db.jobs.get(job.id)).toMatchObject({
        status: 'pending-upload',
        installationId: null,
        stagedVersionId: null,
      });
      expect(bucket.purges.some((prefix) => prefix.includes('/versions/'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an expired handle with 410 when expiry passes during finalization and rolls back its candidate', async () => {
    const { db, bucket, service, skillStorage } = rig();
    const job = seedJob(db);
    await stagePackageBytes(bucket, job.id);
    db.beforeUpdateMany = () => {
      db.jobs.get(job.id)!.expiresAt = new Date(Date.now() - 5_000);
    };

    const refused = await rejection(() => service.finalizeManualImport(PRINCIPAL, job.id, { workspaceId: WORKSPACE }));
    expect(refused).toEqual({ status: 410, message: 'error.skill.import.expired' });
    expect(skillStorage.calls).toHaveLength(1);
    expect(db.versions.size).toBe(0);
    expect(db.installations.size).toBe(0);
    expect(db.jobs.get(job.id)).toMatchObject({
      status: 'pending-upload',
      installationId: null,
      stagedVersionId: null,
    });
    const stagingPrefix = skillStagingPrefix(WORKSPACE, job.id);
    expect(bucket.keys().every((key) => key.startsWith(`${stagingPrefix}/`))).toBe(true);
    expect(
      bucket.purges.some((prefix) => prefix.startsWith(`workspaces/${WORKSPACE}/skills/installations/`)),
    ).toBe(true);
  });
});
