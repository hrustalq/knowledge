import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '@nestjs/common';
import { DeleteObjectsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import type { SkillFileDescriptor, SkillProvenance } from '@knowledge/contracts/ai/skills';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { StorageService } from '../src/storage/storage.service.js';
import { SkillStorageService } from '../src/skill-packages/skill-storage.service.js';
import { SkillStagingSweeper } from '../src/skill-packages/skill-staging.sweeper.js';
import {
  skillObjectKey,
  skillStagingPrefix,
  skillVersionPrefix,
  SkillStorageCorruptError,
  SkillStorageMissingError,
  SkillStorageTargetError,
} from '../src/skill-packages/skill-storage.js';

/**
 * PostgreSQL acceptance spec for #1906 (private skill package storage).
 *
 * Runs against a disposable migrated database via an inline `DATABASE_URL`
 * (never the shared stack): no Nest app, no Redis, no MinIO. The object store
 * is an in-memory versioned fake: every put appends a version under the key,
 * `getObjectBytes(key, versionId)` returns exactly that version (a missing key
 * or version throws the S3-shaped error), and `purgePrefix` removes matching
 * keys. Only rows this spec creates are touched. Deleting the tracked import
 * jobs and installations removes every version and activation row this spec
 * wrote.
 */

interface StoredObjectVersion {
  versionId: string | null;
  bytes: Uint8Array;
  contentType: string;
}

function storageError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

class FakeObjectStore {
  /** When false, `putObjectBytesVersioned` records a null version id (unversioned bucket). */
  versioned = true;
  /** Fail the Nth put attempt (1-based) once set, simulating an interrupted write. */
  failPutOnAttempt: number | null = null;
  /** Fail the next `purgePrefix` call once, simulating a storage outage. */
  failNextPurge = false;
  /** Every prefix this fake was asked to purge, in call order. */
  readonly purgeCalls: string[] = [];
  private readonly objects = new Map<string, StoredObjectVersion[]>();
  private nextVersionId = 0;
  private putAttempt = 0;

  async putObjectBytesVersioned(objectKey: string, body: Uint8Array, contentType: string): Promise<string | null> {
    this.putAttempt += 1;
    if (this.failPutOnAttempt !== null && this.putAttempt === this.failPutOnAttempt) {
      throw new Error('simulated interrupted upload');
    }
    let versionId: string | null = null;
    if (this.versioned) {
      this.nextVersionId += 1;
      versionId = `v${this.nextVersionId}`;
    }
    const versions = this.objects.get(objectKey) ?? [];
    versions.push({ versionId, bytes: Uint8Array.from(body), contentType });
    this.objects.set(objectKey, versions);
    return versionId;
  }

  async getObjectBytes(objectKey: string, versionId?: string | null): Promise<Uint8Array> {
    const versions = this.objects.get(objectKey);
    if (versions === undefined || versions.length === 0) throw storageError('NoSuchKey');
    if (versionId === undefined) {
      const latest = versions[versions.length - 1];
      if (latest === undefined) throw storageError('NoSuchKey');
      return Uint8Array.from(latest.bytes);
    }
    const found = versions.find((item) => item.versionId === versionId);
    if (found === undefined) throw storageError('NoSuchVersion');
    return Uint8Array.from(found.bytes);
  }

  async purgePrefix(prefix: string): Promise<void> {
    this.purgeCalls.push(prefix);
    if (this.failNextPurge) {
      this.failNextPurge = false;
      throw new Error('simulated purge failure');
    }
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }

  async purgeObjectVersions(objectKey: string): Promise<void> {
    this.objects.delete(objectKey);
  }

  resetPutFailure(): void {
    this.failPutOnAttempt = null;
    this.putAttempt = 0;
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  objectCount(): number {
    let total = 0;
    for (const versions of this.objects.values()) total += versions.length;
    return total;
  }

  versionsOf(objectKey: string): StoredObjectVersion[] {
    return [...(this.objects.get(objectKey) ?? [])];
  }

  /** Replace the bytes of one recorded version, simulating substituted bytes at rest. */
  tamperVersion(objectKey: string, versionId: string | null, bytes: Uint8Array): void {
    const versions = this.objects.get(objectKey);
    const target = versions?.find((item) => item.versionId === versionId);
    if (target === undefined) throw new Error('no recorded version to tamper with');
    target.bytes = Uint8Array.from(bytes);
  }

  deleteKey(objectKey: string): void {
    this.objects.delete(objectKey);
  }
}

const db = createPrismaService();

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: SkillFileDescriptor[] }>;
}

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

/** Tree digests pinned by #1903's spec (v2 differs from v1 only in scripts/format.py). */
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';
const V2_DIGEST = '8e29112139ba0043b8ffcd9cb5aa894c4088b479a8b56f04fd8c1f4a796c9d2d';

const PROVENANCE: SkillProvenance = {
  source: 'skills-sh',
  locator: 'owner/repo/skills/release-notes',
  revision: 'abc123',
  root: 'release-notes',
  fetchedAt: '2026-12-20T00:00:00.000Z',
};

const installationIds: string[] = [];
const importJobIds: string[] = [];

const silentLogger = {
  context: 'SkillStagingSweeperTest',
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
} as unknown as Logger;

/** expected.json's descriptors for one fixture version, sorted in UTF-8 byte order of path. */
function sortedFiles(version: 'v1' | 'v2'): SkillFileDescriptor[] {
  return [...expected.versions[version].files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')),
  );
}

/** The fixture in expected.json's (unsorted) descriptor order plus the real bytes from disk. */
function fixture(version: 'v1' | 'v2'): { manifest: SkillFileDescriptor[]; bytesByPath: Map<string, Uint8Array> } {
  const root = join(FIXTURE_ROOT, version, 'release-notes');
  const manifest = expected.versions[version].files.map((file) => ({ ...file }));
  const bytesByPath = new Map<string, Uint8Array>();
  for (const file of manifest) bytesByPath.set(file.path, readFileSync(join(root, file.path)));
  return { manifest, bytesByPath };
}

function serviceFor(store: FakeObjectStore): SkillStorageService {
  return new SkillStorageService(store as unknown as StorageService, db);
}

interface FakeS3Version {
  key: string;
  versionId: string;
}

/**
 * Minimal S3 for exercising the real `StorageService.purgePrefix`:
 * `ListObjectVersions` returns the matching versions and `DeleteObjects`
 * removes them, except for a configured key reported in the response's
 * `Errors` array (S3 quiet-mode partial failure with HTTP 200). Missing keys
 * and unknown commands are refused.
 */
class FakeS3Purge {
  readonly versions: FakeS3Version[];
  failNextDeleteFor: string | null = null;
  deleteCalls = 0;

  constructor(versions: readonly FakeS3Version[]) {
    this.versions = versions.map((version) => ({ ...version }));
  }

  async send(command: unknown): Promise<unknown> {
    if (command instanceof ListObjectVersionsCommand) {
      const prefix = command.input.Prefix ?? '';
      return {
        Versions: this.versions
          .filter((version) => version.key.startsWith(prefix))
          .map((version) => ({ Key: version.key, VersionId: version.versionId })),
        IsTruncated: false,
      };
    }
    if (command instanceof DeleteObjectsCommand) {
      this.deleteCalls += 1;
      const objects = command.input.Delete?.Objects ?? [];
      const errors: Array<{ Key: string; Code: string; Message: string }> = [];
      for (const object of objects) {
        if (object.Key === undefined || object.VersionId === undefined) continue;
        if (this.failNextDeleteFor === object.Key) {
          this.failNextDeleteFor = null;
          errors.push({ Key: object.Key, Code: 'InternalError', Message: 'simulated partial delete failure' });
          continue;
        }
        const index = this.versions.findIndex(
          (version) => version.key === object.Key && version.versionId === object.VersionId,
        );
        if (index >= 0) this.versions.splice(index, 1);
      }
      return { Errors: errors };
    }
    throw new Error(`unexpected S3 command: ${String(command)}`);
  }
}

/** Real `StorageService` with its S3 client swapped for an in-memory stub (no MinIO, no network). */
function storageWithFakeS3(s3: FakeS3Purge): StorageService {
  const env: Record<string, unknown> = {
    S3_BUCKET: 'skill-storage-test',
    REVISION_MAX_BYTES: 52_428_800,
    S3_ENDPOINT: 'http://minio:9000',
    S3_PUBLIC_ENDPOINT: '',
    S3_REGION: 'us-east-1',
    S3_FORCE_PATH_STYLE: true,
    S3_ACCESS_KEY: 'test-access',
    S3_SECRET_KEY: 'test-secret',
  };
  const storage = new StorageService({ get: (key: string) => env[key] } as never);
  (storage as unknown as { s3: FakeS3Purge }).s3 = s3;
  return storage;
}

/**
 * `prisma` proxy that injects a transaction fault on the next call(s):
 * `after-commit` lets the transaction commit and then throws (lost
 * acknowledgement); `before` throws without opening it (rolled back); `always`
 * throws every time (the database cannot answer reconciliation).
 */
function prismaWithTransactionFault(mode: 'after-commit' | 'before' | 'always'): PrismaService {
  let faults = 1;
  const message = {
    'after-commit': 'simulated lost commit acknowledgement',
    before: 'simulated transaction failure',
    always: 'simulated database unavailable',
  }[mode];
  return new Proxy(db, {
    get(target, prop) {
      if (prop === '$transaction') {
        return async (run: (tx: never) => Promise<unknown>) => {
          if (mode === 'always' || (mode === 'before' && faults > 0)) {
            if (faults > 0) faults -= 1;
            throw new Error(message);
          }
          const result = await target.$transaction(run);
          if (mode === 'after-commit' && faults > 0) {
            faults -= 1;
            throw new Error(message);
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as unknown as PrismaService;
}

/** `prisma` proxy that lets the first `skillImportJob.updateMany` commit, then throws (lost acknowledgement). */
function prismaWithLostClaimAck(): PrismaService {
  let loseNextAck = true;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'skillImportJob') {
        const model = Reflect.get(target, prop, target) as { updateMany: (args: unknown) => Promise<unknown> };
        return new Proxy(model, {
          get(modelTarget, modelProp) {
            if (modelProp === 'updateMany') {
              return async (args: unknown) => {
                const result = await modelTarget.updateMany.call(modelTarget, args);
                if (loseNextAck) {
                  loseNextAck = false;
                  throw new Error('simulated lost claim acknowledgement');
                }
                return result;
              };
            }
            const value = Reflect.get(modelTarget, modelProp, modelTarget) as unknown;
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(modelTarget)
              : value;
          },
        });
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as unknown as PrismaService;
}

/** `prisma` proxy that runs `before` once, just before the first `skillImportJob.updateMany`. */
function prismaWithRenewalBeforeClaim(before: () => Promise<void>): PrismaService {
  let armed = true;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'skillImportJob') {
        const model = Reflect.get(target, prop, target) as { updateMany: (args: unknown) => Promise<unknown> };
        return new Proxy(model, {
          get(modelTarget, modelProp) {
            if (modelProp === 'updateMany') {
              return async (args: unknown) => {
                if (armed) {
                  armed = false;
                  await before();
                }
                return modelTarget.updateMany.call(modelTarget, args);
              };
            }
            const value = Reflect.get(modelTarget, modelProp, modelTarget) as unknown;
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(modelTarget)
              : value;
          },
        });
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as unknown as PrismaService;
}

async function createInstallation(targetKind: 'workspace' | 'built-in', workspaceId?: string): Promise<string> {
  const id = randomUUID();
  let scopedWorkspaceId: string | null = null;
  if (targetKind !== 'built-in') scopedWorkspaceId = workspaceId ?? randomUUID();
  await db.skillInstallation.create({
    data: {
      id,
      targetKind,
      workspaceId: scopedWorkspaceId,
      name: `skill-${randomUUID()}`,
      taskRoles: ['documentation'],
    },
  });
  installationIds.push(id);
  return id;
}

interface JobInput {
  targetKind: 'workspace' | 'built-in';
  workspaceId?: string | null;
  installationId?: string | null;
  status?: string;
  expiresAt?: Date | null;
}

async function createJob(input: JobInput): Promise<string> {
  const id = randomUUID();
  await db.skillImportJob.create({
    data: {
      id,
      targetKind: input.targetKind,
      workspaceId: input.workspaceId ?? null,
      installationId: input.installationId ?? null,
      stagedVersionId: null,
      sourceKind: 'manual',
      status: input.status ?? 'pending-upload',
      expiresAt: input.expiresAt ?? null,
    },
  });
  importJobIds.push(id);
  return id;
}

/** Insert one immutable version row directly, for malformed/tampered-row cases the service never writes. */
async function createVersionRow(
  installationId: string,
  overrides: {
    id?: string;
    digest?: string;
    manifest?: unknown;
    provenance?: unknown;
    objectPointers?: unknown;
  } = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db.skillPackageVersion.create({
    data: {
      id,
      installationId,
      digest: overrides.digest ?? V1_DIGEST,
      manifest: (overrides.manifest ?? sortedFiles('v1')) as never,
      provenance: (overrides.provenance ?? PROVENANCE) as never,
      objectPointers: (overrides.objectPointers ?? { entries: [] }) as never,
    },
  });
  return id;
}

async function rejectsWith(run: () => Promise<unknown>, errorType: new () => Error): Promise<Error> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(errorType);
  return caught as Error;
}

function sameBytes(actual: Uint8Array, expectedBytes: Uint8Array | undefined): boolean {
  if (expectedBytes === undefined) return false;
  return Buffer.from(actual).equals(Buffer.from(expectedBytes));
}

interface StoredPointer {
  path: string;
  key: string;
  versionId: string | null;
}

/** Read the server-private `object_pointers` column directly (the service never returns it). */
async function storedPointers(versionId: string): Promise<StoredPointer[]> {
  const row = await db.skillPackageVersion.findUniqueOrThrow({
    where: { id: versionId },
    select: { objectPointers: true },
  });
  const column = row.objectPointers as { entries?: StoredPointer[] };
  expect(Object.keys(column)).toEqual(['entries']);
  if (!Array.isArray(column.entries)) throw new Error('object_pointers is not the entries envelope');
  return column.entries;
}

function pointerFor(pointers: readonly StoredPointer[], path: string): StoredPointer | undefined {
  return pointers.find((pointer) => pointer.path === path);
}

afterEach(async () => {
  await db.skillImportJob.deleteMany({ where: { id: { in: importJobIds } } });
  await db.skillInstallation.deleteMany({ where: { id: { in: installationIds } } });
  importJobIds.length = 0;
  installationIds.length = 0;
});

afterAll(async () => {
  await db.$disconnect();
});

describe('SkillStorageService.storeVersion and readFile', () => {
  it('round-trips every file of the release-notes v1 fixture and records sorted descriptors and pointers', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const { manifest, bytesByPath } = fixture('v1');

    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest,
      provenance: PROVENANCE,
      bytesByPath,
    });

    expect(row.installationId).toBe(installationId);
    expect(row.digest).toBe(V1_DIGEST);
    expect(row.manifest).toEqual(sortedFiles('v1'));
    expect(row.provenance).toEqual(PROVENANCE);
    // The returned metadata projection never carries the private pointer map.
    expect(Object.hasOwn(row, 'objectPointers')).toBe(false);
    expect(Object.keys(row).sort()).toEqual(['createdAt', 'digest', 'id', 'installationId', 'manifest', 'provenance']);
    const prefix = skillVersionPrefix(workspaceId, installationId, row.id);
    const pointers = await storedPointers(row.id);
    expect(pointers.map((pointer) => pointer.path).sort()).toEqual(sortedFiles('v1').map((file) => file.path).sort());
    for (const file of sortedFiles('v1')) {
      const pointer = pointerFor(pointers, file.path);
      expect(pointer).toBeDefined();
      expect(pointer?.key).toBe(skillObjectKey(prefix, file.path));
      expect(pointer?.key.startsWith(`${prefix}/`)).toBe(true);
      expect(pointer?.versionId).toEqual(expect.any(String));
    }

    for (const file of sortedFiles('v1')) {
      const bytes = await service.readFile(installationId, row.id, file.path);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBe(file.size);
      expect(sameBytes(bytes, bytesByPath.get(file.path))).toBe(true);
    }
    const skillMd = await service.readFile(installationId, row.id, 'SKILL.md');
    expect(new TextDecoder().decode(skillMd)).toBe(Buffer.from(bytesByPath.get('SKILL.md') ?? []).toString('utf8'));
    const badge = await service.readFile(installationId, row.id, 'assets/badge.png');
    expect(badge.length).toBe(78);
    expect(badge[0]).toBe(0x89);

    expect(store.keys()).toHaveLength(7);
    expect(store.objectCount()).toBe(7);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
  });

  it('round-trips a root __proto__ support file beside SKILL.md and stores its pointer as data', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const skillBytes = fixture('v1').bytesByPath.get('SKILL.md');
    expect(skillBytes).toBeDefined();
    if (skillBytes === undefined) return;
    const supportBytes = new TextEncoder().encode('root support file\n');
    const descriptor = (
      path: string,
      kind: SkillFileDescriptor['kind'],
      bytes: Uint8Array,
      mediaType: string,
    ): SkillFileDescriptor => ({
      path,
      kind,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mediaType,
      executable: false,
    });
    const manifest = [
      descriptor('SKILL.md', 'skill-md', skillBytes, 'text/markdown'),
      descriptor('__proto__', 'other', supportBytes, 'application/octet-stream'),
    ];
    const bytesByPath = new Map<string, Uint8Array>([
      ['SKILL.md', skillBytes],
      ['__proto__', supportBytes],
    ]);

    const row = await service.storeVersion({ workspaceId, installationId, manifest, provenance: PROVENANCE, bytesByPath });
    expect(Object.hasOwn(row, 'objectPointers')).toBe(false);
    expect(row.manifest).toEqual(manifest);

    // The private column carries each pointer as an entry whose `path` is a
    // value, so `__proto__` survives Prisma's JSON serialization (an object
    // keyed by path would lose it and could even replace the prototype).
    const pointers = await storedPointers(row.id);
    expect(pointers.map((pointer) => pointer.path).sort()).toEqual(['SKILL.md', '__proto__']);
    const protoPointer = pointerFor(pointers, '__proto__');
    expect(protoPointer?.path).toBe('__proto__');
    const prefix = skillVersionPrefix(workspaceId, installationId, row.id);
    expect(protoPointer?.key).toBe(skillObjectKey(prefix, '__proto__'));
    expect(protoPointer?.key.startsWith(`${prefix}/`)).toBe(true);
    expect(protoPointer?.versionId).toEqual(expect.any(String));

    expect(sameBytes(await service.readFile(installationId, row.id, '__proto__'), supportBytes)).toBe(true);
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), skillBytes)).toBe(true);
    expect(store.keys()).toHaveLength(2);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
  });

  it('stores v2 beside v1 and keeps the changed script isolated to its version', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const v2 = fixture('v2');

    const first = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const second = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v2.manifest,
      provenance: PROVENANCE,
      bytesByPath: v2.bytesByPath,
    });

    expect(first.id).not.toBe(second.id);
    expect(first.digest).toBe(V1_DIGEST);
    expect(second.digest).toBe(V2_DIGEST);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(2);

    const scriptV1 = await service.readFile(installationId, first.id, 'scripts/format.py');
    const scriptV2 = await service.readFile(installationId, second.id, 'scripts/format.py');
    expect(sameBytes(scriptV1, v1.bytesByPath.get('scripts/format.py'))).toBe(true);
    expect(sameBytes(scriptV2, v2.bytesByPath.get('scripts/format.py'))).toBe(true);
    expect(sameBytes(scriptV1, scriptV2)).toBe(false);

    for (const path of ['SKILL.md', 'LICENSE', 'agents/openai.yaml', 'assets/badge.png', 'references/release-checklist.md', 'templates/release-note.md']) {
      const left = await service.readFile(installationId, first.id, path);
      const right = await service.readFile(installationId, second.id, path);
      expect(sameBytes(left, right)).toBe(true);
    }
    expect(store.keys()).toHaveLength(14);
  });

  it('reads a pointer whose bucket recorded no version id (null) from the current object', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    store.versioned = false;
    const service = serviceFor(store);
    const v1 = fixture('v1');

    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    expect(Object.hasOwn(row, 'objectPointers')).toBe(false);
    const pointers = await storedPointers(row.id);
    expect(pointerFor(pointers, 'SKILL.md')?.versionId).toBeNull();
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
  });

  it('stores nothing when a put fails mid-way and lets the retry succeed', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const input = {
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    };

    store.failPutOnAttempt = 3;
    const failure = await rejectsWith(() => service.storeVersion(input), Error);
    expect(failure.message).toBe('simulated interrupted upload');
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);
    expect(store.keys()).toEqual([]);
    expect(store.objectCount()).toBe(0);
    expect(store.keys().filter((key) => key.includes('/versions/'))).toEqual([]);

    store.resetPutFailure();
    const row = await service.storeVersion(input);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(1);
    const prefix = skillVersionPrefix(workspaceId, installationId, row.id);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
  });

  it('serialises overlapping retries to one row and purges the losing candidate prefix', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const input = {
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    };

    const cloneInput = {
      ...input,
      manifest: [...v1.manifest].reverse().map((file) => ({ ...file })),
      bytesByPath: new Map(v1.bytesByPath),
    };
    const [first, second] = await Promise.all([service.storeVersion(input), service.storeVersion(cloneInput)]);
    expect(first.id).toBe(second.id);
    expect(first.digest).toBe(V1_DIGEST);
    expect(Object.hasOwn(first, 'objectPointers')).toBe(false);
    expect(Object.hasOwn(second, 'objectPointers')).toBe(false);
    expect(await db.skillPackageVersion.count({ where: { installationId, digest: V1_DIGEST } })).toBe(1);
    const prefix = skillVersionPrefix(workspaceId, installationId, first.id);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
    expect(store.objectCount()).toBe(7);

    const third = await service.storeVersion(input);
    expect(third.id).toBe(first.id);
    expect(store.keys()).toHaveLength(7);
    expect(store.objectCount()).toBe(7);
    expect(sameBytes(await service.readFile(installationId, first.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
  });

  it('rolls back a created version row and purges its candidate prefix when attach throws', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const { manifest, bytesByPath } = fixture('v1');
    const attachedIds: string[] = [];

    const failure = await rejectsWith(
      () =>
        service.storeVersion({
          workspaceId,
          installationId,
          manifest,
          provenance: PROVENANCE,
          bytesByPath,
          attach: async (_tx, version) => {
            attachedIds.push(version.id);
            throw new Error('simulated lost claim');
          },
        }),
      Error,
    );

    expect(failure.message).toBe('simulated lost claim');
    expect(attachedIds).toHaveLength(1);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);
    expect(store.keys()).toEqual([]);
    expect(store.objectCount()).toBe(0);
    expect(store.purgeCalls).toHaveLength(1);
    expect(store.purgeCalls[0]).toMatch(
      new RegExp(`^workspaces/${workspaceId}/skills/installations/${installationId}/versions/[0-9a-f-]+/$`),
    );
  });

  it('keeps an existing shared version and its objects when attach throws during a later storeVersion', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const { manifest, bytesByPath } = fixture('v1');
    const input = { workspaceId, installationId, manifest, provenance: PROVENANCE, bytesByPath };

    const first = await service.storeVersion(input);
    const sharedPrefix = skillVersionPrefix(workspaceId, installationId, first.id);
    const keysBefore = store.keys();
    expect(keysBefore).toHaveLength(7);
    expect(keysBefore.every((key) => key.startsWith(`${sharedPrefix}/`))).toBe(true);
    store.purgeCalls.length = 0;

    const attachedIds: string[] = [];
    const failure = await rejectsWith(
      () =>
        service.storeVersion({
          ...input,
          manifest: [...manifest].reverse().map((file) => ({ ...file })),
          bytesByPath: new Map(bytesByPath),
          attach: async (_tx, version) => {
            attachedIds.push(version.id);
            throw new Error('simulated lost claim');
          },
        }),
      Error,
    );

    expect(failure.message).toBe('simulated lost claim');
    // The shared row was found and offered to attach; the failure rolled back
    // nothing this call owned except its own fresh candidate prefix.
    expect(attachedIds).toEqual([first.id]);
    expect(await db.skillPackageVersion.count({ where: { installationId, digest: V1_DIGEST } })).toBe(1);
    expect(await db.skillPackageVersion.findUnique({ where: { id: first.id } })).not.toBeNull();
    expect(store.keys()).toEqual(keysBefore);
    expect(store.objectCount()).toBe(7);
    expect(store.purgeCalls).toHaveLength(1);
    expect(store.purgeCalls[0]).toMatch(
      new RegExp(`^workspaces/${workspaceId}/skills/installations/${installationId}/versions/[0-9a-f-]+/$`),
    );
    expect(store.purgeCalls[0]!.startsWith(`${sharedPrefix}/`)).toBe(false);
    expect(sameBytes(await service.readFile(installationId, first.id, 'SKILL.md'), bytesByPath.get('SKILL.md'))).toBe(
      true,
    );
  });

  it('refuses an existing same-digest row whose manifest differs and purges the candidate', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const altered = sortedFiles('v1').map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, mediaType: 'text/plain' };
    });
    // The tree digest does not hash mediaType, so the altered manifest keeps V1_DIGEST.
    await createVersionRow(installationId, { digest: V1_DIGEST, manifest: altered, objectPointers: { entries: [] } });
    const sentinelKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, randomUUID()), 'SKILL.md');
    await store.putObjectBytesVersioned(sentinelKey, Uint8Array.from([7]), 'text/markdown');

    await rejectsWith(
      () =>
        service.storeVersion({
          workspaceId,
          installationId,
          manifest: v1.manifest,
          provenance: PROVENANCE,
          bytesByPath: v1.bytesByPath,
        }),
      SkillStorageCorruptError,
    );
    expect(store.keys()).toEqual([sentinelKey]);
    expect(await db.skillPackageVersion.count({ where: { installationId, digest: V1_DIGEST } })).toBe(1);
  });

  it('refuses substituted bytes and size mismatches on read as corrupt', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const pointers = await storedPointers(row.id);

    const original = v1.bytesByPath.get('SKILL.md');
    expect(original).toBeDefined();
    if (original === undefined) return;
    const substituted = Uint8Array.from(original);
    substituted[0] = (substituted[0] ?? 0) ^ 0xff;
    const skillPointer = pointerFor(pointers, 'SKILL.md');
    expect(skillPointer).toBeDefined();
    if (skillPointer === undefined) return;
    store.tamperVersion(skillPointer.key, skillPointer.versionId, substituted);
    await rejectsWith(() => service.readFile(installationId, row.id, 'SKILL.md'), SkillStorageCorruptError);

    const licensePointer = pointerFor(pointers, 'LICENSE');
    const licenseOriginal = v1.bytesByPath.get('LICENSE');
    expect(licensePointer).toBeDefined();
    expect(licenseOriginal).toBeDefined();
    if (licensePointer === undefined || licenseOriginal === undefined) return;
    store.tamperVersion(licensePointer.key, licensePointer.versionId, licenseOriginal.slice(0, 3));
    await rejectsWith(() => service.readFile(installationId, row.id, 'LICENSE'), SkillStorageCorruptError);

    // A descriptor whose sha256 is not lowercase hex cannot match the hex digest of the bytes.
    const upperId = randomUUID();
    const upperKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, upperId), 'SKILL.md');
    const upperVersion = await store.putObjectBytesVersioned(upperKey, original, 'text/markdown');
    const skillDescriptor = sortedFiles('v1').find((file) => file.path === 'SKILL.md');
    expect(skillDescriptor).toBeDefined();
    if (skillDescriptor === undefined) return;
    const upperManifest = sortedFiles('v1').map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, sha256: skillDescriptor.sha256.toUpperCase() };
    });
    await createVersionRow(installationId, {
      id: upperId,
      manifest: upperManifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: upperKey, versionId: upperVersion }] },
    });
    await rejectsWith(() => service.readFile(installationId, upperId, 'SKILL.md'), SkillStorageCorruptError);

    // A descriptor size mismatch alone (sha256 still matches the bytes) is corruption.
    const sizeId = randomUUID();
    const sizeKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, sizeId), 'SKILL.md');
    const sizeVersion = await store.putObjectBytesVersioned(sizeKey, original, 'text/markdown');
    const sizeManifest = sortedFiles('v1').map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, size: file.size + 1 };
    });
    await createVersionRow(installationId, {
      id: sizeId,
      manifest: sizeManifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: sizeKey, versionId: sizeVersion }] },
    });
    await rejectsWith(() => service.readFile(installationId, sizeId, 'SKILL.md'), SkillStorageCorruptError);

    const intact = await service.readFile(installationId, row.id, 'assets/badge.png');
    expect(intact.length).toBe(78);
    expect(sameBytes(intact, v1.bytesByPath.get('assets/badge.png'))).toBe(true);
  });

  it('refuses malformed store input before writing any object or row', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const good = {
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    };

    const duplicate = [...v1.manifest, { ...(v1.manifest[0] as SkillFileDescriptor) }];
    await rejectsWith(() => service.storeVersion({ ...good, manifest: duplicate }), SkillStorageCorruptError);

    const missingBytes = new Map([...v1.bytesByPath].slice(0, 6));
    await rejectsWith(() => service.storeVersion({ ...good, bytesByPath: missingBytes }), SkillStorageCorruptError);

    const extraBytes = new Map([...v1.bytesByPath, ['extra.txt', Uint8Array.from([1])] as const]);
    await rejectsWith(() => service.storeVersion({ ...good, bytesByPath: extraBytes }), SkillStorageCorruptError);

    const skillOriginal = v1.bytesByPath.get('SKILL.md');
    expect(skillOriginal).toBeDefined();
    if (skillOriginal === undefined) return;
    const wrongLength = new Map(v1.bytesByPath);
    wrongLength.set('SKILL.md', skillOriginal.slice(0, skillOriginal.length - 1));
    await rejectsWith(() => service.storeVersion({ ...good, bytesByPath: wrongLength }), SkillStorageCorruptError);

    const flipped = Uint8Array.from(skillOriginal);
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    const wrongSha = new Map(v1.bytesByPath);
    wrongSha.set('SKILL.md', flipped);
    await rejectsWith(() => service.storeVersion({ ...good, bytesByPath: wrongSha }), SkillStorageCorruptError);

    const badPath = v1.manifest.map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, path: '../SKILL.md' };
    });
    const badPathBytes = new Map(v1.bytesByPath);
    const badPathSkill = badPathBytes.get('SKILL.md');
    badPathBytes.delete('SKILL.md');
    if (badPathSkill !== undefined) badPathBytes.set('../SKILL.md', badPathSkill);
    await rejectsWith(() => service.storeVersion({ ...good, manifest: badPath, bytesByPath: badPathBytes }), SkillStorageCorruptError);

    // Descriptor size mismatch with matching bytes sha256 and descriptor sha256 mismatch with matching bytes length.
    const sizeManifest = v1.manifest.map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, size: file.size + 1 };
    });
    await rejectsWith(() => service.storeVersion({ ...good, manifest: sizeManifest }), SkillStorageCorruptError);
    const wrongDigestManifest = v1.manifest.map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, sha256: '0'.repeat(64) };
    });
    await rejectsWith(
      () => service.storeVersion({ ...good, manifest: wrongDigestManifest }),
      SkillStorageCorruptError,
    );

    // 64 characters long but not hex, so only the hex-shape check can refuse it.
    const badShaDescriptor = v1.manifest.map((file) => {
      if (file.path !== 'SKILL.md') return file;
      return { ...file, sha256: 'g'.repeat(64) };
    });
    await rejectsWith(() => service.storeVersion({ ...good, manifest: badShaDescriptor }), SkillStorageCorruptError);

    await rejectsWith(() => service.storeVersion({ ...good, workspaceId: 'bad/id' }), SkillStorageTargetError);
    await rejectsWith(() => service.storeVersion({ ...good, workspaceId: randomUUID() }), SkillStorageTargetError);
    await rejectsWith(() => service.storeVersion({ ...good, installationId: randomUUID() }), SkillStorageTargetError);
    await rejectsWith(() => service.storeVersion({ ...good, installationId: 'bad/id' }), SkillStorageTargetError);

    expect(store.keys()).toEqual([]);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);
  });

  it('keeps a committed version and its objects readable when the transaction acknowledgement is lost', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = new SkillStorageService(
      store as unknown as StorageService,
      prismaWithTransactionFault('after-commit'),
    );
    const v1 = fixture('v1');
    const input = {
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    };

    const row = await service.storeVersion(input);
    expect(row.digest).toBe(V1_DIGEST);
    expect(Object.hasOwn(row, 'objectPointers')).toBe(false);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(1);
    const prefix = skillVersionPrefix(workspaceId, installationId, row.id);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);

    // A retry after the ambiguous commit finds the committed row and leaves its objects intact.
    const retry = await service.storeVersion(input);
    expect(retry.id).toBe(row.id);
    expect(Object.hasOwn(retry, 'objectPointers')).toBe(false);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.startsWith(`${prefix}/`))).toBe(true);
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
  });

  it('purges the candidate prefix when a failed transaction is confirmed absent', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = new SkillStorageService(
      store as unknown as StorageService,
      prismaWithTransactionFault('before'),
    );
    const v1 = fixture('v1');

    const failure = await rejectsWith(
      () =>
        service.storeVersion({
          workspaceId,
          installationId,
          manifest: v1.manifest,
          provenance: PROVENANCE,
          bytesByPath: v1.bytesByPath,
        }),
      Error,
    );
    expect(failure.message).toBe('simulated transaction failure');
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);
    expect(store.keys()).toEqual([]);
  });

  it('defers candidate cleanup when reconciliation cannot confirm the version is unreferenced', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = new SkillStorageService(
      store as unknown as StorageService,
      prismaWithTransactionFault('always'),
    );
    const v1 = fixture('v1');

    const failure = await rejectsWith(
      () =>
        service.storeVersion({
          workspaceId,
          installationId,
          manifest: v1.manifest,
          provenance: PROVENANCE,
          bytesByPath: v1.bytesByPath,
        }),
      Error,
    );
    expect(failure.message).toBe('simulated database unavailable');
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.includes('/versions/'))).toBe(true);
  });
});

describe('SkillStorageService.readFile verification', () => {
  it('reports missing rows, versions, paths and objects with one indistinguishable missing error', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const otherInstallation = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });

    const missingRow = await rejectsWith(() => service.readFile(installationId, randomUUID(), 'SKILL.md'), SkillStorageMissingError);
    const missingPath = await rejectsWith(
      () => service.readFile(installationId, row.id, 'references/nope.md'),
      SkillStorageMissingError,
    );
    const wrongInstallation = await rejectsWith(
      () => service.readFile(otherInstallation, row.id, 'SKILL.md'),
      SkillStorageMissingError,
    );

    const pointers = await storedPointers(row.id);
    const skillPointer = pointerFor(pointers, 'SKILL.md');
    expect(skillPointer).toBeDefined();
    if (skillPointer === undefined) return;
    store.deleteKey(skillPointer.key);
    const missingObject = await rejectsWith(
      () => service.readFile(installationId, row.id, 'SKILL.md'),
      SkillStorageMissingError,
    );

    const manualId = randomUUID();
    const manualKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, manualId), 'SKILL.md');
    await store.putObjectBytesVersioned(manualKey, v1.bytesByPath.get('SKILL.md') ?? new Uint8Array(), 'text/markdown');
    await createVersionRow(installationId, {
      id: manualId,
      manifest: sortedFiles('v1'),
      objectPointers: { entries: [{ path: 'SKILL.md', key: manualKey, versionId: 'v-missing' }] },
    });
    const missingObjectVersion = await rejectsWith(
      () => service.readFile(installationId, manualId, 'SKILL.md'),
      SkillStorageMissingError,
    );

    for (const error of [missingRow, missingPath, wrongInstallation, missingObject, missingObjectVersion]) {
      expect(error.name).toBe('SkillStorageMissingError');
      expect(error.message).toBe(missingRow.message);
      expect(error.message).not.toContain(workspaceId);
      expect(error.message).not.toContain(installationId);
      expect(error.message).not.toContain(row.id);
      expect(error.message).not.toContain(skillPointer.key);
    }
  });

  it('refuses pointer keys outside the version prefix and absent or malformed pointers as corrupt', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const manifest = sortedFiles('v1');

    const corrupt: Error[] = [];
    const skillBytes = fixture('v1').bytesByPath.get('SKILL.md');
    expect(skillBytes).toBeDefined();
    if (skillBytes === undefined) return;

    // Both foreign-prefix keys hold bytes that would pass the size and digest
    // checks for this manifest path, so only the pointer-prefix rule refuses them.
    const otherVersionId = randomUUID();
    const otherVersionKey = skillObjectKey(
      skillVersionPrefix(workspaceId, installationId, randomUUID()),
      'SKILL.md',
    );
    const otherVersionObject = await store.putObjectBytesVersioned(otherVersionKey, skillBytes, 'text/markdown');
    await createVersionRow(installationId, {
      id: otherVersionId,
      manifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: otherVersionKey, versionId: otherVersionObject }] },
    });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, otherVersionId, 'SKILL.md'), SkillStorageCorruptError));

    const foreignWorkspaceId = randomUUID();
    const foreignId = randomUUID();
    const foreignKey = skillObjectKey(skillVersionPrefix(foreignWorkspaceId, installationId, foreignId), 'SKILL.md');
    const foreignObject = await store.putObjectBytesVersioned(foreignKey, skillBytes, 'text/markdown');
    await createVersionRow(installationId, {
      id: foreignId,
      manifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: foreignKey, versionId: foreignObject }] },
    });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, foreignId, 'SKILL.md'), SkillStorageCorruptError));

    const absentId = randomUUID();
    await createVersionRow(installationId, { id: absentId, manifest, objectPointers: { entries: [] } });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, absentId, 'SKILL.md'), SkillStorageCorruptError));

    const malformedId = randomUUID();
    const malformedPrefix = skillVersionPrefix(workspaceId, installationId, malformedId);
    await createVersionRow(installationId, {
      id: malformedId,
      manifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: skillObjectKey(malformedPrefix, 'SKILL.md') }] },
    });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, malformedId, 'SKILL.md'), SkillStorageCorruptError));

    const extraKeyId = randomUUID();
    const extraKeyPrefix = skillVersionPrefix(workspaceId, installationId, extraKeyId);
    await createVersionRow(installationId, {
      id: extraKeyId,
      manifest,
      objectPointers: {
        entries: [{ path: 'SKILL.md', key: skillObjectKey(extraKeyPrefix, 'SKILL.md'), versionId: 'v1', extra: true }],
      },
    });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, extraKeyId, 'SKILL.md'), SkillStorageCorruptError));

    // A malformed manifest is rejected as Corrupt even when the pointer for the path is well-formed and in prefix.
    const badManifestId = randomUUID();
    const badManifestKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, badManifestId), 'SKILL.md');
    await createVersionRow(installationId, {
      id: badManifestId,
      manifest: ['not-a-descriptor'],
      objectPointers: { entries: [{ path: 'SKILL.md', key: badManifestKey, versionId: 'v1' }] },
    });
    corrupt.push(await rejectsWith(() => service.readFile(installationId, badManifestId, 'SKILL.md'), SkillStorageCorruptError));

    for (const error of corrupt) {
      expect(error.name).toBe('SkillStorageCorruptError');
      expect(error.message).toBe('skill storage data is corrupt');
      expect(error.message).not.toContain(workspaceId);
      expect(error.message).not.toContain(installationId);
      expect(error.message).not.toContain(foreignWorkspaceId);
      expect(error.message).not.toContain(otherVersionKey);
    }
  });

  it('keeps the recorded object version readable after a newer object is written at the same key', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const pointers = await storedPointers(row.id);
    const pointer = pointerFor(pointers, 'SKILL.md');
    const original = v1.bytesByPath.get('SKILL.md');
    expect(pointer).toBeDefined();
    expect(original).toBeDefined();
    if (pointer === undefined || original === undefined) return;

    const newer = new TextEncoder().encode('# Replaced skill\n');
    const newerVersionId = await store.putObjectBytesVersioned(pointer.key, newer, 'text/markdown');
    expect(newerVersionId).not.toBe(pointer.versionId);
    expect(sameBytes(await store.getObjectBytes(pointer.key), newer)).toBe(true);

    const read = await service.readFile(installationId, row.id, 'SKILL.md');
    expect(sameBytes(read, original)).toBe(true);
    expect(sameBytes(read, newer)).toBe(false);

    // A version row whose descriptor was substituted no longer matches the pinned object.
    const tamperedId = randomUUID();
    const tamperedKey = skillObjectKey(skillVersionPrefix(workspaceId, installationId, tamperedId), 'SKILL.md');
    const pinnedVersion = await store.putObjectBytesVersioned(tamperedKey, original, 'text/markdown');
    const skillDescriptor = sortedFiles('v1').find((file) => file.path === 'SKILL.md');
    expect(skillDescriptor).toBeDefined();
    if (skillDescriptor === undefined) return;
    // The manifest carries only this path (matching the single pointer) and keeps
    // the original size, so only the substituted sha256 can make the read fail.
    const tamperedManifest = [
      { ...skillDescriptor, sha256: createHash('sha256').update(newer).digest('hex') },
    ];
    await createVersionRow(installationId, {
      id: tamperedId,
      manifest: tamperedManifest,
      objectPointers: { entries: [{ path: 'SKILL.md', key: tamperedKey, versionId: pinnedVersion }] },
    });
    await rejectsWith(() => service.readFile(installationId, tamperedId, 'SKILL.md'), SkillStorageCorruptError);
  });

  it('isolates identical packages in two workspaces and gives cross-tenant reads the same missing error', async () => {
    const workspaceA = randomUUID();
    const workspaceB = randomUUID();
    const installationA = await createInstallation('workspace', workspaceA);
    const installationB = await createInstallation('workspace', workspaceB);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');

    const rowA = await service.storeVersion({
      workspaceId: workspaceA,
      installationId: installationA,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const rowB = await service.storeVersion({
      workspaceId: workspaceB,
      installationId: installationB,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });

    expect(rowA.id).not.toBe(rowB.id);
    expect(rowA.digest).toBe(rowB.digest);
    const pointersA = await storedPointers(rowA.id);
    const pointersB = await storedPointers(rowB.id);
    const pointerA = pointerFor(pointersA, 'SKILL.md');
    const pointerB = pointerFor(pointersB, 'SKILL.md');
    expect(pointerA).toBeDefined();
    expect(pointerB).toBeDefined();
    if (pointerA === undefined || pointerB === undefined) return;
    expect(pointerA.key).not.toBe(pointerB.key);
    expect(pointerA.key.startsWith(`${skillVersionPrefix(workspaceA, installationA, rowA.id)}/`)).toBe(true);
    expect(pointerB.key.startsWith(`${skillVersionPrefix(workspaceB, installationB, rowB.id)}/`)).toBe(true);
    expect(pointerA.key.startsWith(`${skillVersionPrefix(workspaceB, installationB, rowB.id)}/`)).toBe(false);
    expect(store.keys()).toHaveLength(14);
    expect(new Set(store.keys()).size).toBe(14);

    const crossTenant = await rejectsWith(
      () => service.readFile(installationB, rowA.id, 'SKILL.md'),
      SkillStorageMissingError,
    );
    const missingId = await rejectsWith(
      () => service.readFile(installationA, randomUUID(), 'SKILL.md'),
      SkillStorageMissingError,
    );
    expect(crossTenant.message).toBe(missingId.message);
    expect(crossTenant.name).toBe(missingId.name);

    await rejectsWith(
      () =>
        service.storeVersion({
          workspaceId: workspaceB,
          installationId: installationA,
          manifest: v1.manifest,
          provenance: PROVENANCE,
          bytesByPath: v1.bytesByPath,
        }),
      SkillStorageTargetError,
    );
    await rejectsWith(
      () =>
        service.stageFiles(workspaceB, installationA, randomUUID(), [
          { path: 'SKILL.md', bytes: v1.bytesByPath.get('SKILL.md') ?? new Uint8Array(), mediaType: 'text/markdown' },
        ]),
      SkillStorageTargetError,
    );
    expect(
      sameBytes(
        await service.readFile(installationA, rowA.id, 'SKILL.md'),
        await service.readFile(installationB, rowB.id, 'SKILL.md'),
      ),
    ).toBe(true);
  });
});

describe('SkillStorageService.stageFiles and discardStaging', () => {
  it('stages upload files under the staging prefix and discardStaging leaves stored versions intact', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const uploadId = randomUUID();
    const files = sortedFiles('v1').map((file) => ({
      path: file.path,
      bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
      mediaType: file.mediaType,
    }));

    await service.stageFiles(workspaceId, installationId, uploadId, files);
    const stagingPrefix = skillStagingPrefix(workspaceId, uploadId);
    expect(store.keys()).toHaveLength(7);
    expect(store.keys().every((key) => key.startsWith(`${stagingPrefix}/`))).toBe(true);
    for (const file of files) {
      const key = skillObjectKey(stagingPrefix, file.path);
      expect(store.keys()).toContain(key);
      expect(sameBytes(await store.getObjectBytes(key), file.bytes)).toBe(true);
    }
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);

    // Retry-safe: the same upload/path overwrites a staging version, never a final version.
    expect(await service.stageFiles(workspaceId, installationId, uploadId, files)).toBeUndefined();
    expect(store.keys()).toHaveLength(7);
    expect(store.versionsOf(skillObjectKey(stagingPrefix, 'SKILL.md'))).toHaveLength(2);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);

    // A sibling upload id that shares this prefix and a shortened id that is a
    // strict prefix of the UUID: neither discard may touch this upload's keys.
    const siblingUploadId = `${uploadId}-sibling`;
    await service.stageFiles(workspaceId, installationId, siblingUploadId, files);
    const siblingPrefix = skillStagingPrefix(workspaceId, siblingUploadId);
    expect(store.keys().filter((key) => key.startsWith(`${siblingPrefix}/`))).toHaveLength(7);
    await service.discardStaging(workspaceId, installationId, uploadId.slice(0, -1));
    expect(store.keys().filter((key) => key.startsWith(`${stagingPrefix}/`))).toHaveLength(7);
    expect(store.keys().filter((key) => key.startsWith(`${siblingPrefix}/`))).toHaveLength(7);

    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const versionPrefix = skillVersionPrefix(workspaceId, installationId, row.id);
    expect(store.keys().filter((key) => key.startsWith(`${versionPrefix}/`))).toHaveLength(7);

    expect(await service.discardStaging(workspaceId, installationId, uploadId)).toBeUndefined();
    expect(store.keys().filter((key) => key.startsWith(`${stagingPrefix}/`))).toEqual([]);
    expect(store.keys().filter((key) => key.startsWith(`${siblingPrefix}/`))).toHaveLength(7);
    expect(store.keys().filter((key) => key.startsWith(`${versionPrefix}/`))).toHaveLength(7);
    expect(store.purgeCalls.length).toBeGreaterThan(0);
    expect(store.purgeCalls.every((prefix) => prefix.endsWith('/'))).toBe(true);
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(1);

    const discardErrors: Error[] = [];
    discardErrors.push(await rejectsWith(
      () => service.discardStaging(workspaceId, installationId, '../escape'),
      SkillStorageTargetError,
    ));
    discardErrors.push(await rejectsWith(() => service.discardStaging('', installationId, uploadId), SkillStorageTargetError));
    discardErrors.push(await rejectsWith(
      () => service.discardStaging(workspaceId, 'bad/id', uploadId),
      SkillStorageTargetError,
    ));
    for (const error of discardErrors) {
      expect(error.message).toBe('skill storage target is not eligible');
      expect(error.message).not.toContain(workspaceId);
      expect(error.message).not.toContain(installationId);
      expect(error.message).not.toContain(uploadId);
    }
    expect(store.keys().filter((key) => key.startsWith(`${versionPrefix}/`))).toHaveLength(7);
    expect(store.keys().filter((key) => key.startsWith(`${siblingPrefix}/`))).toHaveLength(7);
  });

  it('validates identifiers, staging file lists and rejects built-in installations', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const builtInId = await createInstallation('built-in');
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const okFile = {
      path: 'SKILL.md',
      bytes: v1.bytesByPath.get('SKILL.md') ?? new Uint8Array(),
      mediaType: 'text/markdown',
    };

    const targetErrors: Error[] = [];
    targetErrors.push(await rejectsWith(
      () => service.stageFiles('bad/id', installationId, randomUUID(), [okFile]),
      SkillStorageTargetError,
    ));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, 'bad/id', randomUUID(), [okFile]),
      SkillStorageTargetError,
    ));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, randomUUID(), randomUUID(), [okFile]),
      SkillStorageTargetError,
    ));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, installationId, '../escape', [okFile]),
      SkillStorageTargetError,
    ));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, installationId, randomUUID(), [{ ...okFile, path: '../escape.md' }]),
      SkillStorageTargetError,
    ));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, installationId, randomUUID(), [okFile, { ...okFile }]),
      SkillStorageTargetError,
    ));
    expect(store.keys()).toEqual([]);
    expect(await db.skillPackageVersion.count({ where: { installationId } })).toBe(0);

    targetErrors.push(await rejectsWith(() => service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: { source: 'bundled', revision: 'catalog-1', locator: null, root: null, fetchedAt: null },
      bytesByPath: v1.bytesByPath,
    }), SkillStorageTargetError));
    targetErrors.push(await rejectsWith(() => service.storeVersion({
      workspaceId,
      installationId: builtInId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    }), SkillStorageTargetError));
    targetErrors.push(await rejectsWith(
      () => service.stageFiles(workspaceId, builtInId, randomUUID(), [okFile]),
      SkillStorageTargetError,
    ));
    expect(store.keys()).toEqual([]);
    expect(await db.skillPackageVersion.count({ where: { installationId: builtInId } })).toBe(0);

    const builtInVersionId = randomUUID();
    await createVersionRow(builtInId, {
      id: builtInVersionId,
      manifest: sortedFiles('v1'),
      objectPointers: { entries: [] },
    });
    targetErrors.push(await rejectsWith(
      () => service.readFile(builtInId, builtInVersionId, 'SKILL.md'),
      SkillStorageTargetError,
    ));
    for (const error of targetErrors) {
      expect(error.name).toBe('SkillStorageTargetError');
      expect(error.message).toBe('skill storage target is not eligible');
      expect(error.message).not.toContain(workspaceId);
      expect(error.message).not.toContain(installationId);
      expect(error.message).not.toContain(builtInId);
    }
  });
});

describe('SkillStagingSweeper.runOnce', () => {
  it('expires overdue staging jobs, purges only their staging prefixes and leaves versions untouched', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const v1 = fixture('v1');

    const row = await service.storeVersion({
      workspaceId,
      installationId,
      manifest: v1.manifest,
      provenance: PROVENANCE,
      bytesByPath: v1.bytesByPath,
    });
    const versionPrefix = skillVersionPrefix(workspaceId, installationId, row.id);
    const eventId = randomUUID();
    await db.skillActivationEvent.create({
      data: {
        id: eventId,
        installationId,
        versionId: row.id,
        action: 'activated',
        taskRoles: ['documentation'],
      },
    });

    const overdueId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'pending-upload',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    const stagedOverdueId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt: new Date(now.getTime() - 1),
    });
    const freshId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const confirmedId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'confirmed',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    const nullTargetId = await createJob({
      targetKind: 'built-in',
      status: 'pending-upload',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    const noInstallationId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId: null,
      status: 'pending-upload',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    const noExpiryId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'pending-upload',
      expiresAt: null,
    });

    const stagedFiles = sortedFiles('v1').map((file) => ({
      path: file.path,
      bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
      mediaType: file.mediaType,
    }));
    await service.stageFiles(workspaceId, installationId, overdueId, stagedFiles);
    await service.stageFiles(workspaceId, installationId, stagedOverdueId, stagedFiles);
    await service.stageFiles(workspaceId, installationId, freshId, stagedFiles);
    await service.stageFiles(workspaceId, installationId, noExpiryId, stagedFiles);
    store.purgeCalls.length = 0;

    const sweeper = new SkillStagingSweeper(db, store as unknown as StorageService, silentLogger);
    const cancelled = await sweeper.runOnce(now);
    expect(cancelled).toBe(4);

    const purged = [...store.purgeCalls].sort();
    expect(purged).toEqual(
      [
        `${skillStagingPrefix(workspaceId, overdueId)}/`,
        `${skillStagingPrefix(workspaceId, stagedOverdueId)}/`,
        // A workspace job whose installation link is already null still has a
        // staging location (workspace id + upload id) and is purged.
        `${skillStagingPrefix(workspaceId, noInstallationId)}/`,
      ].sort(),
    );
    expect(store.purgeCalls.some((prefix) => prefix.includes(nullTargetId))).toBe(false);

    const overdueRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: overdueId } });
    expect(overdueRow.status).toBe('cancelled');
    expect(overdueRow.errorCode).toBe('staging-expired');
    const stagedOverdueRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: stagedOverdueId } });
    expect(stagedOverdueRow.status).toBe('cancelled');
    expect(stagedOverdueRow.errorCode).toBe('staging-expired');
    const nullTargetRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: nullTargetId } });
    expect(nullTargetRow.status).toBe('cancelled');
    expect(nullTargetRow.errorCode).toBe('staging-expired');
    const noInstallationRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: noInstallationId } });
    expect(noInstallationRow.status).toBe('cancelled');
    expect(noInstallationRow.errorCode).toBe('staging-expired');

    const freshRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: freshId } });
    expect(freshRow.status).toBe('staged');
    expect(freshRow.errorCode).toBeNull();
    const confirmedRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: confirmedId } });
    expect(confirmedRow.status).toBe('confirmed');
    expect(confirmedRow.errorCode).toBeNull();
    const noExpiryRow = await db.skillImportJob.findUniqueOrThrow({ where: { id: noExpiryId } });
    expect(noExpiryRow.status).toBe('pending-upload');
    expect(noExpiryRow.errorCode).toBeNull();

    expect(store.keys().filter((key) => key.startsWith(`${skillStagingPrefix(workspaceId, overdueId)}/`))).toEqual([]);
    expect(store.keys().filter((key) => key.startsWith(`${skillStagingPrefix(workspaceId, stagedOverdueId)}/`))).toEqual([]);
    expect(store.keys().filter((key) => key.startsWith(`${skillStagingPrefix(workspaceId, freshId)}/`))).toHaveLength(7);
    expect(store.keys().filter((key) => key.startsWith(`${skillStagingPrefix(workspaceId, noExpiryId)}/`))).toHaveLength(7);
    expect(store.keys().filter((key) => key.startsWith(`${versionPrefix}/`))).toHaveLength(7);

    expect(await db.skillInstallation.findUnique({ where: { id: installationId } })).not.toBeNull();
    expect(await db.skillPackageVersion.findUnique({ where: { id: row.id } })).not.toBeNull();
    expect(await db.skillActivationEvent.findUnique({ where: { id: eventId } })).not.toBeNull();
    expect(sameBytes(await service.readFile(installationId, row.id, 'SKILL.md'), v1.bytesByPath.get('SKILL.md'))).toBe(true);
    expect(await sweeper.runOnce(now)).toBe(0);
  });

  it('skips a job that was renewed to a later expiry before the claim', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const v1 = fixture('v1');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'pending-upload',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    await service.stageFiles(
      workspaceId,
      installationId,
      jobId,
      sortedFiles('v1').map((file) => ({
        path: file.path,
        bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
        mediaType: file.mediaType,
      })),
    );
    const renewedExpiry = new Date(now.getTime() + 60_000);
    const prisma = prismaWithRenewalBeforeClaim(async () => {
      await db.skillImportJob.update({
        where: { id: jobId },
        data: { status: 'staged', expiresAt: renewedExpiry },
      });
    });
    store.purgeCalls.length = 0;

    const sweeper = new SkillStagingSweeper(prisma, store as unknown as StorageService, silentLogger);
    expect(await sweeper.runOnce(now)).toBe(0);
    expect(store.purgeCalls).toEqual([]);
    expect(store.keys()).toHaveLength(7);
    const row = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(row.status).toBe('staged');
    expect(row.expiresAt).toEqual(renewedExpiry);
    expect(row.errorCode).toBeNull();
  });

  it('keeps a cleanup-pending marker when purging fails so the next pass retries the purge', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const expiresAt = new Date(now.getTime() - 60_000);
    const v1 = fixture('v1');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt,
    });
    await service.stageFiles(
      workspaceId,
      installationId,
      jobId,
      sortedFiles('v1').map((file) => ({
        path: file.path,
        bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
        mediaType: file.mediaType,
      })),
    );
    store.purgeCalls.length = 0;
    store.failNextPurge = true;
    const sweeper = new SkillStagingSweeper(db, store as unknown as StorageService, silentLogger);

    await expect(sweeper.runOnce(now)).rejects.toThrow('simulated purge failure');
    const pending = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(pending.status).toBe('cancelled');
    expect(pending.errorCode).toBe('staging-purge-pending');
    expect(pending.expiresAt).toEqual(expiresAt);
    expect(store.keys()).toHaveLength(7);
    expect(store.purgeCalls).toEqual([`${skillStagingPrefix(workspaceId, jobId)}/`]);

    expect(await sweeper.runOnce(now)).toBe(1);
    const cancelled = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.errorCode).toBe('staging-expired');
    expect(store.keys()).toEqual([]);
    expect(store.purgeCalls).toHaveLength(2);
  });

  it('recovers an interrupted purge claim left by a lost claim acknowledgement', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const v1 = fixture('v1');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    await service.stageFiles(
      workspaceId,
      installationId,
      jobId,
      sortedFiles('v1').map((file) => ({
        path: file.path,
        bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
        mediaType: file.mediaType,
      })),
    );
    store.purgeCalls.length = 0;

    const faulted = new SkillStagingSweeper(
      prismaWithLostClaimAck(),
      store as unknown as StorageService,
      silentLogger,
    );
    await expect(faulted.runOnce(now)).rejects.toThrow('simulated lost claim acknowledgement');
    const claimed = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(claimed.status).toBe('cancelled');
    expect(claimed.errorCode).toBe('staging-purge-pending');
    expect(store.purgeCalls).toEqual([]);
    expect(store.keys()).toHaveLength(7);

    // A fresh sweeper an hour later retries the purge from the pending marker.
    const later = new Date(now.getTime() + 60 * 60_000);
    const sweeper = new SkillStagingSweeper(db, store as unknown as StorageService, silentLogger);
    expect(await sweeper.runOnce(later)).toBe(1);
    expect(store.purgeCalls).toEqual([`${skillStagingPrefix(workspaceId, jobId)}/`]);
    expect(store.keys()).toEqual([]);
    const done = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(done.status).toBe('cancelled');
    expect(done.errorCode).toBe('staging-expired');
  });

  it('claims an overdue job whose database expiry has sub-millisecond precision', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const v1 = fixture('v1');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'pending-upload',
      expiresAt: new Date('2025-01-01T09:00:00.000Z'),
    });
    await db.$executeRawUnsafe(
      "UPDATE skill_import_jobs SET expires_at = '2025-01-01 10:00:00.123456+00'::timestamptz WHERE id = $1::uuid",
      jobId,
    );
    const observed = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(observed.expiresAt?.getUTCMilliseconds()).toBe(123);
    await service.stageFiles(
      workspaceId,
      installationId,
      jobId,
      sortedFiles('v1').map((file) => ({
        path: file.path,
        bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
        mediaType: file.mediaType,
      })),
    );
    store.purgeCalls.length = 0;

    const sweeper = new SkillStagingSweeper(db, store as unknown as StorageService, silentLogger);
    const now = new Date('2025-01-01T10:00:01.000Z');
    expect(await sweeper.runOnce(now)).toBe(1);
    expect(store.purgeCalls).toEqual([`${skillStagingPrefix(workspaceId, jobId)}/`]);
    expect(store.keys()).toEqual([]);
    const row = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toBe('staging-expired');
  });

  it('recovers a pending claim after the installation is deleted before the retry', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const store = new FakeObjectStore();
    const service = serviceFor(store);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const v1 = fixture('v1');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    await service.stageFiles(
      workspaceId,
      installationId,
      jobId,
      sortedFiles('v1').map((file) => ({
        path: file.path,
        bytes: v1.bytesByPath.get(file.path) ?? new Uint8Array(),
        mediaType: file.mediaType,
      })),
    );
    store.purgeCalls.length = 0;

    // Lost acknowledgement leaves the claim pending; the installation is then deleted.
    const faulted = new SkillStagingSweeper(
      prismaWithLostClaimAck(),
      store as unknown as StorageService,
      silentLogger,
    );
    await expect(faulted.runOnce(now)).rejects.toThrow('simulated lost claim acknowledgement');
    await db.skillInstallation.delete({ where: { id: installationId } });
    const unlinked = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(unlinked.installationId).toBeNull();
    expect(unlinked.workspaceId).toBe(workspaceId);
    expect(unlinked.status).toBe('cancelled');
    expect(unlinked.errorCode).toBe('staging-purge-pending');
    expect(unlinked.stagedVersionId).toBeNull();
    expect(store.keys()).toHaveLength(7);

    // A restarted sweeper rebuilds the staging prefix from workspace id + upload id.
    const later = new Date(now.getTime() + 60 * 60_000);
    const sweeper = new SkillStagingSweeper(db, store as unknown as StorageService, silentLogger);
    expect(await sweeper.runOnce(later)).toBe(1);
    expect(store.purgeCalls).toEqual([`${skillStagingPrefix(workspaceId, jobId)}/`]);
    expect(store.keys()).toEqual([]);
    const done = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(done.status).toBe('cancelled');
    expect(done.errorCode).toBe('staging-expired');
  });

  it('keeps a pending claim when quiet DeleteObjects reports a partial failure and completes on retry', async () => {
    const workspaceId = randomUUID();
    const installationId = await createInstallation('workspace', workspaceId);
    const now = new Date('2026-12-21T12:00:00.000Z');
    const jobId = await createJob({
      targetKind: 'workspace',
      workspaceId,
      installationId,
      status: 'staged',
      expiresAt: new Date(now.getTime() - 60_000),
    });
    const stagingPrefix = skillStagingPrefix(workspaceId, jobId);
    const s3 = new FakeS3Purge(
      sortedFiles('v1').map((file, index) => ({
        key: skillObjectKey(stagingPrefix, file.path),
        versionId: `v${index + 1}`,
      })),
    );
    s3.failNextDeleteFor = skillObjectKey(stagingPrefix, 'SKILL.md');
    const sweeper = new SkillStagingSweeper(db, storageWithFakeS3(s3), silentLogger);

    await expect(sweeper.runOnce(now)).rejects.toThrow('DeleteObjects reported 1 failure(s): InternalError');
    expect(s3.versions.map((version) => version.key)).toEqual([skillObjectKey(stagingPrefix, 'SKILL.md')]);
    const pending = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(pending.status).toBe('cancelled');
    expect(pending.errorCode).toBe('staging-purge-pending');

    expect(await sweeper.runOnce(now)).toBe(1);
    expect(s3.versions).toEqual([]);
    expect(s3.deleteCalls).toBe(2);
    const done = await db.skillImportJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(done.status).toBe('cancelled');
    expect(done.errorCode).toBe('staging-expired');
  });
});
