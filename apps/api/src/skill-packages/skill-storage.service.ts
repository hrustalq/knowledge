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
// No method returns a key, version id or tenant id in an error message. The
// public surface is exactly stageFiles, storeVersion, readFile and
// discardStaging; the module wiring for skill packages arrives with #1908/#1916.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma, SkillPackageVersion } from '@prisma/client';
import type { SkillFileDescriptor, SkillProvenance } from '@knowledge/contracts/ai/skills';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { skillTreeDigest } from './skill-tree.js';
import {
  isSkillFileDescriptor,
  isSkillManifestPath,
  isSkillObjectPointer,
  readSkillManifest,
  readSkillObjectPointers,
  sameSkillManifest,
  sha256Hex,
  skillObjectKey,
  skillStagingPrefix,
  skillStorageSegment,
  skillVersionPrefix,
  sortSkillManifest,
  SkillStorageCorruptError,
  SkillStorageMissingError,
  SkillStorageTargetError,
  type SkillObjectPointer,
} from './skill-storage.js';

/** Whether a storage client error means the object or object version is absent. */
function isMissingObjectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (candidate.name === 'NoSuchKey' || candidate.name === 'NoSuchVersion' || candidate.name === 'NotFound') return true;
  return candidate.$metadata?.httpStatusCode === 404;
}

@Injectable()
export class SkillStorageService {
  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Put every file of one upload under its staging prefix
   * (`workspaces/{workspaceId}/skills/staging/{installationId}/{uploadId}`).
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

    const prefix = skillStagingPrefix(workspaceId, installationId, uploadId);
    for (const file of files) {
      await this.storage.putObjectBytesVersioned(skillObjectKey(prefix, file.path), file.bytes, file.mediaType);
    }
  }

  /**
   * Persist one immutable version (metadata + private versioned objects) for a
   * validated manifest.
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
   * different manifest is {@link SkillStorageCorruptError}. Any failure after
   * objects were written purges this call's own prefix before rethrowing, so a
   * failure never leaves a row pointing at missing objects. Never UPDATEs a
   * version row (the #1904 trigger refuses it).
   */
  async storeVersion(input: {
    workspaceId: string;
    installationId: string;
    manifest: readonly SkillFileDescriptor[];
    provenance: SkillProvenance;
    bytesByPath: ReadonlyMap<string, Uint8Array>;
  }): Promise<SkillPackageVersion> {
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
    const pointers: Record<string, SkillObjectPointer> = {};
    let result: SkillPackageVersion;
    try {
      for (const file of files) {
        const key = skillObjectKey(versionPrefix, file.descriptor.path);
        const objectVersionId = await this.storage.putObjectBytesVersioned(
          key,
          file.bytes,
          file.descriptor.mediaType,
        );
        pointers[file.descriptor.path] = { key, versionId: objectVersionId };
      }
      result = await this.prisma.$transaction(async (tx) => {
        const lockKey = `skill-version:${input.installationId}:${digest}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        const existing = await tx.skillPackageVersion.findFirst({
          where: { installationId: input.installationId, digest },
        });
        if (existing !== null) {
          if (!sameSkillManifest(existing.manifest, sorted)) throw new SkillStorageCorruptError();
          return existing;
        }
        return tx.skillPackageVersion.create({
          data: {
            id: versionId,
            installationId: input.installationId,
            digest,
            manifest: sorted as unknown as Prisma.InputJsonValue,
            provenance: input.provenance as unknown as Prisma.InputJsonValue,
            objectPointers: pointers as unknown as Prisma.InputJsonValue,
          },
        });
      });
    } catch (error) {
      await this.purgeQuietly(versionPrefix);
      throw error;
    }
    if (result.id !== versionId) {
      // An overlapping retry or a repeat already stored this version: keep its
      // row and purge the candidate objects this call just wrote.
      await this.purgeQuietly(versionPrefix);
    }
    return result;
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
  async readFile(installationId: string, versionId: string, path: string): Promise<Uint8Array> {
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
    if (!Object.hasOwn(pointers, descriptor.path)) throw new SkillStorageCorruptError();
    const pointer = pointers[descriptor.path];
    if (!isSkillObjectPointer(pointer)) throw new SkillStorageCorruptError();
    const expectedPrefix = `${skillVersionPrefix(workspaceId, installationId, versionId)}/`;
    if (!pointer.key.startsWith(expectedPrefix)) throw new SkillStorageCorruptError();

    let bytes: Uint8Array;
    try {
      bytes = await this.storage.getObjectBytes(pointer.key, pointer.versionId);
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
   * (`workspaces/{workspaceId}/skills/staging/{installationId}/{uploadId}`).
   * Only the staging prefix is ever purged here — never a `versions/` prefix —
   * so live versions and rollback history are untouched. Identifiers are
   * validated as single safe key segments first.
   */
  async discardStaging(workspaceId: string, installationId: string, uploadId: string): Promise<void> {
    if (!skillStorageSegment(workspaceId) || !skillStorageSegment(installationId) || !skillStorageSegment(uploadId)) {
      throw new SkillStorageTargetError();
    }
    await this.storage.purgePrefix(skillStagingPrefix(workspaceId, installationId, uploadId));
  }

  /**
   * Require an installation that exists in `workspaceId` and may hold private
   * bytes: a missing installation, a built-in target (no tenant) or an
   * installation owned by another workspace is {@link SkillStorageTargetError}.
   */
  private async requireMutableInstallation(workspaceId: string, installationId: string): Promise<void> {
    const installation = await this.prisma.skillInstallation.findUnique({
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

  /**
   * Best-effort purge of a candidate version prefix this call created. A
   * failed cleanup leaves only unreferenced objects under a fresh random
   * prefix; the durable row is the source of truth, so the swallow must never
   * mask the original failure or fail an idempotent retry.
   */
  private async purgeQuietly(prefix: string): Promise<void> {
    try {
      await this.storage.purgePrefix(prefix);
    } catch {
      // Unreferenced candidate objects; nothing points at them.
    }
  }
}
