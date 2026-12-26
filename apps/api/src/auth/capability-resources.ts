import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { levelReaches } from '@knowledge/contracts';
import { LISTED_PAGE, listedSql } from '../common/listed-page.js';
import { t } from '../i18n/t.js';
import { canSeeProject, OPEN_TO_WORKSPACE, visibilitySql, visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { projectScope, scopeWhere } from '../projects/methodology-scope.js';

/** Existence only. Never return titles, IDs, counts or content as prerequisite evidence. */
@Injectable()
export class CapabilityResources {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
  ) {}

  async inScope(scope: AccessScope, projectId?: string) {
    const { workspaceId, userId } = scope;
    const project = await this.prisma.project.findFirst({
      where: { workspaceId, id: projectId ?? { notIn: scope.bypass ? [] : [...scope.denied] } },
      select: { id: true, restricted: true },
    });
    if (projectId && (!project || !canSeeProject(scope, project))) {
      throw new NotFoundException(t('error.project.notFound', { id: projectId }));
    }
    const editProject = !!projectId && levelReaches(await this.permissions.levelFor(scope, { type: 'project', id: projectId }), 'edit');
    const visible = { workspaceId, projectId, archivedAt: null, ...visibilityWhere(scope) };
    const listed = { ...visible, ...LISTED_PAGE };
    const exists = async (where: Prisma.DocumentWhereInput) =>
      !!await this.prisma.document.findFirst({ where, select: { id: true } });

    // Multiple setups ask about the same pages. Share their reads only within this request.
    let page: Promise<boolean> | undefined;
    let publishable: Promise<boolean> | undefined;
    let pending: Promise<unknown> | undefined;
    let editable: Promise<boolean> | undefined;
    let levels: ReturnType<PermissionService['rowLevels']> | undefined;
    const canEdit = async (where: Prisma.DocumentWhereInput) => {
      levels ??= this.permissions.rowLevels(scope);
      const level = await levels;
      let after: string | undefined;
      // A visible page need not be editable. Walk small batches until a suitable root is found.
      for (;;) {
        const rows = await this.prisma.document.findMany({
          where: { AND: [where, { id: { gt: after } }] }, orderBy: { id: 'asc' }, take: 100,
          select: { id: true, projectId: true, path: true },
        });
        if (rows.some(row => levelReaches(level(row), 'edit'))) return true;
        if (rows.length < 100) return false;
        after = rows.at(-1)!.id;
      }
    };
    const editablePage = () => editable ??= canEdit(listed);
    return {
      hasProject: !!project,
      canCreate: async () => !!projectId && (editProject || editablePage()),
      canRequestEdit: async () => {
        if (!projectId || editProject) return false;
        pending ??= this.prisma.accessRequest.findFirst({
          where: { workspaceId, requesterId: userId, resourceType: 'project', resourceId: projectId, status: 'pending' },
          select: { id: true },
        });
        return !(await pending);
      },
      page: () => page ??= exists(listed),
      editablePage,
      publicPage: () => publishable ??= exists({ ...listed, ...OPEN_TO_WORKSPACE }),
      // An MR may itself be the only way to a pending first page.
      review: () => canEdit({ ...visible, mergeRequests: { some: { status: 'open' } } }),
      workflow: async () => {
        // The picker filters disabled definitions before resolving name clashes.
        // Shadowing cannot remove the last enabled match, so only scopes matter.
        if (projectId) {
          return !!await this.prisma.workflowDefinition.findFirst({
            where: { workspaceId, enabled: true, ...scopeWhere(await projectScope(this.prisma, projectId)) },
            select: { id: true },
          });
        }
        const definitions = await this.prisma.workflowDefinition.findMany({
          where: { workspaceId, enabled: true }, select: { projectId: true, blueprintId: true },
        });
        if (!definitions.length) return false;
        const projects = new Set<string>();
        const blueprints = new Set<string>();
        for (const row of definitions) {
          if (row.projectId) projects.add(row.projectId);
          else if (row.blueprintId) blueprints.add(row.blueprintId);
          else return editablePage();
        }
        return canEdit({
          ...listed, project: { OR: [{ id: { in: [...projects] } }, { blueprintId: { in: [...blueprints] } }] },
        });
      },
      conflict: () => this.hasConflict(scope),
      operation: async () => !!projectId && this.hasOperation(scope, projectId),
    };
  }

  private async hasOperation(scope: AccessScope, projectId: string) {
    const rows = await this.prisma.$queryRaw<{ found: boolean }[]>`
      SELECT true AS found FROM api_operations o
      JOIN documents d ON d.id = o.document_id AND d.workspace_id = o.workspace_id
      JOIN document_branches b ON b.document_id = d.id AND b.name = d.default_branch AND b.head_revision_id = o.revision_id
      WHERE o.workspace_id = ${scope.workspaceId}::uuid AND d.project_id = ${projectId}::uuid
        AND o.protocol = 'http' AND d.archived_at IS NULL AND ${listedSql('d')} AND ${visibilitySql(scope, 'd')}
      LIMIT 1`;
    return rows.length > 0;
  }

  private async hasConflict(scope: AccessScope) {
    // As in ConflictsService, both sides must be visible. A code conflict has only side A.
    const rows = await this.prisma.$queryRaw<{ found: boolean }[]>`
      SELECT true AS found FROM knowledge_conflicts c
      JOIN documents a ON a.id = c.a_document_id AND a.workspace_id = c.workspace_id
      LEFT JOIN documents b ON b.id = c.b_document_id AND b.workspace_id = c.workspace_id
      WHERE c.workspace_id = ${scope.workspaceId}::uuid AND c.status = 'open'
        AND ${listedSql('a')} AND ${visibilitySql(scope, 'a')}
        AND (c.b_document_id IS NULL OR (b.id IS NOT NULL AND ${listedSql('b')} AND ${visibilitySql(scope, 'b')}))
      LIMIT 1`;
    return rows.length > 0;
  }
}
