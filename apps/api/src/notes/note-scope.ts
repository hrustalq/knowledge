import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';

/**
 * Who a notes read may see (#1390, docs/features/88 § Auth). REST (#1408), MCP
 * (#1410) and the note index all build it from a principal and never from a DTO:
 * a note is its owner's, and a workspace names where it is filed, not who owns it.
 */
export interface NoteScope {
  ownerId: string;
  /** The key's workspace pin as a one-element list; null = every note of the owner, unfiled included. */
  workspaces: string[] | null;
}

/**
 * The scope of a caller: their own notes, narrowed to the key's pin when it has
 * one. A session, a personal key and the dev principal get `workspaces: null`,
 * which includes unfiled notes; a key pinned to W gets exactly the notes filed
 * to W, because a key minted for one workspace must not become a way to read the
 * whole personal archive (CLAUDE.md: an API key only narrows).
 */
export function noteScopeFor(principal: Principal): NoteScope {
  const pin = pinOf(principal);
  return { ownerId: principal.userId, workspaces: pin ? [pin] : null };
}

/**
 * The PostgreSQL predicate a read runs under — the twin of `documentFilterFor`.
 * The pin is the whole rule: `workspaceId: { in }` appears only when the caller
 * is pinned, so an unpinned read is every note of the owner and a pinned one
 * never sees an unfiled note.
 */
export function noteFilterFor(scope: NoteScope): Prisma.NoteWhereInput {
  return {
    ownerId: scope.ownerId,
    ...(scope.workspaces ? { workspaceId: { in: [...scope.workspaces] } } : {}),
  };
}

/**
 * The workspace an API key is pinned to, or null for a session, an unpinned key
 * and the dev principal. A pin narrows reads and forces a create's filing; it
 * never widens anything.
 */
export function pinOf(principal: Principal): string | null {
  return principal.apiKey?.workspaceId ?? null;
}

/**
 * Refuses a request that names a workspace the caller's key is not pinned to.
 * The pin is a scope, not a default: rewriting the id to the pin would answer a
 * question the caller did not ask, and would hide the fact that a pinned client
 * is talking about another workspace. A named workspace equal to the pin, or no
 * name at all, passes.
 */
export function assertWorkspaceAllowed(pin: string | null, workspaceId: string | undefined): void {
  if (pin && workspaceId && workspaceId !== pin) {
    throw new ForbiddenException(t('error.auth.apiKeyWorkspace', { workspaceId }));
  }
}

/**
 * Where a create is filed: the workspace the DTO names, else the key's pin, else
 * nothing (unfiled). The caller must have passed `assertWorkspaceAllowed` first,
 * so the only case where `requested` and `pin` disagree is already a 403.
 */
export function filedWorkspace(pin: string | null, requested: string | undefined): string | null {
  return requested ?? pin ?? null;
}
