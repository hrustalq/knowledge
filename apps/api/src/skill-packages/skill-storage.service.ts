// ---------------------------------------------------------------------------
// Skill package storage service (#1906, milestone 17 "Install and reuse Agent
// Skills across Knowledge agents", Phase 1 "Package format and access").
//
// PostgreSQL (`skill_package_versions`) is the metadata truth; MinIO holds the
// private bytes under server-generated, tenant-isolated keys. Final snapshot
// objects are written once under a fresh version id with the bucket's object
// version id recorded in `object_pointers`, and every read pins that version
// and re-verifies the file's length and SHA-256. Staging objects live under a
// structurally disjoint prefix so staging cleanup can never touch a version.
//
// No method returns a key, version id or tenant id in an error message.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma, SkillPackageVersion } from '@prisma/client';
import type { SkillFileDescriptor, SkillProvenance } from '@knowledge/contracts/ai/skills';
import { lockSubject } from '../common/subject-lock.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { parseSkillManifest } from './skill-manifest.js';
import { skillTreeDigest } from './skill-tree.js';
import {
  isSkillFileDescriptor,
  isSkillManifestPath,
  readSkillManifest,
  readSkillObjectPointers,
  sameSkillManifest,
  sha256Hex,
  skillObjectKey,
  skillStagingPrefix,
  skillStorageSegment,
  skillVersionPrefix,
  skillVersionsPrefix,
  sortSkillManifest,
  SkillStorageCorruptError,
  SkillStorageMissingError,
  SkillStorageTargetError,
  type SkillObjectPointer,
} from './skill-storage.js';

// Derive once from the verified root file. Preview jobs and their expiry are irrelevant at runtime.
function invocationMetadata(bytes?: Uint8Array) {
  if (!bytes) return undefined;
  const parsed = parseSkillManifest({ bytes, rootName: null });
  if (!parsed.ok) return undefined;
  const { explicitOnly, metadata } = parsed.manifest;
  const trigger = metadata.metadata.trigger?.trim();
  return { description: metadata.description, explicitOnly, ...(trigger && trigger.length <= 100 && { trigger }) };
}

/** Whether a storage client error means the object or object version is absent. */
function isMissingObjectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (candidate.name === 'NoSuchKey' || candidate.name === 'NoSuchVersion' || candidate.name === 'NotFound') return true;
  return candidate.$metadata?.httpStatusCode === 404;
}

/** One stored version's metadata as callers see it: never the private `object_pointers` map. */
export type SkillPackageVersionMetadata = Omit<SkillPackageVersion, 'objectPointers' | 'invocation'>;

/** The public projection columns — `object_pointers` is deliberately never selected. */
const VERSION_METADATA_SELECT = {
  id: true,
  installationId: true,
  digest: true,
  manifest: true,
  provenance: true,
  createdAt: true,
} as const;

/** Outcome of re-reading the generated version id after a rejected transaction. */
type VersionReconciliation =
  | { status: 'committed'; version: SkillPackageVersionMetadata }
  | { status: 'absent' }
  | { status: 'unresolved' };

@Injectable()
export class SkillStorageService {
  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Put every file of one upload under its staging prefix
   * (`workspaces/{workspaceId}/skills/staging/{uploadId}`; the upload id is the
   * `SkillImportJob` id and the key does not embed the nullable installation
   * link, so cleanup stays locatable after an installation deletion).
   *
   * Retry-safe: a second call for the same upload and path writes a newer
   * object version over the staging key and nothing else — it never touches
   * `skill_package_versions` or a final `versions/` prefix. The installation
   * must exist in this workspace and must not be built-in. An invalid
   * identifier, path, duplicate path or built-in target is refused with
   * {@link SkillStorageTargetError} before any object is written.
   */
  async stageFiles(
    workspaceId: string,
    installationId: string,
    uploadId: string,
    files: readonly { path: string; bytes: Uint8Array; mediaType: string }[],
  ): Promise<void> {
    if (!skillStorageSegment(workspaceId) || !skillStorageSegment(installationId) || !skillStorageSegment(uploadId)) {
      throw new SkillStorageTargetError();
    }
    await this.requireMutableInstallation(workspaceId, installationId);
    if (!Array.isArray(files)) throw new SkillStorageTargetError();

    const seen = new Set<string>();
    for (const file of files) {
      if (!isSkillManifestPath(file.path)) throw new SkillStorageTargetError();
      if (seen.has(file.path)) throw new SkillStorageTargetError();
      seen.add(file.path);
      if (!(file.bytes instanceof Uint8Array)) throw new SkillStorageTargetError();
      if (typeof file.mediaType !== 'string' || file.mediaType.length === 0) throw new SkillStorageTargetError();
    }

    const prefix = skillStagingPrefix(workspaceId, uploadId);
    for (const file of files) {
      await this.storage.putObjectBytesVersioned(skillObjectKey(prefix, file.path), file.bytes, file.mediaType);
    }
  }

  /**
   * Persist one immutable version (metadata + private versioned objects) for a
   * validated manifest and return the metadata projection — never
   * `objectPointers`, so no raw object key or bucket version id leaves this
   * adapter.
   *
   * Everything is validated before touching storage: the installation exists
   * in this workspace and is not built-in ({@link SkillStorageTargetError}
   * otherwise), the manifest paths are unique valid descriptors, and
   * `bytesByPath` carries exactly those paths with matching length and SHA-256
   * ({@link SkillStorageCorruptError} otherwise).
   *
   * Every file is written versioned under a fresh version prefix first, in
   * sorted manifest order; only after all puts succeed does one transaction
   * lock the installation+digest, look for an existing row and either return it
   * (idempotent retry: same digest and deep-equal manifest; this call's own
   * objects are purged) or create the row. A same-digest row describing a
   * different manifest is {@link SkillStorageCorruptError}. Never UPDATEs a
   * version row (the #1904 trigger refuses it).
   *
   * The optional `attach` callback runs inside that same transaction, after
   * the row is found or created and while the installation+digest advisory
   * lock is held. Throwing aborts the transaction: a row created by this call
   * is rolled back, this call's fresh candidate prefix is purged, and the
   * callback's error is rethrown unchanged. An existing same-digest row is
   * never deleted — another handle may already reference it — so a caller can
   * make "find or create the version" and "record the caller's reference to
   * it" one atomic decision (#1908).
   *
   * The transaction also re-locks the installation row under the
   * `skill-installation:` subject lock: a failed finalize reclaiming an
   * installation it created holds the same lock, so the check cannot pass on
   * an installation deleted mid-flight (it answers
   * {@link SkillStorageTargetError} instead).
   *
   * Failed puts and uncertain database outcomes are handled separately. A
   * failed put happens before any row can reference this call's fresh prefix,
   * so its candidate objects are purged immediately. A rejected `$transaction`
   * is ambiguous — PostgreSQL may have committed and only the acknowledgement
   * been lost — so the generated version id is reconciled under the same
   * advisory lock first: a committed row is returned with its objects intact,
   * a confirmed absent row lets the candidate prefix be purged, and when the
   * database cannot answer the cleanup is deferred (objects stay) rather than
   * delete bytes a committed row may reference.
   */
  async storeVersion(input: {
    workspaceId: string;
    installationId: string;
    manifest: readonly SkillFileDescriptor[];
    provenance: SkillProvenance;
    bytesByPath: ReadonlyMap<string, Uint8Array>;
    attach?: (tx: Prisma.TransactionClient, version: SkillPackageVersionMetadata, created: boolean) => Promise<void>;
  }): Promise<SkillPackageVersionMetadata> {
    if (input.provenance.source === 'bundled') throw new SkillStorageTargetError();
    if (!skillStorageSegment(input.workspaceId) || !skillStorageSegment(input.installationId)) {
      throw new SkillStorageTargetError();
    }
    await this.requireMutableInstallation(input.workspaceId, input.installationId);

    if (!Array.isArray(input.manifest)) throw new SkillStorageCorruptError();
    const seen = new Set<string>();
    const canonical: SkillFileDescriptor[] = [];
    for (const file of input.manifest) {
      if (!isSkillFileDescriptor(file)) throw new SkillStorageCorruptError();
      if (seen.has(file.path)) throw new SkillStorageCorruptError();
      seen.add(file.path);
      canonical.push({
        path: file.path,
        kind: file.kind,
        size: file.size,
        sha256: file.sha256,
        mediaType: file.mediaType,
        executable: file.executable,
      });
    }
    const sorted = sortSkillManifest(canonical);

    const bytesByPath = input.bytesByPath as unknown;
    if (
      typeof bytesByPath !== 'object' ||
      bytesByPath === null ||
      typeof (bytesByPath as { get?: unknown }).get !== 'function' ||
      typeof (bytesByPath as { size?: unknown }).size !== 'number'
    ) {
      throw new SkillStorageCorruptError();
    }
    const source = input.bytesByPath;
    if (source.size !== sorted.length) throw new SkillStorageCorruptError();
    const files: Array<{ descriptor: SkillFileDescriptor; bytes: Uint8Array }> = [];
    for (const descriptor of sorted) {
      const bytes = source.get(descriptor.path);
      if (!(bytes instanceof Uint8Array)) throw new SkillStorageCorruptError();
      if (bytes.length !== descriptor.size) throw new SkillStorageCorruptError();
      if (sha256Hex(bytes) !== descriptor.sha256) throw new SkillStorageCorruptError();
      files.push({ descriptor, bytes });
    }

    const digest = skillTreeDigest(sorted);
    const versionId = randomUUID();
    const versionPrefix = skillVersionPrefix(input.workspaceId, input.installationId, versionId);

    // Phase one — candidate objects. Nothing can reference this fresh version
    // prefix until the transaction below commits, so a failed put is safe to
    // purge immediately. Pointers are recorded as `{ entries: [...] }` with
    // `path` as data: the column must be a JSON object, while Prisma drops an
    // own `__proto__` JSON key, and that is a valid manifest path.
    const pointers: SkillObjectPointer[] = [];
    try {
      for (const file of files) {
        const key = skillObjectKey(versionPrefix, file.descriptor.path);
        const objectVersionId = await this.storage.putObjectBytesVersioned(
          key,
          file.bytes,
          file.descriptor.mediaType,
        );
        pointers.push({ path: file.descriptor.path, key, versionId: objectVersionId });
      }
    } catch (error) {
      await this.purgeQuietly(`${versionPrefix}/`);
      throw error;
    }

    // Phase two — the metadata row. A rejection here does not prove the row
    // was rolled back, so cleanup waits for reconciliation. The attach
    // callback is the one rejection that is unambiguous: it aborts the
    // transaction from inside, so nothing this transaction wrote committed.
    let result: SkillPackageVersionMetadata;
    let attachRejected = false;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        // Serialise with a failed finalize reclaiming an installation it
        // created: both hold this subject lock, so the installation check
        // below cannot race the reclaim's guarded delete (#1908).
        await lockSubject(tx, `skill-installation:${input.installationId}`);
        await this.requireMutableInstallation(input.workspaceId, input.installationId, tx);
        const lockKey = `skill-version:${input.installationId}:${digest}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        const existing = await tx.skillPackageVersion.findFirst({
          where: { installationId: input.installationId, digest },
          select: VERSION_METADATA_SELECT,
        });
        let row: SkillPackageVersionMetadata;
        if (existing !== null) {
          if (!sameSkillManifest(existing.manifest, sorted)) throw new SkillStorageCorruptError();
          row = existing;
        } else {
          row = await tx.skillPackageVersion.create({
            data: {
              id: versionId,
              installationId: input.installationId,
              digest,
              invocation: invocationMetadata(source.get('SKILL.md')),
              manifest: sorted as unknown as Prisma.InputJsonValue,
              provenance: input.provenance as unknown as Prisma.InputJsonValue,
              objectPointers: { entries: pointers } as unknown as Prisma.InputJsonValue,
            },
            select: VERSION_METADATA_SELECT,
          });
        }
        if (input.attach !== undefined) {
          try {
            await input.attach(tx, row, existing === null);
          } catch (attachError) {
            attachRejected = true;
            throw attachError;
          }
        }
        return row;
      });
    } catch (error) {
      if (attachRejected) {
        // The callback threw before the transaction returned, so PostgreSQL
        // rolled it back: a row created here is gone and this call's fresh
        // candidate prefix is unreferenced. An existing row belongs to
        // another handle and was never touched.
        await this.purgeQuietly(`${versionPrefix}/`);
        throw error;
      }
      const reconciled = await this.reconcileVersion(input.installationId, digest, versionId, sorted);
      if (reconciled.status === 'committed') return reconciled.version;
      if (reconciled.status === 'absent') await this.purgeQuietly(`${versionPrefix}/`);
      // 'unresolved': a commit may own this prefix, so leave its objects alone.
      throw error;
    }
    if (result.id !== versionId) {
      // An overlapping retry or a repeat already stored this version: keep its
      // row and purge the candidate objects this call just wrote.
      await this.purgeQuietly(`${versionPrefix}/`);
    }
    return result;
  }

  /**
   * Re-read the generated version id after a rejected transaction under the
   * same advisory lock the transaction held. A matching row proves the commit
   * landed and the prefix is referenced; no row proves the prefix is
   * unreferenced; a query failure or mismatched row is unresolved, so the
   * caller must not purge anything.
   */
  private async reconcileVersion(
    installationId: string,
    digest: string,
    versionId: string,
    manifest: readonly SkillFileDescriptor[],
  ): Promise<VersionReconciliation> {
    try {
      return await this.prisma.$transaction(async (tx): Promise<VersionReconciliation> => {
        const lockKey = `skill-version:${installationId}:${digest}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        const own = await tx.skillPackageVersion.findUnique({
          where: { id: versionId },
          select: VERSION_METADATA_SELECT,
        });
        if (own === null) return { status: 'absent' };
        if (own.installationId !== installationId || !sameSkillManifest(own.manifest, manifest)) {
          return { status: 'unresolved' };
        }
        return { status: 'committed', version: own };
      });
    } catch {
      return { status: 'unresolved' };
    }
  }

  /**
   * Internal reader by installation, version and exact manifest path.
   *
   * Absent version rows, a version belonging to another installation, absent
   * manifest paths and absent objects or object versions all raise
   * {@link SkillStorageMissingError} with the same fixed message. Built-in
   * installations raise {@link SkillStorageTargetError}; a malformed manifest
   * or pointer map, a pointer key outside this version's own prefix, and a
   * length or SHA-256 mismatch raise {@link SkillStorageCorruptError}. The
   * recorded object version id is always passed to storage, so a later write
   * at the same key cannot substitute the bytes.
   */
  async readFile(installationId: string, versionId: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!skillStorageSegment(installationId) || !skillStorageSegment(versionId)) {
      throw new SkillStorageTargetError();
    }
    const version = await this.prisma.skillPackageVersion.findUnique({ where: { id: versionId } });
    if (version === null) throw new SkillStorageMissingError();
    if (version.installationId !== installationId) throw new SkillStorageMissingError();
    const workspaceId = await this.workspaceIdForRead(installationId);

    const manifest = readSkillManifest(version.manifest);
    const descriptor = manifest.find((file) => file.path === path);
    if (descriptor === undefined) throw new SkillStorageMissingError();
    const pointers = readSkillObjectPointers(version.objectPointers);
    const pointer = pointers.get(descriptor.path);
    if (pointer === undefined) throw new SkillStorageCorruptError();
    const expectedPrefix = `${skillVersionPrefix(workspaceId, installationId, versionId)}/`;
    if (!pointer.key.startsWith(expectedPrefix)) throw new SkillStorageCorruptError();

    let bytes: Uint8Array;
    try {
      bytes = await this.storage.getObjectBytes(pointer.key, pointer.versionId, signal);
    } catch (error) {
      if (isMissingObjectError(error)) throw new SkillStorageMissingError();
      throw error;
    }
    if (bytes.length !== descriptor.size) throw new SkillStorageCorruptError();
    if (sha256Hex(bytes) !== descriptor.sha256) throw new SkillStorageCorruptError();
    return bytes;
  }

  /**
   * Purge one staging upload prefix
   * (`workspaces/{workspaceId}/skills/staging/{uploadId}/`). Only the staging
   * prefix is ever purged here — never a `versions/` prefix — so live versions
   * and rollback history are untouched. Identifiers are validated as single
   * safe key segments first, and the trailing `/` keeps the id boundary: a
   * shorter id or an id that merely shares its prefix can never purge this
   * upload's objects.
   */
  async discardStaging(workspaceId: string, installationId: string, uploadId: string): Promise<void> {
    if (!skillStorageSegment(workspaceId) || !skillStorageSegment(installationId) || !skillStorageSegment(uploadId)) {
      throw new SkillStorageTargetError();
    }
    await this.storage.purgePrefix(`${skillStagingPrefix(workspaceId, uploadId)}/`);
  }

  /** Only after the database commits removal. An installation ID is never reused. */
  discardRemovedVersions(workspaceId: string, installationId: string) {
    return this.purgeQuietly(`${skillVersionsPrefix(workspaceId, installationId)}/`);
  }

  /**
   * Require an installation that exists in `workspaceId` and may hold private
   * bytes: a missing installation, a built-in target (no tenant) or an
   * installation owned by another workspace is {@link SkillStorageTargetError}.
   */
  private async requireMutableInstallation(
    workspaceId: string,
    installationId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const installation = await db.skillInstallation.findUnique({
      where: { id: installationId },
      select: { targetKind: true, workspaceId: true },
    });
    if (installation === null) throw new SkillStorageTargetError();
    if (installation.targetKind === 'built-in') throw new SkillStorageTargetError();
    if (installation.workspaceId !== workspaceId) throw new SkillStorageTargetError();
  }

  /**
   * Resolve the owning workspace of an installation for a read: a missing
   * installation is {@link SkillStorageMissingError}, a built-in one or one
   * without a tenant is {@link SkillStorageTargetError}.
   */
  private async workspaceIdForRead(installationId: string): Promise<string> {
    const installation = await this.prisma.skillInstallation.findUnique({
      where: { id: installationId },
      select: { targetKind: true, workspaceId: true },
    });
    if (installation === null) throw new SkillStorageMissingError();
    if (installation.targetKind === 'built-in') throw new SkillStorageTargetError();
    if (installation.workspaceId === null) throw new SkillStorageTargetError();
    return installation.workspaceId;
  }

  /** Best-effort cleanup of unreferenced versions. Never mask a transaction outcome. */
  private async purgeQuietly(keyPrefix: string): Promise<void> {
    try {
      await this.storage.purgePrefix(keyPrefix);
    } catch {
      // Workspace teardown can still reclaim these objects.
    }
  }
}
