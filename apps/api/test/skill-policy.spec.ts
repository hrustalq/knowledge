import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { SkillTarget } from '@knowledge/contracts/ai/skills';
import { AccessService } from '../src/auth/access.service.js';
import { AuthPolicyService } from '../src/auth/auth-policy.service.js';
import type { Principal } from '../src/auth/principal.js';
import type { AccessScope } from '../src/permissions/access-scope.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import {
  SKILL_POLICY_ACTIONS,
  decideSkillPolicy,
  type SkillPolicyAction,
  type SkillPolicyContext,
  type SkillPolicyFacts,
  type SkillPolicyReason,
} from '../src/skill-packages/skill-policy.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { noAccessCache } from './access-cache-fakes.js';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const OTHER_PROJECT = '44444444-4444-4444-8444-444444444444';
const OWNER = 'u-owner';
const USER = 'u1';

const scope = (over: Partial<AccessScope> = {}): AccessScope => ({
  workspaceId: WS,
  userId: USER,
  role: 'viewer',
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set(),
  denied: new Set(),
  granted: new Set(),
  ...over,
});

const person = (over: Partial<Principal> = {}): Principal =>
  ({ userId: USER, email: 'u@x', displayName: 'U', avatarUrl: null, mode: 'session', isAdmin: false, locale: 'en', ...over }) as Principal;

const apiKey = (over: Partial<NonNullable<Principal['apiKey']>> = {}): NonNullable<Principal['apiKey']> => ({
  id: 'key-1',
  scope: 'write',
  workspaceId: null,
  ...over,
});

const BUILT_IN: SkillTarget = { kind: 'built-in' };
const workspaceTarget = (workspaceId = WS): SkillTarget => ({ kind: 'workspace', workspaceId });
const projectTarget = (over: { workspaceId?: string; projectId?: string } = {}): SkillTarget => ({
  kind: 'project',
  workspaceId: WS,
  projectId: PROJECT,
  ...over,
});
const personalTarget = (ownerId = OWNER, workspaceId = WS): SkillTarget => ({ kind: 'personal', workspaceId, ownerId });

const visibleProject = { id: PROJECT, workspaceId: WS, restricted: false };
const factsFor = (scopeValue: AccessScope | null, over: Partial<SkillPolicyFacts> = {}): SkillPolicyFacts => ({
  scope: scopeValue,
  project: visibleProject,
  projectManage: false,
  ...over,
});

const platformAdmin = person({ isAdmin: true });
const platformScope = scope({ role: null, bypass: true });
const workspaceAdmin = person();
const workspaceAdminScope = scope({ role: 'admin', bypass: true });
const dev = person({ mode: 'dev', isAdmin: true });
const devScope = scope({ role: null, bypass: true });
const editor = person();
const editorScope = scope({ role: 'editor' });
const viewer = person();
const viewerScope = scope({ role: 'viewer' });
const guest = person({ userId: 'u-guest' });
const guestScope = scope({ userId: 'u-guest', role: 'guest', guest: true });
const guestGrantedScope = scope({ userId: 'u-guest', role: 'guest', guest: true, granted: new Set([PROJECT]) });
const owner = person({ userId: OWNER });
const ownerScope = scope({ userId: OWNER, role: 'viewer' });

const decideAll = (
  principal: Pick<Principal, 'userId' | 'isAdmin' | 'mode' | 'apiKey'>,
  target: SkillTarget,
  facts: SkillPolicyFacts,
  context: SkillPolicyContext = { workspaceId: WS },
): Record<SkillPolicyAction, SkillPolicyReason> =>
  Object.fromEntries(
    SKILL_POLICY_ACTIONS.map((action) => [action, decideSkillPolicy(principal, action, target, context, facts).reason]),
  ) as Record<SkillPolicyAction, SkillPolicyReason>;

const all = (reason: SkillPolicyReason): Record<SkillPolicyAction, SkillPolicyReason> =>
  Object.fromEntries(SKILL_POLICY_ACTIONS.map((action) => [action, reason])) as Record<SkillPolicyAction, SkillPolicyReason>;

const ALL_ALLOWED = all('allowed');
const BI_ADMIN: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...ALL_ALLOWED,
  manage: 'built-in-release-managed',
  'inspect-candidate': 'built-in-release-managed',
};
const BI_MEMBER: Record<SkillPolicyAction, SkillPolicyReason> = { ...BI_ADMIN, execute: 'not-manager' };
const WS_MEMBER: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...ALL_ALLOWED,
  manage: 'not-admin',
  'inspect-candidate': 'not-admin',
  execute: 'not-admin',
};
const WS_GUEST: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...WS_MEMBER,
  discover: 'guest',
  load: 'guest',
  'read-file': 'guest',
};
const PRJ_READ: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...ALL_ALLOWED,
  manage: 'not-manager',
  'inspect-candidate': 'not-manager',
  execute: 'not-manager',
};
const BI_READ_KEY: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...BI_ADMIN,
  manage: 'key-read-only',
  execute: 'key-read-only',
};
const BI_CAPTURE_KEY: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...BI_ADMIN,
  manage: 'key-capture',
  execute: 'key-capture',
};
const WS_READ_KEY_ADMIN: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...ALL_ALLOWED,
  manage: 'key-read-only',
  execute: 'key-read-only',
};
const WS_CAPTURE_KEY_ADMIN: Record<SkillPolicyAction, SkillPolicyReason> = {
  ...ALL_ALLOWED,
  manage: 'key-capture',
  execute: 'key-capture',
};

describe('decideSkillPolicy — the action × target matrix', () => {
  it('names the six actions', () => {
    expect([...SKILL_POLICY_ACTIONS]).toEqual(['manage', 'inspect-candidate', 'discover', 'load', 'read-file', 'execute']);
  });

  const expectBypassMatrix = (principal: Principal, scopeValue: AccessScope) => {
    const facts = factsFor(scopeValue, { projectManage: true });
    expect(decideAll(principal, BUILT_IN, facts)).toEqual(BI_ADMIN);
    expect(decideAll(principal, workspaceTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(principal, projectTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(principal, personalTarget(), facts)).toEqual(all('not-owner'));
  };

  it('platform admin: release-managed built-ins, workspace and project all allowed, another owner personal denied', () => {
    expectBypassMatrix(platformAdmin, platformScope);
  });

  it('workspace admin: the same answers inside its workspace', () => {
    expectBypassMatrix(workspaceAdmin, workspaceAdminScope);
  });

  it('dev principal: bypass everywhere but never another owner personal row', () => {
    expectBypassMatrix(dev, devScope);
  });

  it('bypass does not replace projectManage: platform admin and dev still need the project-manage fact', () => {
    expect(decideAll(platformAdmin, projectTarget(), factsFor(platformScope, { projectManage: false }))).toEqual(PRJ_READ);
    expect(decideAll(dev, projectTarget(), factsFor(devScope, { projectManage: false }))).toEqual(PRJ_READ);
  });

  it('editor with an explicit project manage grant manages its project, not the workspace or built-ins', () => {
    const facts = factsFor(editorScope, { projectManage: true });
    expect(decideAll(editor, BUILT_IN, facts)).toEqual(BI_MEMBER);
    expect(decideAll(editor, workspaceTarget(), facts)).toEqual(WS_MEMBER);
    expect(decideAll(editor, projectTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(editor, personalTarget(), facts)).toEqual(all('not-owner'));
  });

  it('editor without a grant reads its project but cannot manage it', () => {
    const facts = factsFor(editorScope, { projectManage: false });
    expect(decideAll(editor, BUILT_IN, facts)).toEqual(BI_MEMBER);
    expect(decideAll(editor, workspaceTarget(), facts)).toEqual(WS_MEMBER);
    expect(decideAll(editor, projectTarget(), facts)).toEqual(PRJ_READ);
    expect(decideAll(editor, personalTarget(), facts)).toEqual(all('not-owner'));
  });

  it('viewer reads its workspace and visible project, manages neither and never another owner personal row', () => {
    const facts = factsFor(viewerScope, { projectManage: false });
    expect(decideAll(viewer, BUILT_IN, facts)).toEqual(BI_MEMBER);
    expect(decideAll(viewer, workspaceTarget(), facts)).toEqual(WS_MEMBER);
    expect(decideAll(viewer, projectTarget(), facts)).toEqual(PRJ_READ);
    expect(decideAll(viewer, personalTarget(), facts)).toEqual(all('not-owner'));
  });

  it('guest: built-in reads allowed, workspace reads refused; a granted project is readable but not manageable', () => {
    const facts = factsFor(guestScope);
    expect(decideAll(guest, BUILT_IN, facts)).toEqual(BI_MEMBER);
    expect(decideAll(guest, workspaceTarget(), facts)).toEqual(WS_GUEST);
    expect(decideAll(guest, personalTarget(), facts)).toEqual(all('not-owner'));

    const projectFacts = factsFor(guestGrantedScope, {
      project: { id: PROJECT, workspaceId: WS, restricted: true },
      projectManage: false,
    });
    expect(decideAll(guest, projectTarget(), projectFacts)).toEqual(PRJ_READ);
  });
});

describe('decideSkillPolicy — personal scope', () => {
  it('the owner is allowed all six actions and never needs project manager or admin bypass', () => {
    expect(decideAll(owner, personalTarget(), factsFor(ownerScope))).toEqual(ALL_ALLOWED);
    expect(decideAll(owner, personalTarget(), factsFor(ownerScope, { projectManage: true }))).toEqual(ALL_ALLOWED);
  });

  it('a shared agent/turn never sees or acts on a personal package, even its owner', () => {
    expect(decideAll(owner, personalTarget(), factsFor(ownerScope), { workspaceId: WS, shared: true })).toEqual(
      all('shared-context'),
    );
  });

  it('a guest owner is refused as guest, and guest wins over shared', () => {
    const guestOwner = person({ userId: OWNER });
    const guestOwnerScope = scope({ userId: OWNER, role: 'guest', guest: true });
    expect(decideAll(guestOwner, personalTarget(), factsFor(guestOwnerScope))).toEqual(all('guest'));
    expect(decideAll(guestOwner, personalTarget(), factsFor(guestOwnerScope), { workspaceId: WS, shared: true })).toEqual(
      all('guest'),
    );
  });

  it('a non-owner admin is not-owner before shared-context and before projectManage', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(platformAdmin, personalTarget(), facts, { workspaceId: WS, shared: true })).toEqual(all('not-owner'));
  });
});

describe('decideSkillPolicy — key ceilings and pins ahead of bypass', () => {
  const adminReadKey = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ scope: 'read' }) });
  const adminCaptureKey = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ scope: 'capture' }) });
  const adminWriteKey = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ scope: 'write' }) });

  it('a read-only key caps even an admin: manage and execute are key-read-only, reads pass', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(adminReadKey, BUILT_IN, facts)).toEqual(BI_READ_KEY);
    expect(decideAll(adminReadKey, workspaceTarget(), facts)).toEqual(WS_READ_KEY_ADMIN);
    expect(decideAll(adminReadKey, projectTarget(), facts)).toEqual(WS_READ_KEY_ADMIN);
    expect(decideAll(adminReadKey, personalTarget(), facts)).toEqual({
      ...all('not-owner'),
      manage: 'key-read-only',
      execute: 'key-read-only',
    });
  });

  it('a capture key caps even an admin, and says key-capture rather than key-read-only', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(adminCaptureKey, BUILT_IN, facts)).toEqual(BI_CAPTURE_KEY);
    expect(decideAll(adminCaptureKey, workspaceTarget(), facts)).toEqual(WS_CAPTURE_KEY_ADMIN);
    expect(decideAll(adminCaptureKey, projectTarget(), facts)).toEqual(WS_CAPTURE_KEY_ADMIN);
    expect(decideAll(adminCaptureKey, personalTarget(), facts)).toEqual({
      ...all('not-owner'),
      manage: 'key-capture',
      execute: 'key-capture',
    });
  });

  it('a write key manages and executes where the person has the authority', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(adminWriteKey, BUILT_IN, facts)).toEqual(BI_ADMIN);
    expect(decideAll(adminWriteKey, workspaceTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(adminWriteKey, projectTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(adminWriteKey, personalTarget(), facts)).toEqual(all('not-owner'));

    const editorWriteKey = person({ mode: 'api-key', apiKey: apiKey({ scope: 'write' }) });
    expect(decideAll(editorWriteKey, projectTarget(), factsFor(editorScope, { projectManage: true }))).toEqual(ALL_ALLOWED);
    expect(decideAll(editorWriteKey, projectTarget(), factsFor(editorScope, { projectManage: false }))).toEqual(PRJ_READ);
  });

  it('a workspace-pinned key against another workspace is key-workspace for every target and action', () => {
    const pinnedElsewhere = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ workspaceId: OTHER_WS }) });
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(pinnedElsewhere, BUILT_IN, facts)).toEqual(all('key-workspace'));
    expect(decideAll(pinnedElsewhere, workspaceTarget(), facts)).toEqual(all('key-workspace'));
    expect(decideAll(pinnedElsewhere, projectTarget(), facts)).toEqual(all('key-workspace'));
    expect(decideAll(pinnedElsewhere, personalTarget(), facts)).toEqual(all('key-workspace'));
  });

  it('a workspace pin inside its workspace leaves the role in force', () => {
    const pinnedHere = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ workspaceId: WS }) });
    expect(decideAll(pinnedHere, workspaceTarget(), factsFor(platformScope, { projectManage: true }))).toEqual(ALL_ALLOWED);
    const editorPinnedHere = person({ mode: 'api-key', apiKey: apiKey({ workspaceId: WS }) });
    expect(decideAll(editorPinnedHere, workspaceTarget(), factsFor(editorScope))).toEqual(WS_MEMBER);
  });

  it('a project-pinned key against another project is key-project for every action, reads included', () => {
    const pinnedElsewhere = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ projectIds: [OTHER_PROJECT] }) });
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(pinnedElsewhere, projectTarget(), facts)).toEqual(all('key-project'));
    expect(decideAll(pinnedElsewhere, workspaceTarget(), facts)).toEqual(ALL_ALLOWED);
    expect(decideAll(pinnedElsewhere, BUILT_IN, facts)).toEqual(BI_ADMIN);
  });

  it('a project pin inside its project leaves the role and grant in force', () => {
    const pinnedHere = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ projectIds: [PROJECT] }) });
    expect(decideAll(pinnedHere, projectTarget(), factsFor(platformScope, { projectManage: true }))).toEqual(ALL_ALLOWED);
    const editorPinnedHere = person({ mode: 'api-key', apiKey: apiKey({ projectIds: [PROJECT] }) });
    expect(decideAll(editorPinnedHere, projectTarget(), factsFor(editorScope, { projectManage: true }))).toEqual(ALL_ALLOWED);
    expect(decideAll(editorPinnedHere, projectTarget(), factsFor(editorScope, { projectManage: false }))).toEqual(PRJ_READ);
  });

  it('key-project is checked before the key scope, so a read key pinned elsewhere is key-project', () => {
    const readPinnedElsewhere = person({
      isAdmin: true,
      mode: 'api-key',
      apiKey: apiKey({ scope: 'read', projectIds: [OTHER_PROJECT] }),
    });
    expect(decideAll(readPinnedElsewhere, projectTarget(), factsFor(platformScope, { projectManage: true }))).toEqual(
      all('key-project'),
    );
  });
});

describe('decideSkillPolicy — rule order and scope facts', () => {
  it('invalid-target wins over every later rule', () => {
    const invalid = { kind: 'org', workspaceId: OTHER_WS } as unknown as SkillTarget;
    expect(decideAll(editor, invalid, factsFor(null))).toEqual(all('invalid-target'));
    const adminReadKey = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ scope: 'read' }) });
    expect(decideAll(adminReadKey, invalid, factsFor(platformScope, { projectManage: true }))).toEqual(
      all('invalid-target'),
    );
  });

  it('foreign-workspace beats admin bypass and key pins', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(platformAdmin, workspaceTarget(OTHER_WS), facts)).toEqual(all('foreign-workspace'));
    expect(decideAll(platformAdmin, projectTarget({ workspaceId: OTHER_WS }), facts)).toEqual(all('foreign-workspace'));
    expect(decideAll(platformAdmin, personalTarget(OWNER, OTHER_WS), facts)).toEqual(all('foreign-workspace'));

    const pinnedElsewhere = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ workspaceId: OTHER_WS }) });
    expect(decideAll(pinnedElsewhere, workspaceTarget(OTHER_WS), facts)).toEqual(all('foreign-workspace'));
    const memberPinned = person({ mode: 'api-key', apiKey: apiKey({ workspaceId: OTHER_WS }) });
    expect(decideAll(memberPinned, workspaceTarget(OTHER_WS), factsFor(editorScope))).toEqual(all('foreign-workspace'));
  });

  it('foreign-project covers a missing row, another project id and another workspace, even for an admin', () => {
    const facts = factsFor(platformScope, { projectManage: true });
    expect(decideAll(platformAdmin, projectTarget(), { ...facts, project: null })).toEqual(all('foreign-project'));
    expect(
      decideAll(platformAdmin, projectTarget(), {
        ...facts,
        project: { id: OTHER_PROJECT, workspaceId: WS, restricted: false },
      }),
    ).toEqual(all('foreign-project'));
    expect(
      decideAll(platformAdmin, projectTarget(), {
        ...facts,
        project: { id: PROJECT, workspaceId: OTHER_WS, restricted: false },
      }),
    ).toEqual(all('foreign-project'));
  });

  it('a hidden restricted project is project-hidden for a member and a guest without a grant', () => {
    const restricted = { id: PROJECT, workspaceId: WS, restricted: true };
    const deniedMember = scope({ role: 'editor', denied: new Set([PROJECT]) });
    expect(decideAll(editor, projectTarget(), factsFor(deniedMember, { project: restricted, projectManage: true }))).toEqual(
      all('project-hidden'),
    );
    expect(decideAll(guest, projectTarget(), factsFor(guestScope, { project: restricted }))).toEqual(all('project-hidden'));
  });

  it('bypass sees a hidden restricted project; an explicit grant makes it visible to a member', () => {
    const restricted = { id: PROJECT, workspaceId: WS, restricted: true };
    const adminWithDenied = scope({ role: null, bypass: true, denied: new Set([PROJECT]) });
    expect(decideAll(platformAdmin, projectTarget(), factsFor(adminWithDenied, { project: restricted, projectManage: true }))).toEqual(
      ALL_ALLOWED,
    );
    const grantedEditor = scope({ role: 'editor', granted: new Set([PROJECT]) });
    expect(decideAll(editor, projectTarget(), factsFor(grantedEditor, { project: restricted, projectManage: true }))).toEqual(
      ALL_ALLOWED,
    );
    expect(decideAll(editor, projectTarget(), factsFor(grantedEditor, { project: restricted, projectManage: false }))).toEqual(
      PRJ_READ,
    );
  });

  it('no scope means not-member for every kind, built-in included', () => {
    const facts = factsFor(null);
    expect(decideAll(editor, BUILT_IN, facts)).toEqual(all('not-member'));
    expect(decideAll(editor, workspaceTarget(), facts)).toEqual(all('not-member'));
    expect(decideAll(editor, projectTarget(), facts)).toEqual(all('not-member'));
    expect(decideAll(editor, personalTarget(), facts)).toEqual(all('not-member'));
  });
});

// --- the service: storage facts and ID operations ---

type InstallationRow = {
  id: string;
  targetKind: string;
  workspaceId: string | null;
  projectId: string | null;
  ownerId: string | null;
  name: string;
};
type VersionRow = { id: string; installationId: string; digest: string };

const installationRow = (over: Partial<InstallationRow> = {}): InstallationRow => ({
  id: 'inst-1',
  targetKind: 'workspace',
  workspaceId: WS,
  projectId: null,
  ownerId: null,
  name: 'demo',
  ...over,
});
const versionRow = (over: Partial<VersionRow> = {}): VersionRow => ({
  id: 'ver-1',
  installationId: 'inst-1',
  digest: 'a'.repeat(64),
  ...over,
});

function serviceRig(
  world: {
    scope?: AccessScope | Error;
    projectManage?: boolean | Error;
    project?: { id: string; workspaceId: string; restricted: boolean } | null;
    installations?: InstallationRow[];
    versions?: VersionRow[];
    gate?: Error;
  } = {},
) {
  const installations = new Map((world.installations ?? []).map((row) => [row.id, row]));
  const versions = new Map((world.versions ?? []).map((row) => [row.id, row]));
  const prisma = {
    skillInstallation: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => installations.get(where.id) ?? null),
    },
    skillPackageVersion: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => versions.get(where.id) ?? null),
    },
    project: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        world.project && world.project.id === where.id ? world.project : null,
      ),
    },
  };
  const permissions = {
    scopeFor: vi.fn(async () => {
      if (world.scope instanceof Error) throw world.scope;
      return world.scope ?? scope({ role: 'viewer' });
    }),
    requireProjectManage: vi.fn(async () => {
      if (world.projectManage instanceof Error) throw world.projectManage;
      if (world.projectManage !== true) throw new ForbiddenException('not a project manager');
      return undefined;
    }),
  };
  const access = {
    requireRole: vi.fn(async () => {
      if (world.gate instanceof Error) throw world.gate;
    }),
  };
  const service = new SkillPolicyService(prisma as never, permissions as never, access as never);
  return { service, prisma, permissions, access };
}

const errorOf = (run: Promise<unknown>): Promise<unknown> => run.catch((error: unknown) => error);
const responseOf = (error: unknown): unknown => (error as ForbiddenException).getResponse();

describe('SkillPolicyService.decide', () => {
  it('answers from the storage scope without reading a project for a workspace target', async () => {
    const rig = serviceRig({ scope: viewerScope });
    await expect(
      rig.service.decide(viewer, 'manage', workspaceTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: false, reason: 'not-admin' });
    expect(rig.permissions.scopeFor).toHaveBeenCalledWith(viewer, WS);
    expect(rig.prisma.project.findUnique).not.toHaveBeenCalled();
    expect(rig.permissions.requireProjectManage).not.toHaveBeenCalled();
  });

  it('a ForbiddenException from scopeFor is scope null (not-member); another error is rethrown', async () => {
    const forbidden = serviceRig({ scope: new ForbiddenException('not a member') });
    await expect(forbidden.service.decide(editor, 'discover', BUILT_IN, { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(forbidden.permissions.scopeFor).toHaveBeenCalledWith(editor, WS);

    const forbiddenProject = serviceRig({ scope: new ForbiddenException('not a member'), project: visibleProject });
    await expect(forbiddenProject.service.decide(editor, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(forbiddenProject.permissions.scopeFor).toHaveBeenCalledWith(editor, WS);
    expect(forbiddenProject.permissions.requireProjectManage).not.toHaveBeenCalled();

    const outage = serviceRig({ scope: new Error('db down') });
    await expect(outage.service.decide(editor, 'discover', BUILT_IN, { workspaceId: WS })).rejects.toThrow('db down');
  });

  it('runs the workspace gate first, with guest support; a gate refusal is not-member and skips scopeFor', async () => {
    const forbidden = serviceRig({ gate: new ForbiddenException('sign-in policy') });
    await expect(forbidden.service.decide(editor, 'discover', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(forbidden.access.requireRole).toHaveBeenCalledExactlyOnceWith(editor, WS, 'viewer', false, { allowGuest: true });
    expect(forbidden.permissions.scopeFor).not.toHaveBeenCalled();

    const tombstone = serviceRig({ gate: new NotFoundException('workspace not found') });
    await expect(tombstone.service.decide(editor, 'discover', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(tombstone.permissions.scopeFor).not.toHaveBeenCalled();
  });

  it('reads the project row for a project target and asks requireProjectManage only for a manage-level action', async () => {
    const rig = serviceRig({ scope: editorScope, project: visibleProject, projectManage: true });
    await expect(rig.service.decide(editor, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    expect(rig.permissions.scopeFor).toHaveBeenCalledWith(editor, WS);
    expect(rig.prisma.project.findUnique).toHaveBeenCalledWith({
      where: { id: PROJECT },
      select: { id: true, workspaceId: true, restricted: true },
    });
    expect(rig.permissions.requireProjectManage).toHaveBeenCalledExactlyOnceWith(editor, PROJECT);

    const readRig = serviceRig({ scope: editorScope, project: visibleProject, projectManage: false });
    await expect(readRig.service.decide(editor, 'discover', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    expect(readRig.prisma.project.findUnique).toHaveBeenCalledWith({
      where: { id: PROJECT },
      select: { id: true, workspaceId: true, restricted: true },
    });
    expect(readRig.permissions.requireProjectManage).not.toHaveBeenCalled();
  });

  it('an admin bypass still asks requireProjectManage and needs its true answer for a project manage action', async () => {
    const granted = serviceRig({ scope: platformScope, project: visibleProject, projectManage: true });
    await expect(granted.service.decide(platformAdmin, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    expect(granted.permissions.scopeFor).toHaveBeenCalledWith(platformAdmin, WS);
    expect(granted.permissions.requireProjectManage).toHaveBeenCalledExactlyOnceWith(platformAdmin, PROJECT);

    const refused = serviceRig({ scope: platformScope, project: visibleProject, projectManage: false });
    await expect(refused.service.decide(platformAdmin, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-manager',
    });
  });

  it('a ForbiddenException from requireProjectManage is not-manager; another error is rethrown', async () => {
    const denied = serviceRig({ scope: viewerScope, project: visibleProject, projectManage: false });
    await expect(denied.service.decide(viewer, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-manager',
    });

    const outage = serviceRig({ scope: editorScope, project: visibleProject, projectManage: new Error('db down') });
    await expect(outage.service.decide(editor, 'manage', projectTarget(), { workspaceId: WS })).rejects.toThrow('db down');
  });

  it('an earlier refusal skips requireProjectManage', async () => {
    const readKey = person({ isAdmin: true, mode: 'api-key', apiKey: apiKey({ scope: 'read' }) });
    const rig = serviceRig({ scope: platformScope, project: visibleProject, projectManage: true });
    await expect(rig.service.decide(readKey, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'key-read-only',
    });
    expect(rig.permissions.requireProjectManage).not.toHaveBeenCalled();

    const missing = serviceRig({ scope: platformScope, project: null, projectManage: true });
    await expect(missing.service.decide(platformAdmin, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'foreign-project',
    });
    expect(missing.permissions.requireProjectManage).not.toHaveBeenCalled();
  });
});

describe('SkillPolicyService.requireInstallation', () => {
  it('a missing installation is NotFound', async () => {
    const rig = serviceRig();
    const error = await errorOf(rig.service.requireInstallation(viewer, 'discover', 'missing-id'));
    expect(error).toBeInstanceOf(NotFoundException);
  });

  it('another owner personal row is the same NotFound shape as a missing id', async () => {
    const missingRig = serviceRig();
    const missing = await errorOf(missingRig.service.requireInstallation(viewer, 'discover', 'missing-id'));

    const row = installationRow({ targetKind: 'personal', workspaceId: WS, ownerId: OWNER, projectId: null });
    const hiddenRig = serviceRig({ installations: [row] });
    const hidden = await errorOf(hiddenRig.service.requireInstallation(platformAdmin, 'discover', row.id, { workspaceId: WS }));

    expect(missing).toBeInstanceOf(NotFoundException);
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));
    expect(JSON.stringify(responseOf(hidden))).not.toContain(row.id);
  });

  it('a guest on a workspace row is NotFound, like a missing id', async () => {
    const missing = await errorOf(serviceRig().service.requireInstallation(viewer, 'discover', 'missing-id'));
    const row = installationRow();
    const rig = serviceRig({ installations: [row], scope: guestScope });
    const hidden = await errorOf(rig.service.requireInstallation(guest, 'discover', row.id));

    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));
  });

  it('a visible workspace row refusing a viewer manage is Forbidden with the stable reason', async () => {
    const row = installationRow();
    const rig = serviceRig({ installations: [row], scope: viewerScope });
    const error = await errorOf(rig.service.requireInstallation(viewer, 'manage', row.id));

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(responseOf(error)).toMatchObject({ statusCode: 403, reason: 'not-admin' });
  });

  it('allowed returns the row; an editor with a project grant manages a project installation', async () => {
    const row = installationRow();
    const rig = serviceRig({ installations: [row], scope: viewerScope });
    await expect(rig.service.requireInstallation(viewer, 'discover', row.id)).resolves.toBe(row);

    const projectRow = installationRow({ id: 'inst-p', targetKind: 'project', projectId: PROJECT });
    const projectRig = serviceRig({
      installations: [projectRow],
      scope: editorScope,
      project: visibleProject,
      projectManage: true,
    });
    await expect(projectRig.service.requireInstallation(editor, 'manage', projectRow.id)).resolves.toBe(projectRow);
    expect(projectRig.permissions.requireProjectManage).toHaveBeenCalledExactlyOnceWith(editor, PROJECT);
  });

  it('the stored row decides the target: a caller workspace option never widens it', async () => {
    const missing = await errorOf(serviceRig().service.requireInstallation(viewer, 'discover', 'missing-id'));
    const personal = installationRow({ id: 'inst-personal', targetKind: 'personal', workspaceId: WS, ownerId: OWNER, projectId: null });
    const personalRig = serviceRig({ installations: [personal], scope: platformScope });
    const hidden = await errorOf(
      personalRig.service.requireInstallation(platformAdmin, 'discover', personal.id, { workspaceId: WS }),
    );
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));

    const workspaceRow = installationRow();
    const otherRig = serviceRig({ installations: [workspaceRow], scope: platformScope });
    const mismatched = await errorOf(
      otherRig.service.requireInstallation(platformAdmin, 'discover', workspaceRow.id, { workspaceId: OTHER_WS }),
    );
    expect(mismatched).toBeInstanceOf(NotFoundException);
    expect(responseOf(mismatched)).toEqual(responseOf(missing));
    expect(otherRig.permissions.scopeFor).not.toHaveBeenCalled();

    const sameRig = serviceRig({ installations: [workspaceRow], scope: viewerScope });
    await expect(
      sameRig.service.requireInstallation(viewer, 'discover', workspaceRow.id, { workspaceId: WS }),
    ).resolves.toBe(workspaceRow);
  });

  it('a shared turn hides the owner personal installation like a missing id', async () => {
    const missing = await errorOf(serviceRig().service.requireInstallation(viewer, 'discover', 'missing-id'));
    const row = installationRow({ id: 'inst-owner', targetKind: 'personal', workspaceId: WS, ownerId: OWNER, projectId: null });
    const rig = serviceRig({ installations: [row], scope: ownerScope });
    const error = await errorOf(rig.service.requireInstallation(owner, 'discover', row.id, { shared: true }));
    expect(error).toBeInstanceOf(NotFoundException);
    expect(responseOf(error)).toEqual(responseOf(missing));
  });

  it('a built-in row without a workspace option refuses as invalid-target, without asking scopeFor', async () => {
    const row = installationRow({ id: 'inst-built-in', targetKind: 'built-in', workspaceId: null, projectId: null, ownerId: null });
    const rig = serviceRig({ installations: [row] });
    const error = await errorOf(rig.service.requireInstallation(viewer, 'discover', row.id));

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(responseOf(error)).toMatchObject({ statusCode: 403, reason: 'invalid-target' });
    expect(rig.permissions.scopeFor).not.toHaveBeenCalled();
  });

  it('a built-in row is discoverable by any member of the context workspace, never manageable, execute needs bypass', async () => {
    const row = installationRow({ id: 'inst-built-in', targetKind: 'built-in', workspaceId: null, projectId: null, ownerId: null });
    const rig = serviceRig({ installations: [row], scope: viewerScope });
    await expect(rig.service.requireInstallation(viewer, 'discover', row.id, { workspaceId: WS })).resolves.toBe(row);
    const execute = await errorOf(rig.service.requireInstallation(viewer, 'execute', row.id, { workspaceId: WS }));
    expect(responseOf(execute)).toMatchObject({ statusCode: 403, reason: 'not-manager' });

    const adminRig = serviceRig({ installations: [row], scope: platformScope });
    const manage = await errorOf(adminRig.service.requireInstallation(platformAdmin, 'manage', row.id, { workspaceId: WS }));
    expect(responseOf(manage)).toMatchObject({ statusCode: 403, reason: 'built-in-release-managed' });

    const devRig = serviceRig({ installations: [row], scope: devScope });
    await expect(devRig.service.requireInstallation(dev, 'execute', row.id, { workspaceId: WS })).resolves.toBe(row);
  });

  it('a built-in row is not-member for a removed membership: discover hides it like a missing id', async () => {
    const row = installationRow({ id: 'inst-built-in', targetKind: 'built-in', workspaceId: null, projectId: null, ownerId: null });
    const rig = serviceRig({ installations: [row], scope: new ForbiddenException('not a member') });
    const error = await errorOf(rig.service.requireInstallation(editor, 'discover', row.id, { workspaceId: WS }));
    expect(error).toBeInstanceOf(NotFoundException);
  });

  it('a row whose ids do not match its kind is invalid-target', async () => {
    const mismatched = installationRow({ id: 'inst-bad', targetKind: 'workspace', ownerId: 'extra' });
    const rig = serviceRig({ installations: [mismatched] });
    const error = await errorOf(rig.service.requireInstallation(viewer, 'discover', mismatched.id));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(responseOf(error)).toMatchObject({ statusCode: 403, reason: 'invalid-target' });

    const unknown = installationRow({ id: 'inst-unknown', targetKind: 'org' });
    const unknownRig = serviceRig({ installations: [unknown] });
    const unknownError = await errorOf(unknownRig.service.requireInstallation(viewer, 'discover', unknown.id));
    expect(responseOf(unknownError)).toMatchObject({ statusCode: 403, reason: 'invalid-target' });
  });
});

describe('SkillPolicyService.requireVersion', () => {
  it.each(['load', 'read-file', 'execute'] as const)('refuses %s on disabled installations and stale version pins', async action => {
    const version = versionRow();
    const row = { ...installationRow(), activeVersionId: version.id, enabled: false };
    const rig = serviceRig({ installations: [row], versions: [version], scope: platformScope });
    await expect(rig.service.requireInstallation(platformAdmin, action, row.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(rig.service.requireVersion(platformAdmin, action, version.id)).rejects.toBeInstanceOf(NotFoundException);
    row.enabled = true;
    await expect(rig.service.requireVersion(platformAdmin, action, version.id)).resolves.toBe(version);
    row.activeVersionId = 'new-version';
    await expect(rig.service.requireVersion(platformAdmin, action, version.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a missing version is NotFound, and a hidden one is the same NotFound shape', async () => {
    const missing = await errorOf(serviceRig().service.requireVersion(viewer, 'discover', 'missing-ver'));

    const row = installationRow({ id: 'inst-1', targetKind: 'personal', workspaceId: WS, ownerId: OWNER, projectId: null });
    const version = versionRow({ installationId: row.id });
    const hiddenRig = serviceRig({ installations: [row], versions: [version] });
    const hidden = await errorOf(hiddenRig.service.requireVersion(viewer, 'discover', version.id));

    expect(missing).toBeInstanceOf(NotFoundException);
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));
  });

  it('a version whose installation row is missing reads like a missing version', async () => {
    const missing = await errorOf(serviceRig().service.requireVersion(viewer, 'discover', 'missing-ver'));
    const version = versionRow();
    const orphanRig = serviceRig({ versions: [version] });
    const orphan = await errorOf(orphanRig.service.requireVersion(viewer, 'discover', version.id));

    expect(orphan).toBeInstanceOf(NotFoundException);
    expect(responseOf(orphan)).toEqual(responseOf(missing));
  });

  it('a visible version returns; a visible version refusing the action is Forbidden with the reason', async () => {
    const row = installationRow();
    const version = versionRow({ installationId: row.id });
    const rig = serviceRig({ installations: [row], versions: [version], scope: viewerScope });
    await expect(rig.service.requireVersion(viewer, 'discover', version.id)).resolves.toBe(version);

    const error = await errorOf(rig.service.requireVersion(viewer, 'manage', version.id));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(responseOf(error)).toMatchObject({ statusCode: 403, reason: 'not-admin' });
  });

  it('a built-in version without a workspace option refuses as invalid-target; with one it resolves', async () => {
    const row = installationRow({ id: 'inst-built-in', targetKind: 'built-in', workspaceId: null, projectId: null, ownerId: null });
    const version = versionRow({ installationId: row.id });
    const rig = serviceRig({ installations: [row], versions: [version], scope: viewerScope });

    const refused = await errorOf(rig.service.requireVersion(viewer, 'discover', version.id));
    expect(refused).toBeInstanceOf(ForbiddenException);
    expect(responseOf(refused)).toMatchObject({ statusCode: 403, reason: 'invalid-target' });

    await expect(rig.service.requireVersion(viewer, 'discover', version.id, { workspaceId: WS })).resolves.toBe(version);
  });

  it('a version inherits its installation target: the owner reads it, a removed member gets NotFound', async () => {
    const row = installationRow({ id: 'inst-owner', targetKind: 'personal', workspaceId: WS, ownerId: OWNER, projectId: null });
    const version = versionRow({ installationId: row.id });

    const ownerRig = serviceRig({ installations: [row], versions: [version], scope: ownerScope });
    await expect(ownerRig.service.requireVersion(owner, 'manage', version.id)).resolves.toBe(version);

    const removedRig = serviceRig({
      installations: [row],
      versions: [version],
      scope: new ForbiddenException('not a member'),
    });
    const error = await errorOf(removedRig.service.requireVersion(owner, 'discover', version.id));
    expect(error).toBeInstanceOf(NotFoundException);
  });
});

// --- the real permission services: workspace gate and inspection entitlement ---

type Where = {
  resourceType?: string;
  resourceId?: { in?: string[] };
  OR?: { subjectType?: string; subjectId?: string | { in?: string[] } }[];
};
type TestGrant = { resourceId: string; subjectType: 'user' | 'group'; subjectId: string; level: string; resourceType?: string };

const readKeyPerson = person({
  mode: 'api-key',
  apiKey: { id: 'k-read', scope: 'read', workspaceId: null } as never,
});
const captureKeyPerson = person({
  mode: 'api-key',
  apiKey: { id: 'k-capture', scope: 'capture', workspaceId: null } as never,
});
const writeKeyPerson = person({
  mode: 'api-key',
  apiKey: { id: 'k-write', scope: 'write', workspaceId: null } as never,
});
const passwordSessionPerson = person({
  mode: 'session',
  sessionId: 's-pw',
  authMethod: 'password',
  sessionCreatedAt: new Date().toISOString(),
});

function realRig(
  world: {
    role?: string | null;
    deletedAt?: Date | null;
    workspacePresent?: boolean;
    groups?: string[];
    grants?: TestGrant[];
    projectRestricted?: boolean;
    auth?: {
      ssoEnabled?: boolean;
      ssoEnforced?: boolean;
      allowApiKeys?: boolean | null;
      sessionMaxAgeHours?: number | null;
      authMode?: string;
    };
    installations?: InstallationRow[];
    versions?: VersionRow[];
  } = {},
) {
  const role = world.role === undefined ? 'viewer' : world.role;
  const projects = [{ id: PROJECT, name: 'Skills', workspaceId: WS, restricted: world.projectRestricted ?? false }];
  const grants = world.grants ?? [];
  const installations = new Map((world.installations ?? []).map((row) => [row.id, row]));
  const versions = new Map((world.versions ?? []).map((row) => [row.id, row]));
  const prisma = {
    workspace: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        world.workspacePresent === false || where.id !== WS ? null : { id: WS, deletedAt: world.deletedAt ?? null },
      ),
    },
    workspaceMember: {
      findUnique: vi.fn(
        async ({ where }: { where: { workspaceId_userId: { workspaceId: string; userId: string } } }) =>
          role && where.workspaceId_userId.workspaceId === WS && where.workspaceId_userId.userId === USER
            ? { role, trustedOperator: false, capabilities: [] }
            : null,
      ),
    },
    userGroupMember: {
      findMany: vi.fn(async () => (world.groups ?? []).map((groupId) => ({ groupId }))),
    },
    accessGrant: {
      findMany: vi.fn(async ({ where }: { where: Where }) =>
        grants
          .filter((g) => {
            if (where.resourceType && (g.resourceType ?? 'project') !== where.resourceType) return false;
            if (where.resourceId?.in && !where.resourceId.in.includes(g.resourceId)) return false;
            if (where.OR) {
              return where.OR.some(
                (c) =>
                  c.subjectType === g.subjectType &&
                  (typeof c.subjectId === 'string' ? c.subjectId === g.subjectId : c.subjectId?.in?.includes(g.subjectId)),
              );
            }
            return true;
          })
          .map((g) => ({ ...g, resourceType: g.resourceType ?? 'project' })),
      ),
    },
    document: { findMany: vi.fn(async () => []) },
    project: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => projects.find((p) => p.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: { where: { workspaceId?: string; restricted?: boolean } }) =>
        projects.filter(
          (p) => (!where.workspaceId || p.workspaceId === where.workspaceId) && (!where.restricted || p.restricted),
        ),
      ),
    },
    workspaceSettings: {
      findUnique: vi.fn(async () =>
        world.auth
          ? {
              ssoEnforced: world.auth.ssoEnforced ?? false,
              allowApiKeys: world.auth.allowApiKeys ?? null,
              allowPasswordForAdmins: null,
              sessionMaxAgeHours: world.auth.sessionMaxAgeHours ?? null,
              updatedAt: new Date(),
            }
          : null,
      ),
    },
    identityProvider: {
      findMany: vi.fn(async () => (world.auth?.ssoEnforced ? [{ id: 'provider-1', name: 'Corp SSO' }] : [])),
    },
    skillInstallation: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => installations.get(where.id) ?? null),
    },
    skillPackageVersion: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => versions.get(where.id) ?? null),
    },
  };
  const env: Record<string, unknown> = {
    AUTH_SSO_ENABLED: world.auth?.ssoEnabled ?? false,
    AUTH_MODE: world.auth?.authMode ?? 'api-key',
    AUTH_SESSION_TTL_HOURS: 720,
    ACL_DENY_LIST_MAX: 5000,
  };
  const config = { get: (key: string) => env[key] };
  const audit = { record: vi.fn(async () => undefined) };
  const policy = new AuthPolicyService(prisma as never, config as never, audit as never);
  const access = new AccessService(prisma as never, policy, noAccessCache());
  const editing = {
    policy: vi.fn(async () => ({ publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } })),
  };
  const permissions = new PermissionService(
    prisma as never,
    access,
    audit as never,
    config as never,
    editing as never,
    noAccessCache(),
  );
  const service = new SkillPolicyService(prisma as never, permissions, access);
  return { service, prisma, policy, access, permissions };
}

describe('SkillPolicyService with the real permission services', () => {
  it('a tombstoned workspace refuses its still-present admin membership and maps ID refusals to the hidden 404', async () => {
    const row = installationRow();
    const rig = realRig({ role: 'admin', deletedAt: new Date('2026-01-01T00:00:00Z'), installations: [row] });
    await expect(rig.service.decide(workspaceAdmin, 'manage', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    await expect(rig.service.decide(workspaceAdmin, 'discover', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(rig.prisma.workspace.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: WS } }));
    // Privacy gate first, then refuse even a still-present member at the tombstone.
    expect(rig.prisma.workspaceMember.findUnique).toHaveBeenCalledBefore(rig.prisma.workspace.findUnique);

    const missing = await errorOf(realRig().service.requireInstallation(workspaceAdmin, 'manage', 'missing-id'));
    const hidden = await errorOf(rig.service.requireInstallation(workspaceAdmin, 'manage', row.id));
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));
    expect(JSON.stringify(responseOf(hidden))).not.toContain(row.id);
  });

  it('a workspace sign-in policy refusal hides a key and a password session in decide and in ID operations', async () => {
    const keyRig = realRig({
      role: 'viewer',
      auth: { ssoEnabled: true, ssoEnforced: true, allowApiKeys: false, authMode: 'api-key' },
    });
    await expect(keyRig.service.decide(readKeyPerson, 'discover', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'not-member',
    });
    expect(keyRig.prisma.workspaceSettings.findUnique).toHaveBeenCalled();

    const sessionAuth = { ssoEnabled: true, ssoEnforced: true, allowApiKeys: true, authMode: 'api-key' };
    const sessionRig = realRig({ role: 'viewer', auth: sessionAuth });
    await expect(
      sessionRig.service.decide(passwordSessionPerson, 'discover', workspaceTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: false, reason: 'not-member' });
    expect(sessionRig.prisma.workspaceSettings.findUnique).toHaveBeenCalled();

    const row = installationRow();
    const idRig = realRig({ role: 'viewer', auth: sessionAuth, installations: [row] });
    const missing = await errorOf(realRig().service.requireInstallation(passwordSessionPerson, 'discover', 'missing-id'));
    const hidden = await errorOf(idRig.service.requireInstallation(passwordSessionPerson, 'discover', row.id));
    expect(hidden).toBeInstanceOf(NotFoundException);
    expect(responseOf(hidden)).toEqual(responseOf(missing));
  });

  it('a live workspace with no policy still allows the admin to manage and the viewer to discover', async () => {
    const adminRig = realRig({ role: 'admin' });
    await expect(adminRig.service.decide(workspaceAdmin, 'manage', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    expect(adminRig.prisma.workspace.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: WS } }));

    const viewerRig = realRig({ role: 'viewer' });
    await expect(viewerRig.service.decide(viewer, 'discover', workspaceTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
  });

  it('a read or capture key with workspace-admin entitlement inspects a visible project; manage and execute stay write-only', async () => {
    for (const [principal, reason] of [
      [readKeyPerson, 'key-read-only'],
      [captureKeyPerson, 'key-capture'],
    ] as const) {
      const rig = realRig({ role: 'admin' });
      await expect(rig.service.decide(principal, 'inspect-candidate', projectTarget(), { workspaceId: WS })).resolves.toEqual({
        allowed: true,
        reason: 'allowed',
      });
      await expect(rig.service.decide(principal, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
        allowed: false,
        reason,
      });
      await expect(rig.service.decide(principal, 'execute', projectTarget(), { workspaceId: WS })).resolves.toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it('inspection still needs the manager entitlement: a direct or group manage grant passes, no grant and a viewer grant do not', async () => {
    const direct: TestGrant = { resourceId: PROJECT, subjectType: 'user', subjectId: USER, level: 'manage' };
    const grantedRig = realRig({ role: 'editor', grants: [direct] });
    await expect(
      grantedRig.service.decide(readKeyPerson, 'inspect-candidate', projectTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: true, reason: 'allowed' });
    await expect(grantedRig.service.decide(readKeyPerson, 'manage', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'key-read-only',
    });

    const deniedRig = realRig({ role: 'editor' });
    await expect(
      deniedRig.service.decide(readKeyPerson, 'inspect-candidate', projectTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: false, reason: 'not-manager' });

    const viewerGrantRig = realRig({ role: 'viewer', grants: [direct] });
    await expect(
      viewerGrantRig.service.decide(readKeyPerson, 'inspect-candidate', projectTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: false, reason: 'not-manager' });

    const groupGrant: TestGrant = { resourceId: PROJECT, subjectType: 'group', subjectId: 'g1', level: 'manage' };
    const groupRig = realRig({ role: 'editor', grants: [groupGrant], groups: ['g1'] });
    await expect(
      groupRig.service.decide(captureKeyPerson, 'inspect-candidate', projectTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: true, reason: 'allowed' });
  });

  it('inspection entitlement still respects key pins and the workspace sign-in policy', async () => {
    const workspacePinned = person({
      mode: 'api-key',
      apiKey: { id: 'k-pin', scope: 'read', workspaceId: OTHER_WS } as never,
    });
    const projectPinned = person({
      mode: 'api-key',
      apiKey: { id: 'k-project-pin', scope: 'read', workspaceId: null, projectIds: [OTHER_PROJECT] } as never,
    });
    const pinRig = realRig({ role: 'admin' });
    await expect(pinRig.service.decide(workspacePinned, 'inspect-candidate', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'key-workspace',
    });
    await expect(pinRig.service.decide(projectPinned, 'inspect-candidate', projectTarget(), { workspaceId: WS })).resolves.toEqual({
      allowed: false,
      reason: 'key-project',
    });

    const policyRig = realRig({
      role: 'admin',
      auth: { ssoEnabled: true, ssoEnforced: true, allowApiKeys: false, authMode: 'api-key' },
    });
    await expect(
      policyRig.service.decide(readKeyPerson, 'inspect-candidate', projectTarget(), { workspaceId: WS }),
    ).resolves.toEqual({ allowed: false, reason: 'not-member' });
  });

  it('ID operations use the same inspection entitlement and keep manage write-only', async () => {
    const row = installationRow({ id: 'inst-project', targetKind: 'project', projectId: PROJECT });
    const rig = realRig({ role: 'admin', installations: [row] });
    await expect(rig.service.requireInstallation(readKeyPerson, 'inspect-candidate', row.id)).resolves.toBe(row);

    const denied = await errorOf(rig.service.requireInstallation(readKeyPerson, 'manage', row.id));
    expect(denied).toBeInstanceOf(ForbiddenException);
    expect(responseOf(denied)).toMatchObject({ statusCode: 403, reason: 'key-read-only' });

    const writeKeyRig = realRig({ role: 'admin', installations: [row] });
    await expect(writeKeyRig.service.requireInstallation(writeKeyPerson, 'manage', row.id)).resolves.toBe(row);
  });

  it('the entitlement check itself keeps the write-key ceiling off for inspection only, plus key pins and workspace policy', async () => {
    const rig = realRig({ role: 'admin' });
    await expect(rig.permissions.requireProjectManage(readKeyPerson, PROJECT, { requireWriteKey: false })).resolves.toBeUndefined();
    await expect(rig.permissions.requireProjectManage(readKeyPerson, PROJECT)).rejects.toThrow(/apiKeyReadOnly/);
    await expect(
      rig.permissions.requireProjectManage(captureKeyPerson, PROJECT, { requireWriteKey: false }),
    ).resolves.toBeUndefined();
    await expect(rig.permissions.requireProjectManage(captureKeyPerson, PROJECT)).rejects.toThrow(/apiKeyCaptureOnly/);

    const pinned = person({
      mode: 'api-key',
      apiKey: { id: 'k-entitlement-pin', scope: 'read', workspaceId: OTHER_WS } as never,
    });
    await expect(
      rig.permissions.requireProjectManage(pinned, PROJECT, { requireWriteKey: false }),
    ).rejects.toThrow(/apiKeyWorkspace/);

    const policyRig = realRig({
      role: 'admin',
      auth: { ssoEnabled: true, ssoEnforced: true, allowApiKeys: false, authMode: 'api-key' },
    });
    await expect(
      policyRig.permissions.requireProjectManage(readKeyPerson, PROJECT, { requireWriteKey: false }),
    ).rejects.toThrow(/apiKeysBlocked/);
  });
});
