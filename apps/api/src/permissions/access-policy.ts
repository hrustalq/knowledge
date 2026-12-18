import { Injectable } from '@nestjs/common';
import type { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import type { AccessResource, PermissionService } from './permission.service.js';

/**
 * The closed set of conditional route checks (#1651). A name is declared on a
 * handler with `@Policy(...)` and run by `AclGuard` after `@Access`, because
 * the condition it enforces depends on the request body or on the row the
 * route loads. Adding a name is a reviewed change: the decorator is typed on
 * this tuple, so a typo is a compile error rather than a silently skipped
 * check.
 */
export const POLICY_NAMES = [
  'template-scope-admin',
  'glossary-workspace-term-admin',
  'glossary-document-view',
  'project-scaffold-admin',
  'knowledge-health-admin-bulk',
  'ai-learning-activation-admin',
  'skill-reviewer',
  'skill-rollback',
  'project-manage',
  'document-create-under',
  'document-publish-manage',
  'workflow-root-edit',
  'notification-subject-view',
  'web-source-page-view',
] as const;

export type PolicyName = (typeof POLICY_NAMES)[number];

/** The request as a policy reads it — the guard's own view, not a second parse. */
export interface PolicyRequest {
  method?: string;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  params?: Record<string, string>;
}

/**
 * Everything a policy receives. Domain-free on purpose: a policy that needs a
 * domain service closes over it where it is registered (`ProjectScaffoldCoreModule`,
 * `ConnectorsModule`), so the registry stays in `PermissionsCoreModule` and no
 * import cycle is created.
 *
 * `workspaceId` is the one `@Access` resolved in PostgreSQL before the policy
 * runs, and `access`/`permissions` are the same request-scoped services the
 * handler used — so `scopeFor` after the guard's `requireResource` reads the
 * phase-0 memo instead of building a second scope.
 */
export interface PolicyContext {
  principal: Principal;
  req: PolicyRequest;
  workspaceId: string;
  resource?: AccessResource;
  params: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  access: AccessService;
  permissions: PermissionService;
}

/** One named rule. It refuses by throwing exactly what the handler's `require*` call threw. */
export type AccessPolicy = (ctx: PolicyContext) => Promise<void>;

/**
 * The name → rule map `AclGuard` runs (#1651). Registration is per module
 * instance: the request-shaped policies land here in `onModuleInit` from
 * `AccessPoliciesService`, and the two policies that need a domain resolver are
 * registered by the module that owns it. `run` refuses an unregistered name
 * instead of skipping it — a route whose check silently disappeared is the
 * failure this registry exists to prevent.
 */
@Injectable()
export class AccessPolicyRegistry {
  private readonly policies = new Map<PolicyName, AccessPolicy>();

  /** Two rules under one name would shadow each other; the second registration is a wiring bug. */
  register(name: PolicyName, policy: AccessPolicy): void {
    if (this.policies.has(name)) throw new Error(`access policy ${name} is registered twice`);
    this.policies.set(name, policy);
  }

  has(name: PolicyName): boolean {
    return this.policies.has(name);
  }

  names(): PolicyName[] {
    return [...this.policies.keys()];
  }

  async run(name: PolicyName, ctx: PolicyContext): Promise<void> {
    const policy = this.policies.get(name);
    if (!policy) throw new Error(`access policy ${name} is not registered`);
    await policy(ctx);
  }
}
