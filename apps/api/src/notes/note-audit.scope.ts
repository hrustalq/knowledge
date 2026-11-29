import type { ConfigService } from '@nestjs/config';
import type { NoteAuditMode, NoteSegment } from '@knowledge/contracts';
import { WORKSPACE_READER, type Principal } from '../auth/principal.js';
import type { Env } from '../config/env.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import type { PermissionService } from '../permissions/permission.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { buildNoteAuditQuery, type NoteAuditQuery } from './note-audit.query.js';

/**
 * Which workspaces one audit reads, in what order, under what scope (docs/features/88
 * § Cross-workspace audit). Plain functions, not a provider: nothing consumes the
 * plan until the runner does, and a provider no module provides is a dead contract.
 * The reads are the two the plan needs (`workspaceMember`, `project`), so a spec
 * builds them by hand.
 */

export interface NoteAuditLimits {
  maxWorkspaces: number;
  maxPages: number;
  maxFindings: number;
}

/** The three knobs, read once so 3.3/3.4 never spell an env key themselves. */
export function readNoteAuditLimits(config: ConfigService<Env, true>): NoteAuditLimits {
  return {
    maxWorkspaces: config.get('NOTE_AUDIT_MAX_WORKSPACES', { infer: true }),
    maxPages: config.get('NOTE_AUDIT_MAX_PAGES', { infer: true }),
    maxFindings: config.get('NOTE_AUDIT_MAX_FINDINGS', { infer: true }),
  };
}

export interface NoteAuditTarget {
  workspaceId: string;
  /** Built for this pass and this workspace only; never reused across targets. */
  scope: AccessScope;
  /** The narrowed projects inside this workspace; null = the whole workspace. */
  projectIds: string[] | null;
}

export interface NoteAuditPlan {
  /** Null exactly when the note has nothing to audit (decision 3). */
  query: NoteAuditQuery | null;
  targets: NoteAuditTarget[];
  /** Workspaces enumerated but not read — cap overflow and lost-project dropouts. */
  skipped: string[];
}

export interface NoteAuditSubject {
  workspaceId: string | null;
  /** The raw `notes.audit_scope` jsonb; parsed here, fail-closed (decision 6). */
  auditScope: unknown;
  title: string;
  transcript: readonly NoteSegment[] | null;
  errorAnalysis?: string | null;
}

export interface NoteAuditDeps {
  /** Only the two reads this task makes. */
  prisma: Pick<PrismaService, 'workspaceMember' | 'project'>;
  permissions: Pick<PermissionService, 'scopeFor'>;
  config: ConfigService<Env, true>;
}

/** A stored scope as the audit may read it: absent reads as all, anything unparseable as none. */
type ParsedAuditScope = { mode: 'all' } | { mode: 'none' } | { mode: 'projects'; projectIds: string[] };

/** A named project as the one read resolves it: which workspace holds it, and whether it is restricted. */
interface NamedProject {
  id: string;
  workspaceId: string;
  restricted: boolean;
}

/**
 * The plan one audit pass works from: the note's query and the workspaces it may
 * read, the filed one first, each with its own scope and narrowed projects.
 *
 * A note with no transcript yields no plan and costs no read. An unparseable
 * `auditScope` reads as `none` — never as `all`, which would audit and spend on
 * workspaces the row never named. Workspaces the owner holds no non-guest
 * membership in are never enumerated: an admin's bypass is not a membership, and
 * "everything an admin can read" is unbounded. Every enumerated workspace that
 * is not read lands in `skipped`, capped ones and lost-project dropouts alike, so
 * a partial audit says it is partial.
 */
export async function planNoteAudit(
  deps: NoteAuditDeps,
  principal: Principal,
  note: NoteAuditSubject,
): Promise<NoteAuditPlan> {
  const query = buildNoteAuditQuery(note);
  if (!query) return { query: null, targets: [], skipped: [] };
  const auditScope = parseNoteAuditScope(note.auditScope);
  if (auditScope.mode === 'none') return { query, targets: [], skipped: [] };

  const { maxWorkspaces } = readNoteAuditLimits(deps.config);
  const members = await deps.prisma.workspaceMember.findMany({
    where: { userId: principal.userId, ...WORKSPACE_READER, workspace: { deletedAt: null } },
    select: { workspaceId: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { workspaceId: 'asc' }],
  });
  const ordered = filedFirst(
    members.map((member) => member.workspaceId),
    note.workspaceId,
  );
  // The named ids, resolved once among the member workspaces; the scope decides which the owner still sees.
  const named =
    auditScope.mode === 'projects'
      ? byWorkspace(
          await deps.prisma.project.findMany({
            where: { id: { in: auditScope.projectIds }, workspaceId: { in: ordered } },
            select: { id: true, workspaceId: true, restricted: true },
          }),
        )
      : null;

  const targets: NoteAuditTarget[] = [];
  const skipped: string[] = [];
  for (const workspaceId of ordered) {
    // The cap precedes the scope read: a workspace it drops costs nothing, and narrowing runs first in projects mode.
    if (targets.length >= maxWorkspaces) {
      skipped.push(workspaceId);
      continue;
    }
    const projectsHere = named?.get(workspaceId) ?? [];
    // `all` reads every member workspace; `projects` reads only those holding one of the named ids.
    if (auditScope.mode === 'projects' && projectsHere.length === 0) {
      skipped.push(workspaceId);
      continue;
    }
    const scope = await deps.permissions.scopeFor(principal, workspaceId);
    if (auditScope.mode === 'projects') {
      const projectIds = visibleProjects(scope, auditScope.projectIds, projectsHere);
      // Every named project is gone from this workspace: it is not read, and the note keeps saying so.
      if (projectIds.length === 0) {
        skipped.push(workspaceId);
        continue;
      }
      targets.push({ workspaceId, scope, projectIds });
      continue;
    }
    targets.push({ workspaceId, scope, projectIds: null });
  }
  return { query, targets, skipped };
}

/**
 * The stored `notes.audit_scope` as a **spender** reads it — the re-audit gate
 * (#1448, docs/features/88 § Cross-workspace audit). It is
 * `parseNoteAuditScope(value).mode`: absent reads as `all`, and anything
 * unparseable reads `none`, fail-closed, so a malformed row is refused rather
 * than widened.
 *
 * This is not the wire's reader: `auditScopeOf` (`notes.service.ts`) maps a
 * malformed row to `null` for display, which a client reads as `all`. The two
 * readers disagree on purpose — a gate that spends money must not inherit the
 * display rule — so nothing outside the re-audit refusal may call this.
 */
export function auditModeFor(value: unknown): NoteAuditMode {
  return parseNoteAuditScope(value).mode;
}

/**
 * The stored `notes.audit_scope` as the audit reads it. Absent, `null` or `all`
 * is every membership (the ADR's "null reads as all"); `none` is the empty set;
 * `projects` with a usable id array narrows. Anything else — a bogus mode, a
 * `projects` with no array, a non-string id — is `none`: this consumer spends
 * money and reads pages, so a row it cannot parse is refused, not widened.
 */
function parseNoteAuditScope(value: unknown): ParsedAuditScope {
  if (value === null || value === undefined) return { mode: 'all' };
  if (typeof value !== 'object' || Array.isArray(value)) return { mode: 'none' };
  const { mode, projectIds } = value as { mode?: unknown; projectIds?: unknown };
  if (mode === 'all') return { mode: 'all' };
  if (mode !== 'projects') return { mode: 'none' };
  if (!Array.isArray(projectIds) || projectIds.some((id) => typeof id !== 'string')) return { mode: 'none' };
  const ids = [...new Set((projectIds as string[]).map((id) => id.trim()).filter(Boolean))];
  return ids.length > 0 ? { mode: 'projects', projectIds: ids } : { mode: 'none' };
}

/**
 * The filed workspace first, then the memberships as enumerated. Filing is a
 * reference, not access: a workspace the owner has left is not in `memberIds`
 * and so is not reordered in — the set is the memberships and nothing more.
 */
function filedFirst(memberIds: readonly string[], filed: string | null): string[] {
  if (!filed || !memberIds.includes(filed)) return [...memberIds];
  return [filed, ...memberIds.filter((id) => id !== filed)];
}

/** The resolved named projects, grouped by the workspace that holds them. */
function byWorkspace(projects: readonly NamedProject[]): Map<string, NamedProject[]> {
  const grouped = new Map<string, NamedProject[]>();
  for (const project of projects) {
    const rows = grouped.get(project.workspaceId);
    if (rows) rows.push(project);
    else grouped.set(project.workspaceId, [project]);
  }
  return grouped;
}

/** The named projects of one workspace the owner can still see, in the note's own order. */
function visibleProjects(scope: AccessScope, namedIds: readonly string[], here: readonly NamedProject[]): string[] {
  const byId = new Map(here.map((project) => [project.id, project]));
  // A project the owner lost is dropped, not fatal — and the note is never edited to forget it.
  return namedIds.filter((id) => {
    const project = byId.get(id);
    return project !== undefined && canSeeProject(scope, project);
  });
}
