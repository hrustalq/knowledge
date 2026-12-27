import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { MemberCapability, WorkspaceFeature, WorkspaceRole } from '@knowledge/contracts';
import type { PolicyName } from '../permissions/access-policy.js';
import type { RowSource } from './workspace-sources.js';

export const ACCESS_META = 'knowledge:access';
export const POLICY_META = 'knowledge:policies';
export const PUBLIC_META = 'knowledge:public';
export const PLATFORM_ADMIN_META = 'knowledge:platform-admin';
export const READ_KEY_OK_META = 'knowledge:read-key-ok';
export const SESSION_ONLY_META = 'knowledge:session-only';
export const MCP_KEY_OK_META = 'knowledge:mcp-key-ok';
export const INSTALL_KEY_OK_META = 'knowledge:install-key-ok';
export const QUERY_TOKEN_OK_META = 'knowledge:query-token-ok';
export const APPLICANT_OK_META = 'knowledge:applicant-ok';
export const UNVERIFIED_OK_META = 'knowledge:unverified-ok';
export const FEATURE_META = 'knowledge:feature';
export const HISTORY_META = 'knowledge:history';

/**
 * Where AclGuard finds the workspace id for a route (resolved in PostgreSQL):
 * the request body's or query's `workspaceId`, the `:id` param as the
 * workspace itself (existence-checked), or a row named by a path param —
 * one row in `WORKSPACE_SOURCES` per resource.
 */
export type WorkspaceSource = 'body' | 'query' | 'workspace' | RowSource;

export interface AccessSpec {
  role: WorkspaceRole;
  source: WorkspaceSource;
  /** Additionally require workspace_members.trusted_operator (plan.md §9). */
  operator: boolean;
  /**
   * A guest passes this workspace-level `viewer` route (#76). Only for a
   * handler that filters everything it returns through the caller's
   * `AccessScope` — a guest otherwise reads the whole workspace through it.
   * Absent unless set, so every other route's metadata reads as it always did.
   */
  guests?: true;
  /**
   * A `capture` API key passes this `editor` route (issue #73). Only for a
   * route that stages a capture and at most opens a merge request — never one
   * that writes a default branch, merges or approves. Absent unless set.
   */
  capture?: true;
  /**
   * Additionally require a member capability (#468), like `operator` but
   * from the closed MEMBER_CAPABILITIES catalogue. Absent unless set.
   */
  capability?: MemberCapability;
  /** Resolve membership and grants from storage even when the process cache is warm. */
  fresh?: true;
  /** Require an explicit admin membership before resolving :id or disclosing a sign-in policy. */
  localAdmin?: true;
  /** Owner only unless the route explicitly accepts a shared chat. */
  threadAccess?: 'read' | 'send';
}

/** Declare a route's ACL: minimum workspace role + where the workspace id comes from. */
export const Access = (
  role: WorkspaceRole,
  source: WorkspaceSource,
  opts?: { fresh?: true; localAdmin?: true; operator?: boolean; guests?: boolean; capture?: boolean; capability?: MemberCapability; threadAccess?: AccessSpec['threadAccess'] },
) =>
  SetMetadata(ACCESS_META, {
    role,
    source,
    operator: opts?.operator ?? false,
    fresh: opts?.fresh,
    localAdmin: opts?.localAdmin,
    ...(opts?.guests ? { guests: true as const } : {}),
    threadAccess: opts?.threadAccess,
    ...(opts?.capture ? { capture: true as const } : {}),
    ...(opts?.capability ? { capability: opts.capability } : {}),
  } satisfies AccessSpec);

/**
 * The conditional half of a route's ACL (#1651): checks whose answer depends
 * on the body or on the row the route loads, named instead of written inside
 * the handler. `AclGuard` runs them after `@Access`'s role/resource and
 * connector checks and before `@Feature`/history, in declaration order.
 *
 * Needs `@Access` on the same handler — the guard resolves the workspace
 * through it, and without one the policy never runs (a spec fails on it).
 * `AUTH_MODE=none` returns before the policies, as it skipped the inline
 * checks they replace. The name is typed on `POLICY_NAMES`, so a typo does not
 * compile.
 */
export const Policy = (...names: PolicyName[]) => SetMetadata(POLICY_META, names);

/** Route reachable without authentication (health checks, login/signup/reset). */
export const Public = () => SetMetadata(PUBLIC_META, true);

/**
 * The route belongs to a section a workspace admin may switch off (#604). On a
 * controller or a handler; AclGuard answers 404 when the route's workspace has
 * it off. Needs `@Access`, which is how the guard finds the workspace — and
 * that runs even under AUTH_MODE=none, so a toggle behaves the same in dev.
 */
export const Feature = (feature: WorkspaceFeature) => SetMetadata(FEATURE_META, feature);

/**
 * A route whose whole answer is page history (#958): the revision list, the
 * branch list, the facts timeline. AclGuard refuses it to a caller below
 * editor when the workspace keeps history to editors. A route that reads
 * history only when asked (`?revision=`, `asOf`, `knownAt`) needs no mark: the
 * guard reads those keys itself.
 */
export const History = () => SetMetadata(HISTORY_META, true);

/**
 * An account-security route (#1092): reached from a signed-in browser, never
 * with an API key. A leaked key, however narrow, must not guess the owner's
 * password, sign their sessions out, take over a credential or link a chat
 * account that then answers as them. The dev principal passes.
 */
export const SessionOnly = () => SetMetadata(SESSION_ONLY_META, true);

/** Route restricted to platform admins (users.is_admin) — user management surface. */
export const PlatformAdmin = () => SetMetadata(PLATFORM_ADMIN_META, true);

/**
 * A route with no `@Access` that a read-only API key may still call with a
 * non-GET method, because the method is transport rather than intent. The MCP
 * endpoint is the case: every JSON-RPC call is a POST, and each tool behind it
 * runs its own `requireRole` (docs/features/33).
 */
export const ReadKeyOk = () => SetMetadata(READ_KEY_OK_META, true);

/**
 * The MCP endpoint and what belongs to it (connection, skill, capture kit): the
 * only routes an API key limited to toolsets may call (#945). Everywhere else
 * AuthGuard refuses such a key, since its list narrows nothing outside MCP.
 */
export const McpKeyOk = () => SetMetadata(MCP_KEY_OK_META, true);

/**
 * The skill and capture-kit installers (#1371): the only routes a Connect
 * wizard setup key may call. Per handler, never per class: the MCP endpoint
 * beside them must keep refusing it.
 */
export const InstallKeyOk = () => SetMetadata(INSTALL_KEY_OK_META, true);

/**
 * A route that may authenticate with `?token=` instead of an `Authorization`
 * header (#102). Only for `EventSource` (the SSE stream), which cannot set
 * headers, and only with a single-use `kt_` ticket. Everywhere else AuthGuard
 * ignores the query token, so a key pasted into a URL authenticates nothing:
 * URLs end up in access logs, browser history and `Referer` headers. The
 * allowlist is pinned by test/query-token.spec.ts, so adding a route here is a
 * reviewed decision.
 */
export const QueryTokenOk = () => SetMetadata(QUERY_TOKEN_OK_META, true);

/**
 * A route a session with an unproven address may still call while
 * the platform requires verification (docs/features/41): the ones it needs to
 * see who it is, change language, sign out, prepare invitation verification or request the link again.
 * Everything else answers 403 `emailUnverified` until the link is followed.
 */
export const UnverifiedOk = () => SetMetadata(UNVERIFIED_OK_META, true);

/** Only verification, own application status, withdrawal and sign-out. */
export const ApplicantOk = () => SetMetadata(APPLICANT_OK_META, true);

/** Invitation handlers only. Pending applicants cannot use this exception. */
export const ClosedApplicantOk = () => SetMetadata(APPLICANT_OK_META, 'closed');

/** Injects the Principal that AuthGuard attached to the request. */
export const CurrentPrincipal = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().principal,
);
