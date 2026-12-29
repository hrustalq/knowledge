import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { SkillBuiltInCatalog } from '../src/skill-packages/skill-built-in-catalog.service.js';
import { parseSkillManifest } from '../src/skill-packages/skill-manifest.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { runSkillPreflight } from '../src/skill-packages/skill-preflight.js';
import { SkillStorageCorruptError, SkillStorageMissingError } from '../src/skill-packages/skill-storage.js';
import { skillTreeDigest, validateSkillTree } from '../src/skill-packages/skill-tree.js';

vi.mock('node:fs/promises', { spy: true });

const installationId = '30d3afe6-c928-4d43-a25e-f8776b0b7a89';
const versionId = 'c8bc7c87-d345-89ec-86c9-de35eafae860';
const digest = 'c8bc7c87d34599ecd6c9de35eafae8602f3e9a4eccdf9a600eab7e4cff602e94';
const verification = {
  'handoff-backend': 'server tests',
  'handoff-frontend': 'integration tests',
  'handoff-ui': 'screen reader',
};
const handoffs = Object.keys(verification);
const principal: Principal = {
  userId: 'writer', email: 'writer@example.test', displayName: 'Writer', avatarUrl: null,
  locale: 'en', mode: 'session', isAdmin: false,
};

function workspace(workspaceId = 'member', user = principal) {
  const access = {
    requireRole: async (_user: Principal, id: string, _role: string, _write: boolean, options: { allowGuest: boolean }) => {
      if (id === 'foreign' || (id === 'guest' && !options.allowGuest)) throw new ForbiddenException();
    },
  };
  const permissions = { scopeFor: async () => ({ guest: workspaceId === 'guest', bypass: false }) };
  const policy = new SkillPolicyService({} as never, permissions as never, access as never);
  return new SkillBuiltInCatalog(policy).forWorkspace(user, { workspaceId });
}

function packageFiles(name = 'release-notes') {
  const root = join(import.meta.dirname, '../src/skill-packages/built-in', name);
  return readdirSync(root, { recursive: true }).flatMap(path => {
    const file = join(root, path);
    const stat = lstatSync(file);
    if (stat.isDirectory()) return [];
    expect(stat.isFile()).toBe(true);
    return [{ path, bytes: readFileSync(file), executable: (stat.mode & 0o111) !== 0 }];
  });
}

function tree(entries: ReturnType<typeof packageFiles>) {
  const result = validateSkillTree(entries);
  if (!result.ok) throw new Error(result.reason);
  return result.manifest;
}

describe('release-owned skill catalog (#1918)', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('discovers only release metadata without reading files and isolates returned values', async () => {
    const member = workspace();
    const entries = await member.list();
    const [entry] = entries;
    expect(entries.map(e => e.name)).toEqual(['release-notes', ...handoffs, 'document-to-task']);
    expect(new Set(entries.flatMap(e => [e.installationId, e.activeVersionId])).size).toBe(entries.length * 2);
    expect(entry).toEqual({
      installationId, activeVersionId: versionId, activeDigest: digest, name: 'release-notes',
      target: { kind: 'built-in' }, taskRoles: ['documentation'], enabled: true, activatedAt: null,
      provenance: { source: 'bundled', revision: 'catalog-1', locator: null, root: null, fetchedAt: null },
      invocation: { description: expect.any(String), explicitOnly: false, trigger: 'release notes' },
      files: expect.any(Array),
    });
    const original = structuredClone(entries);
    entry.taskRoles.push('handoff-ui');
    entry.files[0].path = 'unlisted';
    entry.provenance.source = 'manual';
    expect(await workspace('guest').list()).toEqual(original);
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each(['release-notes', ...handoffs, 'document-to-task'])('pins and validates the complete %s tree for members and guests', async name => {
    const member = workspace();
    const entry = (await member.list()).find(e => e.name === name)!;
    const { installationId, activeVersionId: versionId, activeDigest: digest } = entry;
    const entries = packageFiles(name);
    expect(tree(entries)).toEqual({ files: entry.files, digest });
    expect(skillTreeDigest(entry.files)).toBe(digest);
    const readFile = (path: string) => member.readFile(installationId, versionId, path);
    for (const { path, bytes } of entries) {
      const first = await readFile(path);
      expect(first).toEqual(bytes);
      first.fill(0);
      expect(await workspace('guest').readFile(installationId, versionId, path)).toEqual(bytes);
    }
    const parsed = parseSkillManifest({ rootName: entry.name, bytes: await readFile('SKILL.md') });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.manifest.metadata.name).toBe(entry.name);
    expect(entry.invocation).toMatchObject({
      description: parsed.manifest.metadata.description, explicitOnly: parsed.manifest.explicitOnly,
    });
    const template = name === 'release-notes' ? 'templates/release-notes.md' : 'assets/brief.md';
    for (const path of ['references/checklist.md', template]) {
      expect(parsed.manifest.body).toContain(`](${path})`);
    }
    const report = await runSkillPreflight({ manifest: entry.files, digest, readFile });
    expect(report).toMatchObject({ complete: true, blocked: false, digest });
    expect(report.entries).toHaveLength(3);
  });

  it.each(Object.entries(verification))('bundles a read-only brief with checks for %s', async (role, check) => {
    const member = workspace();
    const entry = (await member.list()).find(e => e.name === role)!;
    expect(entry.taskRoles).toEqual([role]);
    expect(entry.files.map(f => [f.path, f.executable])).toEqual([
      ['SKILL.md', false], ['assets/brief.md', false], ['references/checklist.md', false],
    ]);
    const brief = Buffer.from(await member.readFile(entry.installationId, entry.activeVersionId, 'assets/brief.md')).toString();
    expect(brief).toContain('Add a project status filter');
    expect(brief).toContain('unknown');
    expect(brief.split('## Verification')[1]).toContain(check);
    expect(brief.match(/^## .+$/gm)).toEqual([
      '## Goal', '## Constraints', '## Verified sources', '## Dependencies', '## Open questions',
      '## Acceptance criteria', '## Verification',
    ]);
  });

  it('detects malformed frontmatter and rejects changed bytes even at the same length', async () => {
    const entries = packageFiles();
    const bytes = entries.find(file => file.path === 'SKILL.md')!.bytes;
    bytes[0] = 0;
    expect(parseSkillManifest({ rootName: 'release-notes', bytes }).ok).toBe(false);
    expect(tree(entries).digest).not.toBe(digest);
    vi.mocked(fs.readFile).mockResolvedValueOnce(bytes);
    await expect(workspace().readFile(installationId, versionId, 'SKILL.md')).rejects.toThrow(SkillStorageCorruptError);
  });

  it.each(['references/checklist.md', 'templates/release-notes.md'])('blocks a missing %s even after repinning', async path => {
    const entries = packageFiles().filter(file => file.path !== path);
    const shortened = tree(entries);
    const report = await runSkillPreflight({
      manifest: shortened.files, digest: shortened.digest,
      readFile: name => entries.find(file => file.path === name)?.bytes ?? null,
    });
    expect(report.blocked).toBe(true);
    expect(report.entries[0].findings).toContainEqual(expect.objectContaining({ rule: 'missing-local-dependency' }));
  });

  it('reports a missing bundled asset like a missing stored object', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(Object.assign(new Error('missing asset'), { code: 'ENOENT' }));
    await expect(workspace().readFile(installationId, versionId, 'references/checklist.md')).rejects.toThrow(SkillStorageMissingError);
  });

  it('hides discovery and bytes from nonmembers and keys pinned elsewhere', async () => {
    const pinned = { ...principal, apiKey: { id: 'key', scope: 'read' as const, workspaceId: 'guest' } };
    for (const reader of [workspace('foreign'), workspace('member', pinned)]) {
      expect(await reader.list()).toEqual([]);
      await expect(reader.readFile(installationId, versionId, 'SKILL.md')).rejects.toThrow(SkillStorageMissingError);
    }
  });

  it('refuses aliases, foreign pins and unlisted paths before any filesystem lookup', async () => {
    const { readFile } = workspace();
    await expect(readFile('release-notes', versionId, 'SKILL.md')).rejects.toThrow(SkillStorageMissingError);
    await expect(readFile(versionId, installationId, 'SKILL.md')).rejects.toThrow(SkillStorageMissingError);
    await expect(readFile(installationId, installationId, 'SKILL.md')).rejects.toThrow(SkillStorageMissingError);
    for (const path of ['skill.md', '/SKILL.md', './SKILL.md', 'references/../SKILL.md', '../other/SKILL.md',
      'references\\checklist.md', 'references/%2e%2e/SKILL.md', 'scripts/format.py', 'SKILL.md\0', 'constructor']) {
      await expect(readFile(installationId, versionId, path)).rejects.toThrow(SkillStorageMissingError);
    }
    expect(fs.readFile).not.toHaveBeenCalled();
  });
});
