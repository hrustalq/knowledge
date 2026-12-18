import type { PrismaService } from '../prisma/prisma.service.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import { repositorySegments } from '../components/component-match.js';

/** Connector kinds whose `repoUrl` says a repository belongs to a project. */
const REPO_KINDS = ['codebase', 'markdown-git'];

/**
 * The projects memory comes from: those whose code or docs connector reads
 * `repo`, plus `projectIds`, kept only when they are this workspace's and
 * the caller may see them — a restricted project's id is never echoed back.
 */
export async function visibleMemoryProjects(prisma: PrismaService, scope: AccessScope, dto: { repo?: string; projectIds?: string[] }, activeOnly = false): Promise<string[]> {
  const wanted = new Set(dto.projectIds ?? []);
  const key = dto.repo ? repositorySegments(dto.repo).join('/') : '';
  if (key) {
    const connectors = await prisma.connector.findMany({
      where: { workspaceId: scope.workspaceId, kind: { in: REPO_KINDS }, enabled: activeOnly ? true : undefined },
      select: { projectId: true, config: true },
    });
    for (const c of connectors) {
      const url = (c.config as Record<string, unknown> | null)?.repoUrl;
      if (typeof url === 'string' && repositorySegments(url).join('/') === key) wanted.add(c.projectId);
    }
  }
  if (!wanted.size) return [];
  const rows = await prisma.project.findMany({
    where: { workspaceId: scope.workspaceId, id: { in: [...wanted] } },
    select: { id: true, restricted: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.filter((p) => canSeeProject(scope, p)).map((p) => p.id);
}
