import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { WorkspaceMember } from '@prisma/client';
import type { AccessScope } from '../permissions/access-scope.js';
import type { Principal } from './principal.js';

/**
 * What one HTTP request may reuse about the caller's access, keyed
 * `${userId}:${workspaceId}`: the membership row `AccessService.requireRole`
 * reads and the scope `PermissionService.scopeFor` computes. Two maps rather
 * than one because the two reads select different columns — the member row
 * carries `trusted_operator` and the capabilities, the scope's own read
 * carries the role alone.
 *
 * A request, never a cache: no TTL, nothing carried between requests. It
 * exists so the guard's `requireResource` and the handler's own `scopeFor`
 * ask PostgreSQL once (docs/features/90, phase 0).
 */
export interface AccessContext {
  /** Resolve permission facts from storage even if the process has a warm entry. */
  readonly fresh?: boolean;
  readonly members: Map<string, Promise<WorkspaceMember | null>>;
  readonly scopes: Map<string, Promise<AccessScope>>;
}

const store = new AsyncLocalStorage<AccessContext>();

/** A fresh, empty memo — one per request, which is also the lifetime it has. */
export function newAccessContext(): AccessContext {
  return { members: new Map(), scopes: new Map() };
}

/**
 * Run `run` with `context` as the ambient memo.
 *
 * `AsyncLocalStorage` rather than a request-scoped Nest provider: that would
 * make every consumer — both guards, `PermissionService`, every service that
 * injects them — request-scoped with it. The memo stays invisible to the
 * container this way.
 */
export function runInAccessContext<T>(context: AccessContext, run: () => T): T {
  return store.run(context, run);
}

/**
 * Opens the access memo for the request and keeps it for everything
 * downstream — `AuthGuard`, `AclGuard` and the handler.
 *
 * Registered on the two HTTP entrypoints only (`main.ts`, `git.main.ts`). The
 * worker, the learner and the stdio MCP process have no request, so
 * `memoMember`/`memoScope` fall through to a direct read there and their
 * per-call reads are unchanged.
 */
export function accessContextMiddleware(_req: Request, _res: Response, next: NextFunction): void {
  store.run(newAccessContext(), next);
}

/** The ambient memo, or `undefined` outside a request — it never creates one. */
export function currentAccess(): AccessContext | undefined {
  return store.getStore();
}

/**
 * `load` once per request per principal and workspace; outside a request, call
 * it every time.
 *
 * The key carries the userId as defence in depth: a context can never answer
 * for another person, even where one request iterates principals
 * (`scopeForUser` does, for a revision's author).
 *
 * A rejected load is dropped from the memo before the caller sees it, so a
 * transient PostgreSQL failure is retried by the next caller instead of
 * poisoning the rest of the request.
 */
export function memoMember(
  principal: Principal,
  workspaceId: string,
  load: () => Promise<WorkspaceMember | null>,
): Promise<WorkspaceMember | null> {
  const context = store.getStore();
  if (!context) return load();
  const key = memoKey(principal, workspaceId);
  const cached = context.members.get(key);
  if (cached) return cached;
  const pending = load().catch((error: unknown) => {
    context.members.delete(key);
    throw error;
  });
  context.members.set(key, pending);
  return pending;
}

/** `memoMember` for the scope of one workspace: one computation per request, and a failure is not kept. */
export function memoScope(
  principal: Principal,
  workspaceId: string,
  load: () => Promise<AccessScope>,
): Promise<AccessScope> {
  const context = store.getStore();
  if (!context) return load();
  const key = memoKey(principal, workspaceId);
  const cached = context.scopes.get(key);
  if (cached) return cached;
  const pending = load().catch((error: unknown) => {
    context.scopes.delete(key);
    throw error;
  });
  context.scopes.set(key, pending);
  return pending;
}

/**
 * Run `run` outside the request memo, even where one is open.
 *
 * For work that outlives the request it started in: a live SSE connection
 * re-judges every frame, and `LiveVisibility` keeps its own per-person cache
 * with a TTL and `acl.changed` invalidation. Answering that from the request
 * memo would freeze the first frame's scope for the life of the connection and
 * defeat both.
 */
export function withoutAccessContext<T>(run: () => T): T {
  return store.exit(run);
}

function memoKey(principal: Principal, workspaceId: string): string {
  return `${principal.userId}:${workspaceId}`;
}
