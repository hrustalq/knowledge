import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AccessPolicyRegistry, POLICY_NAMES, type PolicyContext } from '../src/permissions/access-policy.js';
import { AccessPoliciesService } from '../src/permissions/access-policies.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { AccessService } from '../src/auth/access.service.js';
import type { Principal } from '../src/auth/principal.js';
import { ProjectScaffoldAccessPolicies } from '../src/projects/project-scaffold-core.module.js';
import { WebSourceAccessPolicies } from '../src/connectors/connectors.module.js';
import { noAuthPolicy } from './auth-policy-fakes.js';
import { noAccessCache } from './access-cache-fakes.js';

/**
 * The `@Policy` registry (#1651): one allow and one deny per policy, driven
 * through the real `AccessService`/`PermissionService` over a fake Prisma, so
 * a refusal is the one the route returned before — the class, the message and
 * the flat extras (`canRequestAccess`/`resourceType`/`resourceId` for a
 * member, a 404 for a guest).
 *
 * The two domain policies are registered by the providers that ship them
 * (`ProjectScaffoldCoreModule`, `ConnectorsModule`), so they are exercised
 * through those classes rather than a re-registration in the spec.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ROOT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHILD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ALICE = '44444444-4444-4444-8444-444444444444';
const TEMPLATE_PROJECT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const TEMPLATE_WORKSPACE = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const TERM_PROJECT = '12121212-1212-4212-8212-121212121212';
const TERM_WORKSPACE = '13131313-1313-4313-8313-131313131313';
const OTHER_WS = '14141414-1414-4414-8414-141414141414';

const alice: Principal = {
  userId: ALICE,
  email: 'alice@x.test',
  displayName: 'Alice',
  avatarUrl: null,
  mode: 'session',
  isAdmin: false,
  locale: 'en',
};

const admin: Principal = { ...alice, isAdmin: true };
const GUEST_ID = '55555555-5555-4555-8555-555555555555';
const guest: Principal = { ...alice, userId: GUEST_ID };

interface Harness {
  registry: AccessPolicyRegistry;
  access: AccessService;
  permissions: PermissionService;
  prisma: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
  ctx: (over?: Partial<PolicyContext>) => PolicyContext;
}

/**
 * A fake PG the real services read through: Alice as `role` in WS, CHILD
 * restricted, one template of each scope, one glossary term of each scope.
 * `restrictedProject` also restricts PROJECT, for `requireCreateUnder`'s
 * project branch.
 */
function harness(opts: { role?: string; restrictedProject?: boolean; grants?: { resourceId: string; subjectType?: string; subjectId?: string; level?: string }[] } = {}): Harness {
  const role = opts.role ?? 'editor';
  const grants = opts.grants ?? [];
  const docs = [
    { id: ROOT, workspaceId: WS, title: 'Handbook', projectId: PROJECT, path: `/${ROOT}/`, restricted: false },
    { id: CHILD, workspaceId: WS, title: 'Salaries', projectId: PROJECT, path: `/${ROOT}/${CHILD}/`, restricted: true },
  ];
  const projects = [{ id: PROJECT, name: 'People', workspaceId: WS, restricted: opts.restrictedProject ?? false }];
  const templates: Record<string, { workspaceId: string; projectId: string | null; builtInKey: string | null }> = {
    [TEMPLATE_PROJECT]: { workspaceId: WS, projectId: PROJECT, builtInKey: null },
    [TEMPLATE_WORKSPACE]: { workspaceId: WS, projectId: null, builtInKey: null },
  };
  const terms: Record<string, { workspaceId: string; projectId: string | null }> = {
    [TERM_PROJECT]: { workspaceId: WS, projectId: PROJECT },
    [TERM_WORKSPACE]: { workspaceId: WS, projectId: null },
  };
  /**
   * What PostgreSQL does with a predicate: apply it when the query carries it,
   * ignore it when it does not. Never apply a filter the production line never
   * asked for — a fake that scopes itself makes the foreign-workspace cases
   * pass with the production filter deleted.
   */
  const scoped = <T extends { workspaceId: string }>(row: T, where: { workspaceId?: string }): T | null =>
    where.workspaceId === undefined || where.workspaceId === row.workspaceId ? row : null;
  const prisma = {
    workspace: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === WS ? { deletedAt: null } : null)) },
    workspaceMember: {
      findUnique: vi.fn(async ({ where }: { where: { workspaceId_userId: { workspaceId: string; userId: string } } }) =>
        where.workspaceId_userId.workspaceId === WS
          ? { role: where.workspaceId_userId.userId === GUEST_ID ? 'guest' : role, trustedOperator: false }
          : null,
      ),
    },
    userGroupMember: { findMany: vi.fn(async () => []) },
    accessGrant: {
      findMany: vi.fn(async ({ where }: { where: { resourceId?: { in: string[] }; OR?: unknown } }) =>
        where.resourceId ? grants.filter((g) => where.resourceId!.in.includes(g.resourceId)) : grants,
      ),
    },
    document: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => docs.find((d) => d.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: { where: { workspaceId?: string; restricted?: boolean; id?: { in: string[] } } }) =>
        where.restricted
          ? docs.filter((d) => scoped(d, where) && d.restricted)
          : docs.filter((d) => scoped(d, where) && where.id?.in.includes(d.id)),
      ),
    },
    project: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => projects.find((p) => p.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: { where: { workspaceId?: string; restricted?: boolean } }) =>
        projects.filter((p) => scoped(p, where) && where.restricted && p.restricted),
      ),
    },
    pageTemplate: {
      findUnique: vi.fn(async ({ where }: { where: { id: string; workspaceId?: string } }) => {
        const row = templates[where.id];
        return row ? scoped(row, where) : null;
      }),
    },
    glossaryTerm: {
      findUnique: vi.fn(async ({ where }: { where: { id: string; workspaceId?: string } }) => {
        const row = terms[where.id];
        return row ? scoped(row, where) : null;
      }),
    },
  };
  const access = new AccessService(prisma as never, noAuthPolicy, noAccessCache());
  const permissions = new PermissionService(
    prisma as never,
    access,
    { record: vi.fn(async () => undefined) } as never,
    { get: () => 5000 } as never,
    { policy: vi.fn(async () => ({ historyAudience: { effective: 'everyone' } })) } as never,
    noAccessCache(),
  );
  const registry = new AccessPolicyRegistry();
  const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({
    principal: alice,
    req: {},
    workspaceId: WS,
    params: {},
    body: {},
    query: {},
    access,
    permissions,
    ...over,
  });
  return { registry, access, permissions, prisma, ctx };
}

/** The ten static policies, registered exactly as the shipped service registers them. */
function staticPolicies(h: Harness, notifications: { subjectResource: ReturnType<typeof vi.fn> } = { subjectResource: vi.fn() }) {
  new AccessPoliciesService(h.registry, h.prisma as never, h.access, h.permissions, notifications as never).onModuleInit();
  return notifications;
}

const refusal = async (promise: Promise<void>): Promise<unknown> => promise.then(() => undefined, (e: unknown) => e);

const errorBody = (error: unknown) => (error as ForbiddenException).getResponse();

const expectMember403 = async (promise: Promise<void>, match: Record<string, unknown>) => {
  const error = await refusal(promise);
  expect(error).toBeInstanceOf(ForbiddenException);
  expect(errorBody(error)).toMatchObject({ statusCode: 403, ...match });
  // Never a title: a refusal must not become a way to read what it withholds.
  expect(JSON.stringify(errorBody(error))).not.toContain('Salaries');
  expect(JSON.stringify(errorBody(error))).not.toContain('People');
};

const expectGuest404 = async (promise: Promise<void>) => {
  const error = await refusal(promise);
  expect(error).toBeInstanceOf(NotFoundException);
  // The same 404 body the route answered: the catalogue key, and never the title.
  expect((error as NotFoundException).getResponse()).toMatchObject({
    statusCode: 404,
    error: 'Not Found',
    message: expect.stringMatching(/^error\.(document|project)\.notFound$/),
  });
  expect(JSON.stringify((error as NotFoundException).getResponse())).not.toContain('Salaries');
};

describe('template-scope-admin', () => {
  it('lets a project template through the editor route', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('template-scope-admin', h.ctx({ params: { id: TEMPLATE_PROJECT } }))).resolves.toBeUndefined();
  });

  it('refuses a workspace-wide template to an editor, as the inline `requireRole` did', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('template-scope-admin', h.ctx({ params: { id: TEMPLATE_WORKSPACE } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });

  it('answers create from the body: a project template passes, a workspace template needs admin', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(
      h.registry.run('template-scope-admin', h.ctx({ body: { workspaceId: WS, projectId: PROJECT } })),
    ).resolves.toBeUndefined();
    const error = await refusal(h.registry.run('template-scope-admin', h.ctx({ body: { workspaceId: WS } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });

  it('404s a missing row, and a row from another workspace, with the catalogue key the service used', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('template-scope-admin', h.ctx({ params: { id: SECRET } })));
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).message).toMatch(/error\.template\.notFound/);
    // Scoped by the workspace the guard resolved, never by the id alone.
    const foreign = await refusal(h.registry.run('template-scope-admin', h.ctx({ workspaceId: OTHER_WS, params: { id: TEMPLATE_PROJECT } })));
    expect(foreign).toBeInstanceOf(NotFoundException);
    // The policy's own 404, not a downstream workspace/member refusal that happens to be 404 too.
    expect((foreign as NotFoundException).message).toMatch(/error\.template\.notFound/);
  });
});

describe('glossary-workspace-term-admin', () => {
  it('lets a project term through for an editor who may edit the project', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('glossary-workspace-term-admin', h.ctx({ params: { id: TERM_PROJECT } }))).resolves.toBeUndefined();
  });

  it('refuses a workspace term to an editor', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('glossary-workspace-term-admin', h.ctx({ params: { id: TERM_WORKSPACE } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });

  it('refuses a project term on a project the caller cannot edit, with the page-level body', async () => {
    const h = harness({ restrictedProject: true });
    staticPolicies(h);
    await expectMember403(h.registry.run('glossary-workspace-term-admin', h.ctx({ params: { id: TERM_PROJECT } })), {
      canRequestAccess: true,
      resourceType: 'project',
      resourceId: PROJECT,
    });
  });

  it('answers create from the body: a workspace term needs admin', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('glossary-workspace-term-admin', h.ctx({ body: { workspaceId: WS, projectId: PROJECT } }))).resolves.toBeUndefined();
    const error = await refusal(h.registry.run('glossary-workspace-term-admin', h.ctx({ body: { workspaceId: WS } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });

  it('404s a term that is gone, and one from another workspace, as `projectOfTerm` did', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('glossary-workspace-term-admin', h.ctx({ params: { id: SECRET } })));
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).message).toMatch(/error\.glossary\.notFound/);
    const foreign = await refusal(h.registry.run('glossary-workspace-term-admin', h.ctx({ workspaceId: OTHER_WS, params: { id: TERM_PROJECT } })));
    expect(foreign).toBeInstanceOf(NotFoundException);
    expect((foreign as NotFoundException).message).toMatch(/error\.glossary\.notFound/);
  });
});

describe('glossary-document-view', () => {
  it('lets the suggest path read an open page', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('glossary-document-view', h.ctx({ body: { workspaceId: WS, documentId: ROOT } }))).resolves.toBeUndefined();
  });

  it('refuses a restricted page to a member, and 404s it to a guest', async () => {
    const h = harness();
    staticPolicies(h);
    await expectMember403(h.registry.run('glossary-document-view', h.ctx({ body: { workspaceId: WS, documentId: CHILD } })), {
      canRequestAccess: true,
      resourceType: 'document',
      resourceId: CHILD,
    });
    await expectGuest404(h.registry.run('glossary-document-view', h.ctx({ principal: guest, body: { workspaceId: WS, documentId: CHILD } })));
  });
});

describe('project-scaffold-admin', () => {
  const register = (h: Harness, blueprint: Record<string, unknown>, methodology: string | null = null) => {
    const scaffolder = {
      resolve: vi.fn(async () => blueprint),
      methodologyFor: vi.fn(async () => methodology),
    };
    new ProjectScaffoldAccessPolicies(h.registry, scaffolder as never).onModuleInit();
    return scaffolder;
  };

  it('lets a blueprint without a styleguide through at editor', async () => {
    const h = harness();
    const scaffolder = register(h, { tree: [] });
    await expect(h.registry.run('project-scaffold-admin', h.ctx({ body: { workspaceId: WS } }))).resolves.toBeUndefined();
    // The domain read happens in the policy and again in the handler: the guard
    // must decide before the handler runs.
    expect(scaffolder.resolve).toHaveBeenCalledOnce();
  });

  it('refuses a copied styleguide to an editor, and a linked or nested scaffold does not', async () => {
    const h = harness();
    register(h, { tree: [], conventions: { styleguide: 'Be terse.' } });
    const error = await refusal(h.registry.run('project-scaffold-admin', h.ctx({ body: { workspaceId: WS } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });

  it('does not ask for admin when the styleguide is linked as a methodology or the tree is nested', async () => {
    const linked = harness();
    register(linked, { tree: [], conventions: { styleguide: 'Be terse.' } }, 'engineering');
    await expect(linked.registry.run('project-scaffold-admin', linked.ctx({ body: { workspaceId: WS } }))).resolves.toBeUndefined();

    const nested = harness();
    register(nested, { tree: [], conventions: { styleguide: 'Be terse.' } });
    await expect(nested.registry.run('project-scaffold-admin', nested.ctx({ body: { workspaceId: WS, parentId: ROOT } }))).resolves.toBeUndefined();
  });
});

describe('knowledge-health-admin-bulk', () => {
  it('leaves a non-admin action at the route’s editor', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('knowledge-health-admin-bulk', h.ctx({ body: { workspaceId: WS, action: 'verify' } }))).resolves.toBeUndefined();
  });

  it('refuses archive to an editor', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('knowledge-health-admin-bulk', h.ctx({ body: { workspaceId: WS, action: 'archive' } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });
});

describe('ai-learning-activation-admin', () => {
  it('lets a proposed learning through', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('ai-learning-activation-admin', h.ctx({ body: { workspaceId: WS, status: 'proposed' } }))).resolves.toBeUndefined();
  });

  it('refuses an active learning to an editor', async () => {
    const h = harness();
    staticPolicies(h);
    const error = await refusal(h.registry.run('ai-learning-activation-admin', h.ctx({ body: { workspaceId: WS, status: 'active' } })));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).message).toMatch(/error\.auth\.roleRequired/);
  });
});

describe('project-manage', () => {
  it('lets a workspace admin write a project setting', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('project-manage', h.ctx({ principal: admin, params: { id: PROJECT } }))).resolves.toBeUndefined();
  });

  it('refuses an editor holding no manage grant, with the `requireProjectManage` body', async () => {
    const h = harness();
    staticPolicies(h);
    await expectMember403(h.registry.run('project-manage', h.ctx({ params: { id: PROJECT } })), {
      resourceType: 'project',
      resourceId: PROJECT,
      required: 'manage',
    });
  });
});

describe('document-create-under', () => {
  it('lets an editor place a root page in an open project', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('document-create-under', h.ctx({ body: { workspaceId: WS, projectId: PROJECT } }))).resolves.toBeUndefined();
  });

  it('refuses a restricted project and its node to a member, and 404s them to a guest', async () => {
    const restricted = harness({ restrictedProject: true });
    staticPolicies(restricted);
    await expectMember403(restricted.registry.run('document-create-under', restricted.ctx({ body: { workspaceId: WS, projectId: PROJECT } })), {
      canRequestAccess: true,
      resourceType: 'project',
      resourceId: PROJECT,
    });

    const byParent = harness();
    staticPolicies(byParent);
    await expectMember403(byParent.registry.run('document-create-under', byParent.ctx({ body: { workspaceId: WS, projectId: PROJECT, parentId: CHILD } })), {
      canRequestAccess: true,
      resourceType: 'document',
      resourceId: CHILD,
    });
    await expectGuest404(
      byParent.registry.run('document-create-under', byParent.ctx({ principal: guest, body: { workspaceId: WS, projectId: PROJECT, parentId: CHILD } })),
    );
  });
});

describe('document-publish-manage', () => {
  it('lets an admin publish a draft', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('document-publish-manage', h.ctx({ principal: admin, params: { id: CHILD } }))).resolves.toBeUndefined();
  });

  it('refuses a restricted draft to an editor, and 404s it to a guest', async () => {
    const h = harness();
    staticPolicies(h);
    await expectMember403(h.registry.run('document-publish-manage', h.ctx({ params: { id: CHILD } })), {
      canRequestAccess: true,
      resourceType: 'document',
      resourceId: CHILD,
    });
    await expectGuest404(h.registry.run('document-publish-manage', h.ctx({ principal: guest, params: { id: CHILD } })));
  });

  it('needs manage, not edit: a viewer who may open the page is still refused', async () => {
    // On an unrestricted page a viewer reads and an editor manages, so this is
    // the case that separates `manage` from `edit` — a page-level 403, not none.
    const h = harness({ role: 'viewer' });
    staticPolicies(h);
    await expectMember403(h.registry.run('document-publish-manage', h.ctx({ params: { id: ROOT } })), {
      resourceType: 'document',
      resourceId: ROOT,
      level: 'view',
      required: 'manage',
    });
  });
});

describe('workflow-root-edit', () => {
  it('lets an editor start a run on an open page', async () => {
    const h = harness();
    staticPolicies(h);
    await expect(h.registry.run('workflow-root-edit', h.ctx({ body: { workspaceId: WS, rootDocumentId: ROOT } }))).resolves.toBeUndefined();
  });

  it('refuses a restricted root page to a member, and 404s it to a guest', async () => {
    const h = harness();
    staticPolicies(h);
    await expectMember403(h.registry.run('workflow-root-edit', h.ctx({ body: { workspaceId: WS, rootDocumentId: CHILD } })), {
      canRequestAccess: true,
      resourceType: 'document',
      resourceId: CHILD,
    });
    await expectGuest404(h.registry.run('workflow-root-edit', h.ctx({ principal: guest, body: { workspaceId: WS, rootDocumentId: CHILD } })));
  });

  it('needs edit, not view: a viewer who may open the page is still refused', async () => {
    const h = harness({ role: 'viewer' });
    staticPolicies(h);
    await expectMember403(h.registry.run('workflow-root-edit', h.ctx({ body: { workspaceId: WS, rootDocumentId: ROOT } })), {
      resourceType: 'document',
      resourceId: ROOT,
      level: 'view',
      required: 'edit',
    });
  });
});

describe('notification-subject-view', () => {
  it('lets a viewer watch an open subject', async () => {
    const h = harness();
    const notifications = staticPolicies(h);
    notifications.subjectResource.mockResolvedValue({ type: 'document', id: ROOT });
    await expect(
      h.registry.run('notification-subject-view', h.ctx({ body: { workspaceId: WS, state: 'watching', subjectType: 'document', subjectId: ROOT } })),
    ).resolves.toBeUndefined();
  });

  it('refuses watching a restricted subject, and never checks mute', async () => {
    const h = harness();
    const notifications = staticPolicies(h);
    notifications.subjectResource.mockResolvedValue({ type: 'document', id: CHILD });
    await expectMember403(
      h.registry.run('notification-subject-view', h.ctx({ body: { workspaceId: WS, state: 'watching', subjectType: 'document', subjectId: CHILD } })),
      { canRequestAccess: true, resourceType: 'document', resourceId: CHILD },
    );
    notifications.subjectResource.mockClear();
    await expect(
      h.registry.run('notification-subject-view', h.ctx({ body: { workspaceId: WS, state: 'muted', subjectType: 'document', subjectId: CHILD } })),
    ).resolves.toBeUndefined();
    expect(notifications.subjectResource).not.toHaveBeenCalled();
  });
});

describe('web-source-page-view', () => {
  const register = (h: Harness, documentId: string) => {
    const sources = { treePage: vi.fn(async () => ({ row: { workspaceId: WS }, link: { documentId } })) };
    new WebSourceAccessPolicies(h.registry, sources as never).onModuleInit();
    return sources;
  };

  it('lets a tree recipe read a page the caller may open', async () => {
    const h = harness();
    register(h, ROOT);
    await expect(h.registry.run('web-source-page-view', h.ctx({ params: { id: SECRET }, body: {} }))).resolves.toBeUndefined();
  });

  it('refuses the page it reads to a member, and 404s it to a guest', async () => {
    const h = harness();
    register(h, CHILD);
    await expectMember403(h.registry.run('web-source-page-view', h.ctx({ params: { id: SECRET }, body: { documentId: CHILD } })), {
      canRequestAccess: true,
      resourceType: 'document',
      resourceId: CHILD,
    });
    await expectGuest404(h.registry.run('web-source-page-view', h.ctx({ principal: guest, params: { id: SECRET }, body: { documentId: CHILD } })));
  });
});

describe('the registry', () => {
  it('runs a registered policy and refuses an unregistered name', async () => {
    const h = harness();
    const seen: string[] = [];
    h.registry.register('project-manage', async () => {
      seen.push('project-manage');
    });
    await h.registry.run('project-manage', h.ctx());
    expect(seen).toEqual(['project-manage']);
    // Typed names are the compile-time half; the runtime half is a refusal, not
    // a silently skipped check.
    await expect(h.registry.run('template-scope-admin', h.ctx())).rejects.toThrow('access policy template-scope-admin is not registered');
  });

  it('every shipped name is registered, with no duplicate and no extra', () => {
    const h = harness();
    staticPolicies(h);
    new ProjectScaffoldAccessPolicies(h.registry, { resolve: vi.fn(), methodologyFor: vi.fn() } as never).onModuleInit();
    new WebSourceAccessPolicies(h.registry, { treePage: vi.fn() } as never).onModuleInit();
    // The length as well as the set: a duplicate would be swallowed by the set,
    // and `register` is what actually refuses one (pinned in the registry spec).
    expect(h.registry.names()).toHaveLength(POLICY_NAMES.length);
    expect(new Set(h.registry.names())).toEqual(new Set(POLICY_NAMES));
  });
});
