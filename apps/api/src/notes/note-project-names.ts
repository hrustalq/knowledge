import type { NoteInfo } from '@knowledge/contracts';
import type { Principal } from '../auth/principal.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Fill `projectName` on a page of list rows or search hits (#1452, docs/features/88
 * § Refs are references).
 *
 * A note's `project_id` is a filing hint, so the name beside it is a convenience
 * of the two library reads and nothing more: a create, a patch, a re-audit and
 * a detail omit it, and a reader treats an absent value as null.
 *
 * What is named is only what the caller may open *now*:
 *
 * - the caller is privileged (the dev principal, a platform admin) → every name;
 * - otherwise one `workspaceMember` read gives the caller's memberships, and the
 *   project read is limited to those workspace ids — a project in a workspace
 *   they have left is not returned, so its name reads null;
 * - inside a workspace the caller holds, a name is kept when they are its
 *   `admin`, or when the project is not `restricted`.
 *
 * **A restricted project is withheld even for a holder of a page grant.** A
 * list must not pay a per-row `scopeFor` (four reads per workspace), and the
 * ADR's `project_id` is a filing hint, not a grant — so this one case resolves
 * to null and the row draws the neutral “Filed” chip instead. That is the
 * deliberate withholding the ADR names, not a gap.
 *
 * Batched on purpose: one membership read and one project read for the whole
 * page, never one of each per row.
 */
export async function attachProjectNames<T extends NoteInfo>(
  prisma: PrismaService,
  principal: Principal,
  rows: T[],
): Promise<T[]> {
  const ids = [...new Set(rows.map((row) => row.projectId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return rows;

  const privileged = principal.mode === 'dev' || principal.isAdmin;
  const memberships = privileged
    ? []
    : await prisma.workspaceMember.findMany({
        where: { userId: principal.userId },
        select: { workspaceId: true, role: true },
      });
  const adminOf = new Set(memberships.filter((member) => member.role === 'admin').map((member) => member.workspaceId));

  const projects = await prisma.project.findMany({
    where: {
      id: { in: ids },
      // A workspace the caller left is not readable, so its projects are never
      // returned and their names stay null without a second check.
      ...(privileged ? {} : { workspaceId: { in: memberships.map((member) => member.workspaceId) } }),
    },
    select: { id: true, name: true, workspaceId: true, restricted: true },
  });

  const names = new Map<string, string>();
  for (const project of projects) {
    if (privileged || adminOf.has(project.workspaceId) || !project.restricted) names.set(project.id, project.name);
  }

  return rows.map((row) => ({ ...row, projectName: row.projectId ? (names.get(row.projectId) ?? null) : null }));
}
