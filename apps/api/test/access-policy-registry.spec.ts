import { NestFactory } from '@nestjs/core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AclGuard } from '../src/auth/acl.guard.js';
import { ACCESS_META, POLICY_META } from '../src/auth/access.decorator.js';
import type { Principal } from '../src/auth/principal.js';
import { AccessPolicyRegistry, POLICY_NAMES, type PolicyContext, type PolicyName } from '../src/permissions/access-policy.js';
import { AccessPoliciesService } from '../src/permissions/access-policies.service.js';
import { ProjectScaffoldAccessPolicies } from '../src/projects/project-scaffold-core.module.js';
import { WebSourceAccessPolicies } from '../src/connectors/connectors.module.js';

/**
 * The registry's boot contract (#1651): every name in the closed tuple is
 * registered by the API's own module graph, an unknown name throws instead of
 * passing silently, and a `@Policy` never sits on a handler without `@Access`
 * (the guard resolves the workspace through it, so the check would vanish).
 *
 * The graph is built in `preview` mode — no provider is instantiated and no
 * infrastructure is touched — which is enough to prove the three registration
 * providers ship in `AppModule`; their hooks are then run over a fresh
 * registry. The ten static policies register from `AccessPoliciesService`;
 * `project-scaffold-admin` and `web-source-page-view` register from the module
 * that owns their resolver.
 */

const WS = '11111111-1111-4111-8111-111111111111';

type Wrapper = { metatype?: unknown };
type Container = { getModules(): Map<string, { providers: Map<unknown, Wrapper>; controllers: Map<unknown, Wrapper> }> };

beforeAll(() => process.loadEnvFile(new URL('../../../.env.example', import.meta.url)));

async function apiGraph() {
  const { AppModule } = await import('../src/app.module.js');
  const app = await NestFactory.createApplicationContext(AppModule, { preview: true, logger: false, abortOnError: false });
  const container = (app as unknown as { container: Container }).container;
  return { app, container };
}

describe('every policy name is registered in the API module graph', () => {
  it('ships all three registration providers in AppModule', async () => {
    const { app, container } = await apiGraph();
    try {
      const metatypes = new Set<unknown>();
      const controllers: Wrapper[] = [];
      for (const mod of container.getModules().values()) {
        for (const provider of mod.providers.values()) metatypes.add(provider.metatype);
        for (const controller of mod.controllers.values()) controllers.push(controller);
      }
      expect(metatypes).toContain(AccessPoliciesService);
      expect(metatypes).toContain(ProjectScaffoldAccessPolicies);
      expect(metatypes).toContain(WebSourceAccessPolicies);
      expect(controllers.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  }, 60_000);

  it('registers every name in POLICY_NAMES when the shipped hooks run', () => {
    const registry = new AccessPolicyRegistry();
    // The hooks only register closures; nothing here calls a policy or a service.
    new AccessPoliciesService(registry, {} as never, {} as never, {} as never, {} as never).onModuleInit();
    new ProjectScaffoldAccessPolicies(registry, {} as never).onModuleInit();
    new WebSourceAccessPolicies(registry, {} as never).onModuleInit();
    for (const name of POLICY_NAMES) expect(registry.has(name), name).toBe(true);
    expect(new Set(registry.names())).toEqual(new Set(POLICY_NAMES));
  });

  it('throws for a name no provider registered, rather than skipping the check', async () => {
    const registry = new AccessPolicyRegistry();
    await expect(registry.run('no-such-policy' as PolicyName, {} as PolicyContext)).rejects.toThrow(
      'access policy no-such-policy is not registered',
    );
  });

  it('refuses a second registration under one name, so no policy silently shadows another', () => {
    const registry = new AccessPolicyRegistry();
    registry.register('project-manage', async () => undefined);
    expect(() => registry.register('project-manage', async () => undefined)).toThrow('access policy project-manage is registered twice');
  });

  it('runs the declared names in the order the route declares them', async () => {
    // The order is the guard's loop over POLICY_META, not the registry's map, so
    // drive the guard: two names declared in one order must run in that order.
    const calls: string[] = [];
    const registry = new AccessPolicyRegistry();
    registry.register('project-manage', async () => {
      // The first one yields: a `Promise.all` over the names would let the second
      // land first, so the assertion proves the guard awaits each in turn.
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push('project-manage');
    });
    registry.register('document-publish-manage', async () => {
      calls.push('document-publish-manage');
    });
    const reflector = {
      getAllAndOverride: (key: string) => (key === POLICY_META ? ['project-manage', 'document-publish-manage'] : false),
      get: (key: string) => (key === ACCESS_META ? { role: 'viewer', source: 'query', operator: false } : undefined),
    };
    const access = { requireRole: vi.fn(async () => undefined) };
    const guard = new AclGuard(reflector as never, access as never, {} as never, {} as never, registry);
    const principal: Principal = {
      userId: 'u1',
      email: 'u@x.test',
      displayName: 'U',
      avatarUrl: null,
      mode: 'session',
      isAdmin: false,
      locale: 'en',
    };
    const ctx = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => ({ principal, method: 'GET', params: {}, query: { workspaceId: WS }, body: {} }) }),
    };
    await expect(guard.canActivate(ctx as never)).resolves.toBe(true);
    expect(access.requireRole).toHaveBeenCalledOnce();
    expect(calls).toEqual(['project-manage', 'document-publish-manage']);
  });
});

describe('@Policy on the routes', () => {
  it('never decorates a handler that has no @Access', async () => {
    const { app, container } = await apiGraph();
    try {
      const missing: string[] = [];
      const used = new Set<PolicyName>();
      for (const mod of container.getModules().values()) {
        for (const controller of mod.controllers.values()) {
          const type = controller.metatype as { name?: string; prototype?: object } | undefined;
          if (!type?.prototype) continue;
          for (const key of Object.getOwnPropertyNames(type.prototype)) {
            const handler = (type.prototype as Record<string, unknown>)[key];
            if (typeof handler !== 'function') continue;
            const policies = Reflect.getMetadata(POLICY_META, handler) as PolicyName[] | undefined;
            if (!policies?.length) continue;
            for (const name of policies) used.add(name);
            if (!Reflect.getMetadata(ACCESS_META, handler)) missing.push(`${type.name}.${key}`);
          }
        }
      }
      expect(missing).toEqual([]);
      // Every name in the tuple is on a route: a policy nobody declares is dead
      // code, and a route whose decorator stopped being read would show up as a
      // missing name here rather than passing on an empty set.
      expect(used).toEqual(new Set(POLICY_NAMES));
    } finally {
      await app.close();
    }
  }, 60_000);
});
