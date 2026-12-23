import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { SkillFileDescriptor, SkillInstallationSummary, SkillProvenance } from '@knowledge/contracts/ai/skills';
import type { Principal } from '../auth/principal.js';
import type { SkillPolicyContext } from './skill-policy.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { normalizeSkillTaskRoles } from './skill-roles.js';
import { sha256Hex, SkillStorageCorruptError, SkillStorageMissingError } from './skill-storage.js';
import { classifySkillFilePath, mediaTypeForSkillPath, skillTreeDigest } from './skill-tree.js';

interface BuiltInSkill extends SkillInstallationSummary {
  activeVersionId: string;
  activeDigest: string;
  provenance: SkillProvenance;
  files: SkillFileDescriptor[];
}

function markdown(path: string, size: number, sha256: string): SkillFileDescriptor {
  return { path, kind: classifySkillFilePath(path), mediaType: mediaTypeForSkillPath(path), size, sha256, executable: false };
}

// Release metadata only. The release tests check these pins against the entire package on disk.
const files = [
  markdown('SKILL.md', 1267, '3b431e3b962d8d47043ad7b48605b5bb3a984ce30e75f27f5c525e1ee2bf45f8'),
  markdown('references/checklist.md', 677, '362086ed81e4880dc1b8e0cb7f5c55d4cf5621a0dd5daf4408516faf40d4cabc'),
  markdown('templates/release-notes.md', 583, 'b603dfb2607437b6e0d26d666658df307f9c272a4fecfe8219bbde68b2d93b5e'),
];
const digest = skillTreeDigest(files);
const roles = normalizeSkillTaskRoles(['documentation']);
if (!roles.ok) throw new Error(roles.reason);

const catalog: BuiltInSkill[] = [{
  installationId: '30d3afe6-c928-4d43-a25e-f8776b0b7a89',
  name: 'release-notes',
  invocation: {
    description: 'Draft release notes from a confirmed set of changes, with upgrade steps and checks for affected readers.',
    explicitOnly: false, trigger: 'release notes',
  },
  target: { kind: 'built-in' },
  taskRoles: roles.taskRoles,
  enabled: true,
  activatedAt: null,
  activeDigest: digest,
  // Publication pin, independent of the digest. Mint a fresh UUID on every
  // catalog change, including republishing old bytes. Releases have no activation timestamp.
  activeVersionId: 'c8bc7c87-d345-89ec-86c9-de35eafae860',
  provenance: { source: 'bundled', revision: 'catalog-1', locator: null, root: null, fetchedAt: null },
  files,
}];

@Injectable()
export class SkillBuiltInCatalog {
  constructor(private readonly policy: SkillPolicyService) {}

  /** Bind the same exact-file interface as SkillStorageService. Recheck access on every operation. */
  forWorkspace(principal: Principal, context: SkillPolicyContext) {
    const allowed = async (action: 'discover' | 'read-file') =>
      (await this.policy.decide(principal, action, { kind: 'built-in' }, context)).allowed;

    return {
      async list(): Promise<BuiltInSkill[]> {
        if (!await allowed('discover')) return [];
        return structuredClone(catalog);
      },
      async readFile(installationId: string, versionId: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
        if (!await allowed('read-file')) throw new SkillStorageMissingError();
        const skill = catalog.find(entry => entry.installationId === installationId && entry.activeVersionId === versionId);
        const file = skill?.files.find(entry => entry.path === path);
        if (!skill || !file) throw new SkillStorageMissingError();

        // Only release-owned paths reach the filesystem. Each read returns fresh bytes.
        const bytes = await readFile(join(import.meta.dirname, 'built-in', skill.name, file.path), { signal }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new SkillStorageMissingError();
          throw error;
        });
        if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) throw new SkillStorageCorruptError();
        return bytes;
      },
    };
  }
}
