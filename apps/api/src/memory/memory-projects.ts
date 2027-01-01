import type { PrismaService } from '../prisma/prisma.service.js';
import { canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import { codeLinksFor, inside } from '../components/code-links.js';
import { repositorySegments } from '../components/component-match.js';

/** Connector kinds whose `repoUrl` says a repository belongs to a project. */
const REPO_KINDS = ['codebase', 'markdown-git'];

/**
 * The projects memory comes from: those whose code or docs connector reads
 * `repo` or eligible code links. Explicit projects win. Keep only projects in this workspace
 * the caller may see — a restricted project's id is never echoed back.
 */
export async function visibleMemoryProjects(prisma: PrismaService, scope: AccessScope, dto: { repo?: string; projectIds?: string[]; repoPath?: string }): Promise<string[]> {
  const wanted = new Set(dto.projectIds ?? []);
  const key = dto.repo ? repositorySegments(dto.repo).join('/') : '';
  if (key && !wanted.size) {
    const [connectors, links] = await Promise.all([
      prisma.connector.findMany({
        where: { workspaceId: scope.workspaceId, kind: { in: REPO_KINDS }, enabled: true, scopePaused: false },
        select: { projectId: true, config: true },
      }),
      codeLinksFor(prisma, scope),
    ]);
    // Neither a workspace link nor a single-page grant chooses a whole project.
    for (const link of links) {
      if (!link.projectId || link.documentId || !inside(link.folder, dto.repoPath ?? '')) continue;
      if (repositorySegments(link.repoUrl).join('/') === key) wanted.add(link.projectId);
    }
    for (const c of connectors) {
      const { repoUrl: url, subdir } = (c.config as Record<string, unknown> | null) ?? {};
      if (dto.repoPath && typeof subdir === 'string' && !inside(subdir.replace(/^\/+|\/+$/g, ''), dto.repoPath)) continue;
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
