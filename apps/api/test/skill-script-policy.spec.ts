import { describe, expect, it } from 'vitest';
import type { SkillTarget } from '@knowledge/contracts/ai/skills';
import { systemScope } from '../src/permissions/access-scope.js';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION } from '../src/skill-packages/skill-preflight.js';
import { planSkillReview } from '../src/skill-packages/skill-review.js';
import { decideSkillScript, type SkillScriptFacts } from '../src/skill-packages/skill-script-policy.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

const path = 'scripts/example.py';
const input = { path, argv: ['private argument'], stdin: 'private data' };
const contents = new Map([
  ['SKILL.md', Buffer.from('Example')], [path, Buffer.from('print(1)')], ['templates/demo.md', Buffer.from('Hello')],
]);
const tree = validateSkillTree(Array.from(contents, ([path, bytes]) => ({ path, bytes })));
if (!tree.ok) throw new Error(tree.reason);
const { files, digest } = tree.manifest;
const preflight = await runSkillPreflight({ manifest: files, digest, readFile: path => contents.get(path)! });
const { planned } = planSkillReview(files.map(file => contents.get(file.path)!));
const workspaceId = 'workspace';
const userId = 'owner';
const projectId = 'project';
const version = { installationId: 'installed', activeVersionId: 'a', activeDigest: digest };
const taskRole = 'documentation';

function eligible(target: SkillTarget = { kind: 'project', workspaceId, projectId }): SkillScriptFacts {
  const builtIn = target.kind === 'built-in';
  const activatedAt = builtIn ? null : new Date(1000).toISOString();
  const caller = { kind: 'agent', agentId: 'writer' } as const;
  const audience = { kind: 'private' } as const;
  return structuredClone({
    operatorEnabled: true, workspace: { workspaceId, scriptsEnabled: true }, invocation: 'explicit',
    workspaceId, projectId, principal: { userId, mode: 'session', isAdmin: false },
    access: { scope: { ...systemScope(workspaceId), userId, readOnly: false }, projectManage: true,
      project: { id: projectId, workspaceId, restricted: true } },
    audience, audienceAllowed: true, caller,
    loaded: { installationId: 'installed', activeVersionId: 'a', activatedAt, taskRole },
    current: { ...version, target, enabled: true, taskRole, activatedAt, files, taskRoles: [taskRole], enabledPaths: [path] },
    review: builtIn ? null : {
      status: 'passed', actorId: 'reviewer', versionId: 'a', digest, policyVersion: SKILL_PREFLIGHT_POLICY_VERSION,
      runCount: 1, failureCode: null, dueAt: null, preflight, findings: [],
      coverage: { complete: true, passiveImages: [], planned, reviewed: planned },
    } as SkillScriptFacts['review'],
    release: builtIn ? version : null,
    grant: { ...version, target: { ...target }, activatedAt, path, workspaceId, grantee: { ...caller }, audience: { ...audience } },
    contents,
  });
}

describe('pure skill script permission (#1926)', () => {
  it('returns only a bounded request with no principal, access, grant or storage coordinates', () => {
    const result = decideSkillScript(eligible(), input);
    expect(result).toMatchObject({ allowed: true, request: { interpreter: 'python3', digest, entry: files[1] } });
    if (result.allowed) expect(Object.keys(result.request).sort()).toEqual([
      'argv', 'digest', 'entry', 'interpreter', 'outputBytes', 'resources', 'stdin', 'timeoutMs',
    ]);
  });

  it.each(Object.keys(eligible()).filter(k => k !== 'release'))('denies missing %s', key => {
    const facts = eligible();
    Reflect.deleteProperty(facts, key);
    expect(decideSkillScript(facts, input).allowed).toBe(false);
  });

  it.each(['install', 'discovery', 'import', 'approval', 'metadata', 'suggestion', true, null])
  ('does not treat %s as an invocation', invocation => {
    expect(decideSkillScript(Object.assign(eligible(), { invocation }), input)).toEqual({ allowed: false, reason: 'explicit-required' });
  });

  const changes: [string, (f: SkillScriptFacts) => void][] = [
    ['operator ceiling', f => f.operatorEnabled = false],
    ['workspace opt-in', f => f.workspace.scriptsEnabled = false],
    ['another workspace opt-in', f => f.workspace.workspaceId = 'other'],
    ['inactive installation', f => f.current.enabled = false],
    ['another loaded installation', f => f.loaded.installationId = 'other'],
    ['another loaded version', f => f.loaded.activeVersionId = 'b'],
    ['another loaded activation', f => f.loaded.activatedAt = null],
    ['missing live activation', f => f.loaded.activatedAt = f.current.activatedAt = f.grant!.activatedAt = null],
    ['malformed stamp', f => f.loaded.activatedAt = f.current.activatedAt = f.grant!.activatedAt = 'old'],
    ['changed role despite both being assigned', f => { f.current.taskRoles.push('handoff-ui'); f.current.taskRole = 'handoff-ui'; }],
    ['role reassignment', f => f.current.taskRoles = ['handoff-ui']],
    ['empty assignment', f => f.current.taskRoles = []],
    ['blocked review', f => f.review!.status = 'blocked'],
    ['old review', f => f.review!.policyVersion = 'old'],
    ['another review version', f => f.review!.versionId = 'b'],
    ['another review digest', f => f.review!.digest = '0'.repeat(64)],
    ['partial review', f => f.review!.coverage = {}],
    ['read-only scope', f => f.access.scope!.readOnly = true],
    ['missing membership', f => f.access.scope = null],
    ['another member', f => f.access.scope!.userId = 'other'],
    ['foreign access', f => f.access.scope!.workspaceId = 'other'],
    ['foreign project', f => f.access.project!.workspaceId = 'other'],
    ['wrong turn project', f => f.projectId = 'other'],
    ['no management', f => f.access.projectManage = false],
    ['hidden project', f => { f.access.scope!.bypass = false; f.access.scope!.denied = new Set([projectId]); }],
    ['read key', f => f.principal.apiKey = { id: 'key', workspaceId, scope: 'read' }],
    ['capture key', f => f.principal.apiKey = { id: 'key', workspaceId, scope: 'capture' }],
    ['pinned key', f => f.principal.apiKey = { id: 'key', workspaceId, scope: 'write', projectIds: ['other'] }],
    ['audience denied', f => f.audienceAllowed = false],
    ['wrong audience', f => f.audience = { kind: 'workspace' }],
    ['wrong agent', f => f.caller = { kind: 'agent', agentId: 'other' }],
    ['disabled entry', f => f.current.enabledPaths = []],
    ['glob entry', f => f.current.enabledPaths = ['scripts/*']],
    ['wrong grant path', f => f.grant!.path = 'scripts/other.py'],
    ['wrong grant target', f => f.grant!.target = { kind: 'project', workspaceId, projectId: 'other' }],
    ['wrong grant workspace', f => f.grant!.workspaceId = 'other'],
    ['wrong grant installation', f => f.grant!.installationId = 'other'],
    ['wrong grant digest', f => f.grant!.activeDigest = '0'.repeat(64)],
    ['upgrade with identical bytes', f => f.review!.versionId = f.loaded.activeVersionId = f.current.activeVersionId = 'b'],
    ['A → B → A', f => f.loaded.activatedAt = f.current.activatedAt = new Date(3000).toISOString()],
    ['script substitution', f => f.contents.get(path)!.fill(0)],
    ['resource substitution', f => f.contents.get('templates/demo.md')!.fill(0)],
    ['missing resource', f => f.contents = new Map([[path, contents.get(path)!]])],
  ];
  it.each(changes)('denies %s without echoing data', (_, change) => {
    const facts = eligible();
    change(facts);
    expect(decideSkillScript(facts, input)).toEqual({ allowed: false, reason: expect.stringMatching(/^[a-z-]+$/) });
  });

  it('refuses input that tries to select a runtime or change authority', () => {
    expect(decideSkillScript(eligible(), { ...input, command: 'secret' })).toEqual({ allowed: false, reason: 'invalid-input' });
    expect(decideSkillScript(eligible(), { ...input, path: 'scripts/other.py' })).toEqual({ allowed: false, reason: 'invalid-snapshot' });
  });

  it('requires workspace admin scope even with a matching document grant', () => {
    const f = eligible({ kind: 'workspace', workspaceId });
    f.audience = f.grant!.audience = { kind: 'document', documentId: 'one' };
    expect(decideSkillScript(f, input).allowed).toBe(true);
    f.audience = { kind: 'document', documentId: 'two' };
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.audience = f.grant!.audience;
    f.access.scope!.bypass = false;
    expect(decideSkillScript(f, input).allowed).toBe(false);
  });

  it('requires tenant-specific consent and a matching release pin for built-ins', () => {
    const f = eligible({ kind: 'built-in' });
    expect(decideSkillScript(f, input).allowed).toBe(true);
    f.grant!.workspaceId = 'other';
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.grant!.workspaceId = workspaceId;
    f.release = { ...version, activeDigest: '0'.repeat(64) };
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.release = null;
    f.review = eligible().review;
    expect(decideSkillScript(f, input).allowed).toBe(false);
  });

  it('keeps personal use private and owner-only even for admins', () => {
    const f = eligible({ kind: 'personal', workspaceId, ownerId: userId });
    expect(decideSkillScript(f, input).allowed).toBe(true);
    f.audience = f.grant!.audience = { kind: 'workspace' };
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.audience = f.grant!.audience = { kind: 'private' };
    f.principal.userId = f.access.scope!.userId = 'other';
    expect(decideSkillScript(f, input).allowed).toBe(false);
  });

  it('ties an MCP grant to the authenticated user and connection, separate from agent IDs', () => {
    const f = eligible();
    f.caller = { kind: 'mcp', userId, connectionId: 'writer' };
    f.principal.apiKey = { id: 'writer', workspaceId, scope: 'write' };
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.grant!.grantee = f.caller;
    expect(decideSkillScript(f, input).allowed).toBe(true);
    f.caller.userId = 'other';
    expect(decideSkillScript(f, input).allowed).toBe(false);
    f.caller.userId = userId;
    f.principal.apiKey.id = 'other';
    expect(decideSkillScript(f, input).allowed).toBe(false);
    delete f.principal.apiKey;
    expect(decideSkillScript(f, input).allowed).toBe(false);
  });
});
