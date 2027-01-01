import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AccessService } from '../src/auth/access.service.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import { MemoryAccessService } from '../src/memory/memory-access.service.js';
import type { AccessScope } from '../src/permissions/access-scope.js';
import { noAccessCache } from './access-cache-fakes.js';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';

const keyed = (
  apiKey: Partial<NonNullable<Principal['apiKey']>>,
): Principal => ({
  ...DEV_PRINCIPAL,
  mode: 'api-key',
  isAdmin: false,
  userId: 'u1',
  apiKey: { id: 'k1', scope: 'write', workspaceId: WS, ...apiKey },
});

const scope = (over: Partial<AccessScope> = {}): AccessScope => ({
  workspaceId: WS,
  userId: 'u1',
  role: 'editor',
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set(),
  denied: new Set(),
  granted: new Set(),
  ...over,
});

function service(
  opts: {
    off?: 'server' | 'workspace';
    bank?: { projectId: string | null; ownerId?: string | null } | null;
    restricted?: boolean;
    scope?: AccessScope;
  } = {},
) {
  const prisma = {
    workspace: { findUnique: vi.fn(async () => ({ id: WS, deletedAt: null })) },
    workspaceMember: {
      findUnique: vi.fn(async () => ({
        role: 'editor',
        trustedOperator: false,
      })),
    },
    memoryBank: {
      findUnique: vi.fn(async () =>
        opts.bank ? { id: 'b1', bankId: 'agent', ...opts.bank } : null,
      ),
    },
    project: {
      findMany: vi.fn(async () => [{ id: PROJECT, restricted: !!opts.restricted }]),
    },
  };
  // The real key rule and role ladder, over a fake roster: the resolver must ask them, not restate them.
  const access = new AccessService(
    prisma as never,
    { enforce: vi.fn() } as never,
    noAccessCache(),
  );
  const features = {
    unavailable: () => (opts.off === 'server' ? ['memory'] : []),
    require: vi.fn(async () => {
      if (opts.off === 'workspace') throw new NotFoundException('off');
    }),
  };
  const permissions = { scopeFor: vi.fn(async () => opts.scope ?? scope()) };
  return {
    prisma,
    features,
    svc: new MemoryAccessService(
      prisma as never,
      access,
      features as never,
      permissions as never,
    ),
  };
}

describe('memory request resolver (#986)', () => {
  it('means the key’s pinned workspace, and refuses a key or session with none', async () => {
    expect(
      (await service().svc.caller(keyed({}), undefined, 'viewer')).workspaceId,
    ).toBe(WS);
    await expect(
      service().svc.caller(keyed({ workspaceId: null }), undefined, 'viewer'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service().svc.caller(
        { ...keyed({}), apiKey: undefined, mode: 'session' },
        WS,
        'viewer',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never reads a workspace header from a key, and needs one under AUTH_MODE=none', async () => {
    expect(
      (await service().svc.caller(keyed({}), OTHER, 'viewer')).workspaceId,
    ).toBe(WS);
    expect(
      (await service().svc.caller(DEV_PRINCIPAL, OTHER, 'editor')).workspaceId,
    ).toBe(OTHER);
    await expect(
      service().svc.caller(DEV_PRINCIPAL, undefined, 'viewer'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service().svc.caller(DEV_PRINCIPAL, 'not-a-uuid', 'viewer'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('lets a write key retain, a capture key only where the route says so, a read key never', async () => {
    await expect(
      service().svc.caller(keyed({}), undefined, 'editor'),
    ).resolves.toBeTruthy();
    await expect(
      service().svc.caller(keyed({ scope: 'capture' }), undefined, 'editor', {
        capture: true,
      }),
    ).resolves.toBeTruthy();
    await expect(
      service().svc.caller(keyed({ scope: 'capture' }), undefined, 'editor'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service().svc.caller(keyed({ scope: 'read' }), undefined, 'editor', {
        capture: true,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service().svc.caller(keyed({ scope: 'read' }), undefined, 'viewer'),
    ).resolves.toBeTruthy();
  });

  it('answers 404 with the server ceiling off before reading anything, and with the section off', async () => {
    const off = service({ off: 'server' });
    await expect(
      off.svc.caller(keyed({ workspaceId: null }), undefined, 'viewer'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(off.prisma.workspace.findUnique).not.toHaveBeenCalled();
    await expect(
      service({ off: 'workspace' }).svc.caller(keyed({}), undefined, 'viewer'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('hides a bank bound to a restricted project from a scope the project denies', async () => {
    const caller = (s: AccessScope) => ({
      principal: keyed({}),
      workspaceId: WS,
      scope: s,
    });
    const bound = { bank: { projectId: PROJECT }, restricted: true };
    await expect(
      service(bound).svc.bank(
        caller(scope({ denied: new Set([PROJECT]) })),
        'agent',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    // Hidden is not absent: `find` must not report it as free to create.
    await expect(
      service(bound).svc.find(
        caller(scope({ denied: new Set([PROJECT]) })),
        'agent',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(bound).svc.bank(caller(scope()), 'agent'),
    ).resolves.toMatchObject({ bankId: 'agent' });
    await expect(
      service({ bank: null }).svc.find(caller(scope()), 'agent'),
    ).resolves.toBeNull();
    await expect(
      service().svc.find(caller(scope()), 'bad\nid'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('hides missing projects and stale reserved identities even on direct reads', async () => {
    const { svc } = service();
    const rows = [
      { bankId: 'project:' + OTHER, projectId: OTHER, agentKey: null, ownerId: null },
      { bankId: 'project:' + PROJECT, projectId: null, agentKey: null, ownerId: null },
      { bankId: 'agent:codex:user:u1', projectId: null, agentKey: null, ownerId: null },
    ];
    expect(await svc.visible(scope({ bypass: true }), rows)).toEqual([]);
  });

  it('keeps a personal bank owner-only even for an admin scope', async () => {
    const caller = (s: AccessScope) => ({
      principal: keyed({}),
      workspaceId: WS,
      scope: s,
    });
    const personal = { bank: { projectId: null, ownerId: 'somebody-else' } };
    await expect(
      service(personal).svc.bank(caller(scope({ bypass: true })), 'agent'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(personal).svc.bank(
        caller(scope({ userId: 'somebody-else' })),
        'agent',
      ),
    ).resolves.toMatchObject({ bankId: 'agent' });
  });
});

describe('external session project selection (#1830)', () => {
  it('uses one authorized project, ignores duplicate connectors and never guesses after an invalid explicit selection', async () => {
    const repo = 'git@example.test:org/repo.git';
    const config = { repoUrl: 'https://example.test/org/repo' };
    const connectors = [{ projectId: PROJECT, config }, { projectId: PROJECT, config }];
    const prisma = {
      codeBinding: { findMany: async () => [
        { projectId: PROJECT, project: { id: PROJECT, workspaceId: WS }, folder: '', repository: { id: 'r', repoUrl: 'https://example.test/org/code', submodules: [] } },
        { projectId: OTHER, documentId: 'd', document: { projectId: OTHER }, project: { id: OTHER, workspaceId: WS }, folder: '',
          repository: { id: 's', repoUrl: 'https://example.test/org/code', submodules: [] } },
      ] },
      connector: { findMany: vi.fn(async () => connectors) },
      project: { findMany: vi.fn(async ({ where }) => [PROJECT, OTHER].filter((id) => where.id.in.includes(id)).map((id) => ({ id, restricted: id === OTHER }))) },
    };
    const access = new MemoryAccessService(prisma as never, {} as never, {} as never, {} as never);
    const caller = { principal: keyed({}), workspaceId: WS, scope: scope() };
    expect(await access.sessionProject(caller, {})).toBeNull();
    expect(await access.sessionProject(caller, { repo: 'git@example.test:org/code.git' })).toBe(PROJECT);
    expect(await access.sessionProject(caller, { repo: 'git@example.test:org/missing.git' })).toBeNull();
    expect(await access.sessionProject(caller, { repo })).toBe(PROJECT);
    expect(prisma.connector.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS, enabled: true }) }));
    expect(await access.sessionProject(caller, { repo, projectId: WS })).toBeNull();
    connectors.push({ projectId: OTHER, config });
    expect(await access.sessionProject(caller, { repo })).toBeNull();
    expect(await access.sessionProject(caller, { repo, projectId: OTHER })).toBe(OTHER);
    caller.scope = scope({ denied: new Set([OTHER]) });
    expect(await access.sessionProject(caller, { repo, projectId: OTHER })).toBeNull();
    expect(await access.sessionProject(caller, { repo })).toBe(PROJECT);
    caller.principal = keyed({ projectIds: [OTHER] });
    expect(await access.sessionProject(caller, { repo })).toBeNull();
  });
});

describe('withinProjectAudience (doc 80: copying a turn into a project bank)', () => {
  const DOC = '55555555-5555-4555-8555-555555555555';
  const audience = (nodes: { projects: string[]; docs: string[] }) =>
    new MemoryAccessService(
      {
        project: { findMany: vi.fn(async () => nodes.projects.map((id) => ({ id }))) },
        document: { findMany: vi.fn(async () => nodes.docs.map((id) => ({ id }))) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );

  it('passes only when every restricted node besides the project is already denied', async () => {
    // Nothing restricted: anyone's turn fits any project.
    expect(await audience({ projects: [], docs: [] }).withinProjectAudience(scope({ bypass: true }), PROJECT)).toBe(true);
    // The project itself restricted: its own members are its audience.
    expect(await audience({ projects: [PROJECT], docs: [] }).withinProjectAudience(scope(), PROJECT)).toBe(true);
    // A restricted page the asker can open: their turn may carry it, so it stays out.
    expect(await audience({ projects: [PROJECT], docs: [DOC] }).withinProjectAudience(scope(), PROJECT)).toBe(false);
    expect(await audience({ projects: [OTHER], docs: [] }).withinProjectAudience(scope(), PROJECT)).toBe(false);
    // …unless it is denied to them.
    expect(await audience({ projects: [OTHER], docs: [DOC] }).withinProjectAudience(scope({ denied: new Set([OTHER, DOC]) }), PROJECT)).toBe(true);
    // An admin sees everything restricted, so never passes while anything else is.
    expect(await audience({ projects: [], docs: [DOC] }).withinProjectAudience(scope({ bypass: true, denied: new Set([DOC]) }), PROJECT)).toBe(false);
  });
});
