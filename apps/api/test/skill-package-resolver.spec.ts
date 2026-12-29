import * as fs from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiSkillsService } from '../src/ai/ai-skills.service.js';
import { selectTurnSkills } from '../src/ai/turn-skills.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { clampToAudience, systemScope, type AccessScope, type Audience } from '../src/permissions/access-scope.js';
import { SkillBuiltInCatalog } from '../src/skill-packages/skill-built-in-catalog.service.js';
import { SkillLibraryService } from '../src/skill-packages/skill-library.service.js';
import { SkillPackageFilesService } from '../src/skill-packages/skill-package-files.service.js';
import { SkillPackageResolver, type SkillPackageContext } from '../src/skill-packages/skill-package-resolver.service.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

vi.mock('node:fs/promises', { spy: true });

const workspaceId = 'workspace';
const projectId = 'restricted';
const principal = { ...DEV_PRINCIPAL, userId: 'owner' };
const context: SkillPackageContext = { principal, workspaceId, projectId, audience: { kind: 'private' } };
const run: SkillPackageContext = { ...context, audience: { kind: 'workspace' } };
const text = 'Original SKILL.md 📚';
const bytes = Buffer.from(text);
const tree = validateSkillTree([{ path: 'SKILL.md', bytes }]);
if (!tree.ok) throw new Error(tree.reason);
const { files: manifest, digest } = tree.manifest;
const preflight = await runSkillPreflight({ manifest, digest, readFile: async () => bytes });
const ranges = [{ manifestIndex: 0, start: 0, end: text.length }];
const review = {
  status: 'passed', actorId: 'reviewer', versionId: 'a', digest, policyVersion, runCount: 1, failureCode: null, dueAt: null,
  coverage: { complete: true, passiveImages: [], planned: ranges, reviewed: ranges }, preflight, findings: [],
};
const pin = { activeVersionId: 'a', activatedAt: new Date(1000).toISOString(), taskRole: 'documentation' } as const;

function setup() {
  const row = {
    id: 'stored', workspaceId, name: 'release-notes', projectId, targetKind: 'project', ownerId: null,
    activeVersionId: 'a', activatedAt: new Date(pin.activatedAt), taskRoles: ['documentation'], enabled: true,
    activeVersion: { id: 'a', digest, manifest, reviewAttempts: [{ ...review }] },
  };
  const document = { workspaceId, projectId, path: '/doc/', restrictedBy: [projectId] };
  const member = { ...systemScope(workspaceId), userId: principal.userId };
  const permissions = {
    scopeFor: async () => member,
    whoCanOpen: async () => new Set<string>(),
    audienceScope: (scope: AccessScope, audience: Audience) =>
      clampToAudience(scope, [projectId], new Set(audience.kind === 'document' ? document.restrictedBy : [])),
  };
  const prisma = {
    skillPackageVersion: { findUnique: vi.fn(async () => ({
      provenance: { source: 'github', locator: 'org/repo', revision: 'abc', objectPointers: 'internal' },
    })) },
    workspaceMember: { findMany: async () => [] },
    document: { findUnique: async () => document },
    project: { findUnique: async () => ({ id: projectId, workspaceId, restricted: true }) },
    skillInstallation: { findMany: vi.fn(async (_query: { cursor?: { id: string }; take: number }) => [row]) },
  };
  const policy = new SkillPolicyService(prisma as never, permissions as never, { requireRole: vi.fn() } as never);
  const storage = { readFile: vi.fn(async () => bytes) };
  const tokens = { isCurrent: vi.fn(async () => true) };
  const catalog = new SkillBuiltInCatalog(policy);
  const resolver = new SkillPackageResolver(prisma as never, policy, permissions as never, tokens as never,
    catalog, storage as never);
  const library = new SkillLibraryService(prisma as never, policy, tokens as never, {} as never,
    storage as never, resolver, catalog, {} as never);
  const files = new SkillPackageFilesService(resolver, catalog, storage as never);
  return { library, resolver, files, storage, row, document, tokens, findMany: prisma.skillInstallation.findMany };
}

afterEach(() => { vi.clearAllMocks(); });

describe('member library (#1932)', () => {
  const query = { workspaceId, projectId, taskRole: pin.taskRole, expand: 'files' as const };
  const preview = { ...query, ...pin };

  it('projects only reviewed active files and safe manifest labels', async () => {
    const { library, storage } = setup();
    storage.readFile.mockResolvedValueOnce(Buffer.from([
      '---', 'name: release-notes', 'description: Write notes', 'license: MIT',
      'compatibility: Git', 'allowed-tools: Read', '---', 'private instructions',
    ].join('\n')));
    const detail = await library.detail(principal, 'stored', query);
    expect(detail).toMatchObject({
      files: manifest, license: 'MIT', compatibility: 'Git', declaresTools: true,
      provenance: { source: 'github', locator: 'org/repo', revision: 'abc' },
    });
    expect(JSON.stringify(detail)).not.toMatch(/private instructions|objectPointers|versions|history|findings/);
    await expect(library.activePreview(principal, 'stored', 0, preview)).resolves.toMatchObject({ text, truncated: false });
  });

  it('uses the read-only catalog and requires an unstamped release pin', async () => {
    const { library, storage } = setup();
    const [builtIn] = (await library.list(principal, query)).installations;
    const id = builtIn!.installationId;
    const detail = await library.detail(principal, id, query);
    expect(detail.provenance?.source).toBe('bundled');
    const release = { ...query, activeVersionId: detail.activeVersionId! };
    await expect(library.activePreview(principal, id, 0, release)).resolves.toHaveProperty('file');
    await expect(library.activePreview(principal, id, 0, { ...release, activatedAt: pin.activatedAt }))
      .rejects.toMatchObject({ status: 409 });
    expect(storage.readFile).not.toHaveBeenCalled();
  });

  it('never reads candidates, stale pins, wrong roles, invalid indices or failed reviews', async () => {
    const { library, storage, row } = setup();
    for (const change of [{ activeVersionId: 'candidate' }, { activatedAt: undefined }, { activatedAt: 'stale' }]) {
      await expect(library.activePreview(principal, 'stored', 0, { ...preview, ...change })).rejects.toMatchObject({ status: 409 });
    }
    await expect(library.activePreview(principal, 'stored', -1, preview)).rejects.toMatchObject({ status: 404 });
    await expect(library.detail(principal, 'stored', { ...query, taskRole: 'handoff-ui' })).rejects.toMatchObject({ status: 404 });
    row.activeVersion.reviewAttempts = [];
    await expect(library.activePreview(principal, 'stored', 0, preview)).rejects.toMatchObject({ status: 404 });
    expect(storage.readFile).not.toHaveBeenCalled();
  });

  it('discards the preview on reactivation or loss of access during the read', async () => {
    const { library, storage, tokens, row } = setup();
    storage.readFile.mockImplementationOnce(async () => {
      row.activatedAt = new Date(2000);
      return bytes;
    });
    await expect(library.activePreview(principal, 'stored', 0, preview)).rejects.toMatchObject({ status: 409 });
    row.activatedAt = new Date(pin.activatedAt);
    tokens.isCurrent.mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(library.activePreview(principal, 'stored', 0, preview)).rejects.toMatchObject({ status: 404 });
  });
});

describe('package resolution (#1919)', () => {

  it('keeps equal names and filters metadata by one role before any body read', async () => {
    const { resolver, storage, row } = setup();
    row.taskRoles = ['handoff-ui'];
    const { installations: entries } = await resolver.discover(context);
    const named = entries.filter(e => e.name === 'release-notes');
    expect(named.map(e => e.target.kind)).toEqual(['built-in', 'project']);
    expect(new Set(entries.map(e => e.installationId)).size).toBe(entries.length);
    const ui = entries.find(e => e.name === 'handoff-ui');
    expect(await resolver.discover(context, { taskRole: 'handoff-ui' })).toEqual({ installations: [ui, named[1]] });
    const board = entries.find(e => e.name === 'document-to-task');
    expect(board).toMatchObject({ target: { kind: 'built-in' }, invocation: { explicitOnly: true } });
    expect(await resolver.discover(context, { taskRole: 'documentation' })).toEqual({ installations: [named[0], board] });
    expect(JSON.stringify(entries)).not.toMatch(/manifest|files|findings|preflight|instructions/);
    for (const entry of entries) {
      const mismatch = entry.taskRoles.includes('documentation') ? 'handoff-frontend' : 'documentation';
      for (const taskRole of [undefined, mismatch] as const) {
        await expect(resolver.load(context, entry.installationId, {
          activeVersionId: entry.activeVersionId!, activatedAt: entry.activatedAt, taskRole: taskRole!,
        })).rejects.toMatchObject({ status: 409 });
      }
    }
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(storage.readFile).not.toHaveBeenCalled();
  });

  it.each(['handoff-backend', 'handoff-frontend', 'handoff-ui'] as const)('offers only package reads for %s (#1940)', async taskRole => {
    const { resolver, files } = setup();
    const { installations } = await resolver.discover(context, { taskRole });
    expect(installations.map(e => e.name)).toEqual([taskRole]);
    const { installationId } = installations[0];
    const turn = await selectTurnSkills({
      resolver, files, context, taskRole, message: 'Add a project status filter', picks: [installationId], pins: [], legacy: [],
    });
    expect(turn.evidence).toMatchObject([{ installationId, taskRole }]);
    expect(turn.tools.map(t => t.function.name)).toEqual(['load_skill', 'list_skill_files', 'read_skill_file']);
    expect(turn.scriptTool()).toBeUndefined();
    for (const path of ['references/checklist.md', 'assets/brief.md']) {
      const read = await turn.execute('read_skill_file', { installationId, from: 'SKILL.md', path }, taskRole);
      expect(read.ok).toBe(true);
      expect(read.content).toContain('skill_file');
    }
  });

  it('loads the board draft skill and its references on an explicit documentation turn', async () => {
    const { resolver, files } = setup();
    const taskRole = 'documentation';
    const { installations } = await resolver.discover(context, { taskRole });
    const { installationId } = installations.find(entry => entry.name === 'document-to-task')!;
    const turn = await selectTurnSkills({
      resolver, files, context, taskRole, message: 'Draft board work', picks: [installationId], pins: [], legacy: [],
    });
    expect(turn.evidence).toMatchObject([{ installationId, taskRole }]);
    for (const path of ['references/checklist.md', 'assets/brief.md']) {
      const read = await turn.execute('read_skill_file', { installationId, from: 'SKILL.md', path }, taskRole);
      expect(read.ok).toBe(true);
    }
  });

  it('continues past 100 eligible results without counting wrong-role rows or reading bodies', async () => {
    const { resolver, row, findMany, storage } = setup();
    const rows = Array.from({ length: 101 }, (_, n) => ({
      ...row, id: String(n), taskRoles: n === 0 ? ['handoff-ui'] : row.taskRoles,
    }));
    findMany.mockImplementation(async ({ cursor, take }) => {
      const start = cursor ? Number(cursor.id) + 1 : 0;
      return rows.slice(start, start + take);
    });
    const first = await resolver.discover(context, pin);
    expect(first.installations).toHaveLength(100);
    expect(first.nextOffset).toBe(100);
    const last = await resolver.discover(context, pin, first.nextOffset);
    const stored = [...first.installations, ...last.installations].filter(item => item.target.kind === 'project');
    expect(stored.map(item => item.installationId)).toEqual(rows.slice(1).map(row => row.id));
    expect(last.nextOffset).toBeUndefined();
    expect(storage.readFile).not.toHaveBeenCalled();
  });

  it('clamps even admin access and recomputes the audience before each load', async () => {
    const { resolver, document, storage, tokens } = setup();
    const reply: SkillPackageContext = { ...run, audience: { kind: 'document', documentId: 'doc' } };
    expect(await resolver.detail(reply, 'stored')).toMatchObject({ installationId: 'stored' });
    expect(new Set((await resolver.discover(run)).installations.map(e => e.target.kind))).toEqual(new Set(['built-in']));
    await expect(resolver.load(run, 'stored', pin)).rejects.toMatchObject({ status: 404 });
    document.restrictedBy = [];
    await expect(resolver.load(reply, 'stored', pin)).rejects.toMatchObject({ status: 404 });
    document.workspaceId = 'elsewhere';
    expect(await resolver.discover(reply)).toEqual({ installations: [] });
    expect(await resolver.discover({ ...context, audience: null })).toEqual({ installations: [] });
    await expect(resolver.load({ ...context, audience: null }, 'stored', pin)).rejects.toMatchObject({ status: 404 });
    tokens.isCurrent.mockResolvedValue(false);
    await expect(resolver.load(context, 'stored', pin)).rejects.toMatchObject({ status: 404 });
    expect(storage.readFile).not.toHaveBeenCalled();
  });

  it('rejects stale evidence, changed roles, moved pointers and A → B → A without reading bytes', async () => {
    const { resolver, row, storage } = setup();
    const load = () => resolver.load(context, row.id, pin);
    expect(await resolver.detail(context, row.id)).toMatchObject({ activeVersionId: 'a' });
    const attempt = row.activeVersion.reviewAttempts[0];
    for (const patch of [{ policyVersion: 'stale' }, { versionId: 'b' }, { digest: 'bad' }, { findings: null }]) {
      Object.assign(attempt, patch);
      await expect(load()).rejects.toMatchObject({ status: 404 });
      Object.assign(attempt, review);
    }
    row.taskRoles = ['handoff-ui'];
    await expect(load()).rejects.toMatchObject({ status: 409 });
    row.taskRoles = ['documentation'];
    row.activeVersionId = row.activeVersion.id = attempt.versionId = 'b';
    await expect(load()).rejects.toMatchObject({ status: 409 });
    row.activeVersionId = row.activeVersion.id = attempt.versionId = 'a';
    row.activatedAt = new Date(2000);
    await expect(load()).rejects.toMatchObject({ status: 409 });
    expect(storage.readFile).not.toHaveBeenCalled();
    expect(await resolver.load(context, row.id, { ...pin, activatedAt: row.activatedAt.toISOString() })).toMatchObject({ text });
    expect(storage.readFile).toHaveBeenCalledExactlyOnceWith('stored', 'a', 'SKILL.md');
  });

  it('leaves unscoped workflow and mention picks and triggers on the legacy roster', async () => {
    const legacy = { id: 'legacy', name: 'release-notes', instructions: 'Legacy', triggers: ['publish'], projectId: null, blueprintId: null };
    const findMany = vi.fn(async () => [legacy]);
    const skills = new AiSkillsService({ aiSkill: { findMany } } as never, {} as never);
    expect(await skills.forTurn(workspaceId, '', [legacy.id])).toEqual([legacy]);
    expect(await skills.forTurn(workspaceId, 'Publish this')).toEqual([legacy]);
    expect(await skills.forTurn(workspaceId, 'release-notes', ['stored'])).toEqual([]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ workspaceId, projectId: null, blueprintId: null }),
    }));
  });
});
