import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { systemScope } from '../src/permissions/access-scope.js';
import { SkillBuiltInCatalog } from '../src/skill-packages/skill-built-in-catalog.service.js';
import { SkillPackageFilesService } from '../src/skill-packages/skill-package-files.service.js';
import { SkillPackageResolver } from '../src/skill-packages/skill-package-resolver.service.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { planSkillReview } from '../src/skill-packages/skill-review.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

export const objective = 'Add a project status filter';
const workspaceId = 'ws';
export const projectId = 'project';

function copy(name: SkillTaskRole | 'shared') {
  const taskRoles: SkillTaskRole[] = name === 'shared' ? ['handoff-frontend', 'handoff-ui'] : [name];
  const docs = name === 'documentation';
  const root = docs ? 'fixtures/skills/release-notes/v1/release-notes' : '../src/skill-packages/built-in/' + name;
  const checklist = docs ? 'references/release-checklist.md' : 'references/checklist.md';
  const template = docs ? 'templates/release-note.md' : 'assets/brief.md';
  const id = 'purpose-' + name;
  const project = !docs && name !== 'handoff-backend';
  const markers = ['ROOT', 'CHECK', 'TEMPLATE'].map(kind => 'MATRIX_' + name + '_' + kind);
  const shared = [
    '---\nname: purpose-shared\ndescription: Check client interactions.\n---\n[checks](references/checklist.md) [brief](assets/brief.md)',
    'Check that clearing the selection restores the list.', 'Describe the selected and cleared states.',
  ];
  const files = ['SKILL.md', checklist, template].map((path, i) => {
    const source = name === 'shared' ? shared[i] : readFileSync(join(import.meta.dirname, root, path), 'utf8');
    // Keep only Markdown and omit the release fixture's reference to its formatter.
    const text = source.replace(/^5\. Run .*scripts\/format\.py.*$/m, '');
    const bytes = Buffer.from(text.replace(/^name: .+$/m, 'name: ' + id) + '\n' + markers[i] + '\n');
    return { path, bytes };
  });
  const tree = validateSkillTree(files);
  if (!tree.ok) throw new Error(tree.reason);
  return { name, id, taskRoles, project, files, markers, digest: tree.manifest.digest, manifest: tree.manifest.files };
}

export const copies = [...SKILL_TASK_ROLES.map(copy), copy('shared')];
export const eligible = (role: SkillTaskRole) => copies.filter(c => c.taskRoles.includes(role));

export function expectMarkers(text: string, markers: string[]) {
  expect((text.match(/MATRIX_[a-z-]+_[A-Z]+/g) ?? []).sort()).toEqual([...markers].sort());
}

// Unit tests supply reviewed rows and local bytes. The import suite also checks real keys and audience scopes.
export async function purposePackages() {
  const rows = await Promise.all(copies.map(async ({ id, taskRoles, project, digest, manifest, files }, index) => {
    const raw = new Map(files.map(file => [file.path, file.bytes]));
    const preflight = await runSkillPreflight({ manifest, digest, readFile: path => raw.get(path)! });
    expect(preflight.blocked, id).toBe(false);
    const { planned } = planSkillReview(manifest.map(file => raw.get(file.path)!));
    const activeVersionId = id + '-v1';
    const review = {
      versionId: activeVersionId, actorId: 'reviewer', status: 'passed', digest, policyVersion, runCount: 1,
      failureCode: null, dueAt: null, preflight, findings: [],
      coverage: { complete: true, passiveImages: [], planned, reviewed: planned },
    };
    return {
      id, workspaceId, name: id, enabled: true, taskRoles, ownerId: null, projectId: project ? projectId : null,
      targetKind: project ? 'project' : 'workspace', activeVersionId, activatedAt: new Date(1000 + index),
      activeVersion: { id: activeVersionId, manifest, digest, reviewAttempts: [review],
        invocation: { explicitOnly: false, description: id } },
    };
  }));
  const db = {
    project: { findUnique: async () => ({ id: projectId, workspaceId, restricted: false }) },
    skillInstallation: { findMany: async ({ where }: { where: { id?: string } }) => rows.filter(r => !where.id || r.id === where.id) },
  };
  const permissions = { scopeFor: async () => systemScope(workspaceId), audienceScope: async () => systemScope(workspaceId) };
  const policy = new SkillPolicyService(db as never, permissions as never, { requireRole: vi.fn() } as never);
  const catalog = new SkillBuiltInCatalog(policy);
  const readFile = vi.fn(async (id: string, version: string, path: string) => {
    const entry = copies.find(c => c.id === id && version === c.id + '-v1')!;
    return entry.files.find(f => f.path === path)!.bytes;
  });
  const storage = { readFile } as never;
  const packages = new SkillPackageResolver(db as never, policy, permissions as never,
    { isCurrent: async () => true } as never, catalog, storage);
  const evidence = (role: SkillTaskRole) => eligible(role).map(({ id }) => {
    const row = rows.find(r => r.id === id)!;
    return { installationId: id, activeVersionId: row.activeVersionId, activatedAt: row.activatedAt.toISOString(),
      taskRole: role, projectId: row.projectId };
  });
  return { packages, packageFiles: new SkillPackageFilesService(packages, catalog, storage), permissions, readFile, evidence };
}
