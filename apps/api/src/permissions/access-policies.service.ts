import { Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { HEALTH_ADMIN_BULK_ACTIONS, type NotificationSubjectType } from '@knowledge/contracts';
import { AccessService } from '../auth/access.service.js';
import { t } from '../i18n/t.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AccessPolicyRegistry, type PolicyContext } from './access-policy.js';
import { PermissionService } from './permission.service.js';

/**
 * The request-shaped access policies (#1651), registered on the registry
 * `AclGuard` runs after `@Access`.
 *
 * Each one delegates to the same `require*` method the controller handler
 * called, so a refusal keeps its class, message and flat extras: a member's
 * 403 with `canRequestAccess`/`resourceType`/`resourceId`, a guest's 404, and
 * the shortfall bodies (`level`/`required`) all read as they did inline.
 * They live here rather than in their feature modules because they only need
 * `PrismaService`,
 * `AccessService`, `PermissionService` and `NotificationsService` — everything
 * `PermissionsCoreModule` already holds — and a policy that reaches into a
 * feature service would put that module's import graph in the guard's path.
 *
 * The two policies that cannot be expressed without a domain read
 * (`project-scaffold-admin`, `web-source-page-view`) are registered by the
 * module that owns their service; `PermissionsCoreModule` must not import
 * those modules (cycle).
 */
@Injectable()
export class AccessPoliciesService implements OnModuleInit {
  constructor(
    private readonly registry: AccessPolicyRegistry,
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.registry.register('template-scope-admin', (ctx) => this.templateScopeAdmin(ctx));
    this.registry.register('glossary-workspace-term-admin', (ctx) => this.glossaryWorkspaceTermAdmin(ctx));
    this.registry.register('glossary-document-view', (ctx) => this.glossaryDocumentView(ctx));
    this.registry.register('knowledge-health-admin-bulk', (ctx) => this.knowledgeHealthAdminBulk(ctx));
    this.registry.register('ai-learning-activation-admin', (ctx) => this.aiLearningActivationAdmin(ctx));
    this.registry.register('skill-reviewer', async ({ params, workspaceId, principal, access }) => {
      const row = await this.prisma.skillProposal.findUnique({ where: { id: params.id, workspaceId }, select: { ownerId: true } });
      if (!row || (row.ownerId && row.ownerId !== principal.userId)) {
        throw new NotFoundException(t('error.ai.skillNotFound', { id: params.id }));
      }
      if (!row.ownerId) await access.requireRole(principal, workspaceId, 'admin');
    });
    this.registry.register('skill-rollback', async ({ params, workspaceId, principal, access }) => {
      const own = await this.prisma.personalSkill.findUnique({ where: { id: params.id, workspaceId }, select: { ownerId: true } });
      if (own && own.ownerId !== principal.userId) throw new NotFoundException(t('error.ai.skillNotFound', { id: params.id }));
      if (!own) await access.requireRole(principal, workspaceId, 'admin');
    });
    this.registry.register('project-manage', (ctx) => this.projectManage(ctx));
    this.registry.register('document-create-under', (ctx) => this.documentCreateUnder(ctx));
    this.registry.register('document-publish-manage', (ctx) => this.documentPublishManage(ctx));
    this.registry.register('workflow-root-edit', (ctx) => this.workflowRootEdit(ctx));
    this.registry.register('notification-subject-view', (ctx) => this.notificationSubjectView(ctx));
  }

  /**
   * A template's own row decides the bar: a workspace-wide row (`projectId`
   * null) or a built-in override changes what every project is offered, so it
   * takes a workspace admin; a project row stays the route's `editor`.
   *
   * On create there is no row yet, so the body answers the same question. A
   * missing row on update/archive is the 404 `TemplatesService.requireRow`
   * throws — the same `error.template.notFound` key, `ref` not `id`.
   */
  private async templateScopeAdmin({ principal, params, body, workspaceId, access }: PolicyContext): Promise<void> {
    if (params.id) {
      // Scoped by workspace even though the guard already resolved it: a policy
      // read that a later route declares with a body source must not act on
      // another tenant's row (TemplatesService scopes every lookup the same way).
      const row = await this.prisma.pageTemplate.findUnique({
        where: { id: params.id, workspaceId },
        select: { projectId: true, builtInKey: true },
      });
      if (!row) throw new NotFoundException(t('error.template.notFound', { ref: params.id }));
      if (!row.projectId || row.builtInKey) await access.requireRole(principal, workspaceId, 'admin');
      return;
    }
    if (!body?.projectId || body.builtInKey !== undefined) await access.requireRole(principal, workspaceId, 'admin');
  }

  /**
   * A workspace glossary term is the whole workspace's vocabulary, so writing
   * one takes an admin; a project's term is written by whoever may edit that
   * project (`requireProjectWrite`, re-expressed here so no `GlossaryService`
   * import is needed). On create a project term's level stays in
   * `GlossaryService.create`, after `requireProjectInWorkspace`'s 400 — asking
   * it here would turn that 400 into the project 404 first.
   */
  private async glossaryWorkspaceTermAdmin({
    principal,
    params,
    body,
    workspaceId,
    access,
    permissions,
  }: PolicyContext): Promise<void> {
    if (!params.id) {
      if (!body?.projectId) await access.requireRole(principal, workspaceId, 'admin');
      return;
    }
    // Scoped by workspace though the guard resolved it from this row: the same
    // read must not answer for another tenant's term if the route's @Access
    // source ever changes.
    const row = await this.prisma.glossaryTerm.findUnique({
      where: { id: params.id, workspaceId },
      select: { projectId: true },
    });
    if (!row) throw new NotFoundException(t('error.glossary.notFound', { id: params.id }));
    if (row.projectId === null) {
      await access.requireRole(principal, workspaceId, 'admin');
      return;
    }
    await permissions.requireLevel(await permissions.scopeFor(principal, workspaceId), { type: 'project', id: row.projectId }, 'edit');
  }

  /** Term extraction reads the page it proposes terms for (#712), so it takes view on that page. */
  private async glossaryDocumentView({ principal, body, workspaceId, permissions }: PolicyContext): Promise<void> {
    if (typeof body?.documentId !== 'string') return;
    await permissions.requireLevel(
      await permissions.scopeFor(principal, workspaceId),
      { type: 'document', id: body.documentId },
      'view',
    );
  }

  /** Archive and unarchive put away other people's pages; the sweep's other actions stay `editor`. */
  private async knowledgeHealthAdminBulk({ principal, body, workspaceId, access }: PolicyContext): Promise<void> {
    const action = body?.action;
    if (typeof action === 'string' && (HEALTH_ADMIN_BULK_ACTIONS as readonly string[]).includes(action)) {
      await access.requireRole(principal, workspaceId, 'admin');
    }
  }

  /** Active learning text reaches a prompt at once, so creating it active is the admin's act. */
  private async aiLearningActivationAdmin({ principal, body, workspaceId, access }: PolicyContext): Promise<void> {
    if (body?.status === 'active') await access.requireRole(principal, workspaceId, 'admin');
  }

  /** A project setting: a workspace admin or the project's maintainer (#919). */
  private async projectManage({ principal, params, permissions }: PolicyContext): Promise<void> {
    await permissions.requireProjectManage(principal, params.id);
  }

  /** A new page under a restricted node inherits it, so placing one there is editing that node (#76). */
  private async documentCreateUnder({ principal, body, workspaceId, permissions }: PolicyContext): Promise<void> {
    if (typeof body?.projectId !== 'string') return;
    await permissions.requireCreateUnder(await permissions.scopeFor(principal, workspaceId), {
      projectId: body.projectId,
      ...(typeof body.parentId === 'string' ? { parentId: body.parentId } : {}),
    });
  }

  /** Publishing a draft opens it to the workspace, which only the page's managers may do (#474). */
  private async documentPublishManage({ principal, params, permissions }: PolicyContext): Promise<void> {
    await permissions.requireLevel(
      await permissions.scopeForDocument(principal, params.id),
      { type: 'document', id: params.id },
      'manage',
    );
  }

  /** A run reads the page into its prompts and writes pages under it, so it takes edit (#1085). */
  private async workflowRootEdit({ principal, body, workspaceId, permissions }: PolicyContext): Promise<void> {
    if (typeof body?.rootDocumentId !== 'string') return;
    await permissions.requireLevel(
      await permissions.scopeFor(principal, workspaceId),
      { type: 'document', id: body.rootDocumentId },
      'edit',
    );
  }

  /**
   * Watching a subject tells you its title on every edit, so the subscription
   * takes the subject's own refusal (#773) — only while `state` is `watching`;
   * muting or forgetting a subject you can no longer open still works.
   */
  private async notificationSubjectView({ principal, body, workspaceId, permissions }: PolicyContext): Promise<void> {
    if (body?.state !== 'watching') return;
    if (typeof body.subjectType !== 'string' || typeof body.subjectId !== 'string') return;
    const resource = await this.notifications.subjectResource(
      workspaceId,
      body.subjectType as NotificationSubjectType,
      body.subjectId,
    );
    await permissions.requireLevel(await permissions.scopeFor(principal, workspaceId), resource, 'view');
  }
}
