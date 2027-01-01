import type { CodeLink, CodeSubmodule } from '@knowledge/contracts';
import { LISTED_PAGE } from '../common/listed-page.js';
import { canSeeProject, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import type { PrismaService } from '../prisma/prisma.service.js';

export function inside(folder: string, path: string) {
  return !folder || path === folder || path.startsWith(folder + '/');
}

export async function codeLinksFor(
  prisma: PrismaService, scope: AccessScope, connectionId?: string, filter?: { projectId: string; repositoryId?: string },
): Promise<CodeLink[]> {
  const workspaceId = scope.workspaceId;
  // Keep inactive links removable in account settings, but never use them for a lookup.
  const managing = !!connectionId && scope.bypass;
  const rows = await prisma.codeBinding.findMany({
    where: {
      repository: { workspaceId, connectionId },
      repositoryId: filter?.repositoryId,
      AND: filter && { OR: [{ projectId: null }, { projectId: filter.projectId }] },
      OR: [
        { documentId: null },
        { document: { workspaceId, ...(!managing && { archivedAt: null, ...LISTED_PAGE }), ...visibilityWhere(scope) } },
      ],
    },
    include: {
      repository: true, project: { select: { id: true, restricted: true, workspaceId: true } },
      document: { select: { projectId: true, archivedAt: true } },
    },
    orderBy: { id: 'asc' },
  });
  const links: CodeLink[] = [];
  for (const { id, repository: repo, project, document, projectId, documentId, folder } of rows) {
    if (project && (project.workspaceId !== workspaceId || !canSeeProject(scope, project))) continue;
    const inactive = documentId && (document?.archivedAt || document?.projectId !== projectId);
    if (inactive && !managing) continue;
    if (!project && scope.guest) continue;
    const submodules = (repo.submodules as unknown as CodeSubmodule[])
      .filter(s => inside(folder, s.path) || inside(s.path, folder));
    let status: CodeLink['status'] = 'unavailable';
    if (repo.pendingId) status = 'indexing';
    else if (repo.failed) status = 'failed';
    else if (repo.indexedAt) status = submodules.some(s => s.status !== 'indexed') ? 'partial' : 'indexed';
    if (inactive) status = 'unavailable';
    links.push({
      id, repositoryId: repo.id, repoUrl: repo.repoUrl, branch: repo.branch, folder, projectId, documentId,
      status, hasInventory: repo.hasInventory, indexedAt: repo.indexedAt?.toISOString() ?? null, headSha: repo.headSha, submodules,
    });
  }
  return links;
}
