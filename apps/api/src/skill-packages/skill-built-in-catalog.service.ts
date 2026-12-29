import { BOARD_SKILL_ID } from '@knowledge/contracts/identity';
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
// Mint a fresh version UUID for each publication, even when republishing old bytes.
const releases = [
  {
    name: 'release-notes', role: 'documentation',
    installationId: '30d3afe6-c928-4d43-a25e-f8776b0b7a89',
    activeVersionId: 'c8bc7c87-d345-89ec-86c9-de35eafae860',
    invocation: {
      description: 'Draft release notes from a confirmed set of changes, with upgrade steps and checks for affected readers.',
      explicitOnly: false, trigger: 'release notes',
    },
    files: [
      markdown('SKILL.md', 1267, '3b431e3b962d8d47043ad7b48605b5bb3a984ce30e75f27f5c525e1ee2bf45f8'),
      markdown('references/checklist.md', 677, '362086ed81e4880dc1b8e0cb7f5c55d4cf5621a0dd5daf4408516faf40d4cabc'),
      markdown('templates/release-notes.md', 583, 'b603dfb2607437b6e0d26d666658df307f9c272a4fecfe8219bbde68b2d93b5e'),
    ],
  },
  {
    name: 'handoff-backend', role: 'handoff-backend',
    installationId: 'b4f368cb-6082-460f-ab1b-5b64986dfa1e',
    activeVersionId: '5b3846c9-0cf6-4e2f-863c-8c82d37576cb',
    invocation: {
      explicitOnly: false, description: 'Prepare a backend implementation brief covering server behavior, access rules and compatibility tests.',
    },
    files: [
      markdown('SKILL.md', 783, '25d47f7abc979ece489ded723c0bf8279da5a79b0d892762c2e8f2bacca9db16'),
      markdown('assets/brief.md', 1243, '451fc09f5930101e101b1d49c09e41c68b0b24315780d3a4fb4dfbb95847bb09'),
      markdown('references/checklist.md', 380, '38eb59a064ebef335e6197f35453e47e194d9cb0b181e69d0812e39a4ccf9e5a'),
    ],
  },
  {
    name: 'handoff-frontend', role: 'handoff-frontend',
    installationId: '63bba69c-b1a7-4587-bd8f-b5e68a1c6047',
    activeVersionId: 'e74a5bb8-d980-47f6-9d16-fe915dd80b07',
    invocation: {
      explicitOnly: false, description: 'Prepare a frontend implementation brief connecting the client contract to state, navigation and integration tests.',
    },
    files: [
      markdown('SKILL.md', 748, '8f4d134d30608144af9c3d0bdefe0af6e9da0ac72f4c19f36434a49b6c23a6fa'),
      markdown('assets/brief.md', 1363, '1e91115180d639cb5e43182b184a7030bed3fdeed8aed96d25f1cd8d1a0fe6ea'),
      markdown('references/checklist.md', 343, '6c34586572e714bd83ce8633b6a2df5cefd96803595e93988c57b941b42caa2b'),
    ],
  },
  {
    name: 'handoff-ui', role: 'handoff-ui',
    installationId: 'f9620486-57ae-4594-b113-192abe4f24c7',
    activeVersionId: '3bea2829-e044-447e-989f-3c0426d1135d',
    invocation: {
      explicitOnly: false, description: 'Prepare a UI implementation brief covering layout, interaction, accessibility and visual checks.',
    },
    files: [
      markdown('SKILL.md', 689, '567263584849799e4eeffb9717067a1f3faae0db4f7cb90335488fd1422de66f'),
      markdown('assets/brief.md', 1331, '594a13f9c390989117c3f4c7d847a297ae8242ddf32f7e861cb0730dc135ea37'),
      markdown('references/checklist.md', 442, 'de9c507535380bb8854d591a150efc2b1b5fdb14b8520d0b7e6d560c47750b1f'),
    ],
  },
  {
    name: 'document-to-task', role: 'documentation',
    installationId: BOARD_SKILL_ID,
    activeVersionId: '33f4f43d-f814-4b36-a25b-01fdaa8fcbb0',
    invocation: {
      explicitOnly: true, description: 'Turn a project document into a reviewable board task with acceptance checks and optional subtasks.',
    },
    files: [
      markdown('SKILL.md', 1104, '670393b9a40c935a0d620631295b0519d9af08bd8d58b83c4eb589746324f561'),
      markdown('assets/brief.md', 366, '220a5426ea1a020b787efbf267ad09d4f8d5d06fcd7a8960521bb1beb9d9d0c7'),
      markdown('references/checklist.md', 248, '31a393339d27c31d07d6f18ffa647272b8d693fc0397fb7301d0a051908fced0'),
    ],
  },
];

const catalog: BuiltInSkill[] = releases.map(({ role, ...entry }) => {
  const roles = normalizeSkillTaskRoles([role]);
  if (!roles.ok) throw new Error(roles.reason);
  return {
    ...entry,
    target: { kind: 'built-in' },
    taskRoles: roles.taskRoles,
    enabled: true,
    activatedAt: null,
    activeDigest: skillTreeDigest(entry.files),
    provenance: { source: 'bundled', revision: 'catalog-1', locator: null, root: null, fetchedAt: null },
  };
});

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
