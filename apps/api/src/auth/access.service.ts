import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { hasCapability, type AccessResourceType, type Locale, type MemberCapability, type WorkspaceRole } from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import { userAvatarUrl } from '../common/avatar-url.js';
import { DEV_PRINCIPAL, ROLE_ORDER, type Principal } from './principal.js';
import { AuthPolicyService } from './auth-policy.service.js';
import { memoMember, newAccessContext, runInAccessContext } from './access-context.js';
import { AccessCacheService, memberCacheKey } from '../permissions/access-cache.service.js';
import { t } from '../i18n/t.js';
import { WORKSPACE_SOURCES, workspaceOwnerOf, type RowSource } from './workspace-sources.js';

/**
 * Phase 5 ACLs (plan.md §11): authorization is resolved in PostgreSQL BEFORE
 * any graph/vector query runs. The mandatory workspaceId predicate that
 * GraphService injects into every graph statement is the second half of the
 * same guarantee (plan.md §6 security note).
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: AuthPolicyService,
    private readonly cache: AccessCacheService,
  ) {}

  /** Hide even the existence of a private workspace from discovery probes. */
  async requireLocalAdmin(principal: Principal, workspaceId: string): Promise<void> {
    if (principal.mode !== 'session' || !principal.sessionId) throw new ForbiddenException();
    const member = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, userId: principal.userId, role: 'admin', workspace: { deletedAt: null } },
      select: { userId: true },
    });
    if (!member) throw new NotFoundException();
  }

  async requireRole(
    principal: Principal,
    workspaceId: string,
    role: WorkspaceRole,
    operator = false,
    opts: { allowGuest?: boolean; capture?: boolean; capability?: MemberCapability } = {},
  ): Promise<void> {
    // A key narrows its owner before anything widens them: checked ahead of the
    // platform-admin shortcut, or an admin's read-only key would write anyway.
    if (principal.apiKey) this.requireKeyAllows(principal.apiKey, workspaceId, role, opts);
    if (principal.mode === 'dev') return; // AUTH_MODE=none — full access
    // Ahead of the admin shortcut: a deleted workspace (#479) is gone to everyone,
    // whichever resolver found its id — most read it off a child row that
    // outlives the tombstone until the teardown sweeper reaches it.
    await this.workspaceExists(workspaceId);
    // The workspace's sign-in policy (#75): enforced SSO, keys under it, a
    // session age cap. Ahead of the admin shortcut so an admin's crossing is
    // audited as break-glass; behind the key, which narrows first regardless.
    await this.policy.enforce(principal, workspaceId);
    if (principal.isAdmin) return; // platform admin — implicit admin + operator everywhere
    // One membership read per request (docs/features/90): the guard's
    // `requireResource` and the handler ask the same question, and everything
    // above stays outside the memo — a key, a tombstone and the sign-in policy
    // are re-decided on every call. The process cache (#1652) sits inside the
    // loader, so a request asks it at most once and the next one may not reach
    // PostgreSQL at all.
    const member = await memoMember(principal, workspaceId, () =>
      this.cache.get(memberCacheKey(workspaceId, principal.userId), { workspaceId, userId: principal.userId }, () =>
        this.prisma.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId, userId: principal.userId } },
        }),
      ),
    );
    if (!member) throw new ForbiddenException(t('error.auth.notMember', { workspaceId }));
    // `allowGuest`: a route that filters its answer by page grants reads a
    // guest as a viewer of what they were granted (#76, `@Access({ guests })`).
    const held = member.role === 'guest' && opts.allowGuest ? ROLE_ORDER.viewer : (ROLE_ORDER[member.role as WorkspaceRole] ?? -1);
    if (held < ROLE_ORDER[role]) {
      throw new ForbiddenException(
        t('error.auth.roleRequired', {
          role: t(`role.${role}`),
          workspaceId,
          currentRole: t(`role.${member.role}`),
        }),
      );
    }
    if (operator && !member.trustedOperator) {
      throw new ForbiddenException(t('error.auth.trustedOperatorRequired'));
    }
    // A grained permission beside the role (#468). Platform admins returned
    // above; workspace admins hold every capability through the predicate.
    if (opts.capability && !hasCapability(member, opts.capability)) {
      throw new ForbiddenException(t('error.auth.capabilityRequired', { capability: opts.capability }));
    }
  }

  /**
   * The narrowing a `kn_` key carries (docs/features/33). Exposed separately so
   * a caller with no workspace to resolve (the MCP tool filter) asks the same
   * question the guard does rather than a copy of it.
   *
   * A `capture` key (issue #73) is a read key everywhere except the calls that
   * say `capture: true` — the agent-memory tools and routes, which only ever
   * stage a capture and open a merge request. Even there it reaches editor and
   * no further, so no flag can lift it to merge, approve or administer.
   */
  requireKeyAllows(
    key: NonNullable<Principal['apiKey']>,
    workspaceId: string,
    role: WorkspaceRole,
    opts: { capture?: boolean } = {},
  ): void {
    if (key.workspaceId && key.workspaceId !== workspaceId) {
      throw new ForbiddenException(t('error.auth.apiKeyWorkspace', { workspaceId }));
    }
    if (ROLE_ORDER[role] <= ROLE_ORDER.viewer || key.scope === 'write') return;
    if (key.scope === 'capture') {
      if (opts.capture && role === 'editor') return;
      throw new ForbiddenException(t('error.auth.apiKeyCaptureOnly', { role: t(`role.${role}`) }));
    }
    throw new ForbiddenException(t('error.auth.apiKeyReadOnly', { role: t(`role.${role}`) }));
  }

  /**
   * The principal a stored `created_by` stands for — how unattended work
   * (agent runs, workflow nodes) gets an identity to execute as.
   *
   * A disabled or deleted owner throws: background work never falls back to
   * ambient authority, and there is no service principal for it to become.
   * The one accommodation is the dev/MCP stub id, which has no `users` row by
   * design — the same allowance the merge gates make for that identity, and a
   * no-op under `api-key`, where no real user can hold it.
   *
   * It lives here rather than in each processor because both callers need the
   * exact same rule, and a second copy of it is a second place for the rule to
   * drift (docs/features/20).
   */
  async principalFor(userId: string, locale: Locale): Promise<Principal> {
    if (userId === DEV_PRINCIPAL.userId) return DEV_PRINCIPAL;
    const owner = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!owner || owner.disabledAt) {
      throw new ForbiddenException(t('error.auth.runOwnerUnavailable'));
    }
    return {
      userId: owner.id,
      email: owner.email,
      displayName: owner.displayName,
      avatarUrl: userAvatarUrl(owner),
      mode: 'api-key',
      isAdmin: owner.isAdmin,
      locale,
    };
  }

  /** For @Access(..., 'workspace') routes: 404 for unknown — or deleted (#479) — workspaces before the membership check. */
  async workspaceExists(workspaceId: string): Promise<string> {
    const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, deletedAt: true } });
    if (!ws || ws.deletedAt) throw new NotFoundException(t('error.workspace.notFound', { id: workspaceId }));
    return ws.id;
  }

  /**
   * The workspace the row `id` names belongs to, read from PostgreSQL; 404 when
   * there is no such row. How each source finds it is one row of
   * `WORKSPACE_SOURCES` — the guard and every service resolve through here.
   */
  async workspaceOf(source: RowSource, id: string | number): Promise<string> {
    const workspaceId = await workspaceOwnerOf(this.prisma, source, id);
    if (workspaceId) return workspaceId;
    const row = WORKSPACE_SOURCES[source];
    throw new NotFoundException(t(row.missing, { [row.arg ?? 'id']: id }));
  }

  workspaceOfDocument(documentId: string): Promise<string> {
    return this.workspaceOf('document', documentId);
  }

  workspaceOfProject(projectId: string): Promise<string> {
    return this.workspaceOf('project', projectId);
  }

  async mergeRequestId(number: number): Promise<string> {
    const mr = await this.prisma.mergeRequest.findUnique({ where: { number }, select: { id: true } });
    if (!mr) throw new NotFoundException(t('error.mergeRequest.notFound', { id: number }));
    return mr.id;
  }

  /** The page a merge request changes — what page permissions are checked against (#76). */
  async documentOfMergeRequest(mergeRequestId: string): Promise<{ workspaceId: string; documentId: string }> {
    const mr = await this.prisma.mergeRequest.findUnique({
      where: { id: mergeRequestId },
      select: { documentId: true, document: { select: { workspaceId: true } } },
    });
    if (!mr) throw new NotFoundException(t('error.mergeRequest.notFound', { id: mergeRequestId }));
    return { workspaceId: mr.document.workspaceId, documentId: mr.documentId };
  }

  /** A share link is its page's (#1090): changing or revoking one is held to the page, as creating one is. */
  async documentOfShareLink(shareLinkId: string): Promise<{ workspaceId: string; documentId: string }> {
    const link = await this.prisma.shareLink.findUnique({ where: { id: shareLinkId }, select: { workspaceId: true, documentId: true } });
    if (!link) throw new NotFoundException(t('error.share.notFound', { id: shareLinkId }));
    return link;
  }

  /**
   * An ingestion job is its revision's (#1090): the page it indexes, and the
   * branch that revision is on, so a restricted page's job or a private
   * branch's is refused as the revision itself would be.
   */
  async revisionOfIngestionJob(jobId: string): Promise<{ workspaceId: string; documentId: string; revisionId: string }> {
    const job = await this.prisma.ingestionJob.findUnique({ where: { id: jobId }, select: { workspaceId: true, revisionId: true } });
    const revision = job
      ? await this.prisma.documentRevision.findUnique({ where: { id: job.revisionId }, select: { documentId: true } })
      : null;
    if (!job || !revision) throw new NotFoundException(t('error.ingestionJob.notFound', { id: jobId }));
    return { workspaceId: job.workspaceId, documentId: revision.documentId, revisionId: job.revisionId };
  }

  /**
   * A workflow run is its root page's (#1085): its nodes hold drafts written
   * from that page, so whoever may not open the page may not open the run.
   * Runs keep no FK to the page, so one whose page is gone falls back to the
   * run's project.
   */
  async rootOfWorkflowRun(runId: string): Promise<{ workspaceId: string; resource: { type: AccessResourceType; id: string } }> {
    const run = await this.prisma.workflowRun.findUnique({
      where: { id: runId },
      select: { workspaceId: true, projectId: true, rootDocumentId: true },
    });
    if (!run) throw new NotFoundException(t('error.workflow.runNotFound', { id: runId }));
    const page = await this.prisma.document.findUnique({ where: { id: run.rootDocumentId }, select: { id: true } });
    return {
      workspaceId: run.workspaceId,
      resource: page ? { type: 'document', id: page.id } : { type: 'project', id: run.projectId },
    };
  }

  /**
   * Shares apply only to transcript reads and new turns. Management and
   * single-message routes (capture and feedback) remain owner-only (#772).
   * Anyone else gets the same 404 as a thread that does not exist.
   */
  async requireThreadAccess(
    principal: Principal,
    ref: { threadId: string } | { messageId: string },
    access?: 'read' | 'send',
  ): Promise<void> {
    if (principal.mode === 'dev') return;
    const owner =
      'threadId' in ref
        ? await this.prisma.assistantThread.findUnique({ where: { id: ref.threadId }, select: { createdBy: true } })
        : await this.prisma.assistantMessage
            .findUnique({ where: { id: ref.messageId }, select: { thread: { select: { createdBy: true } } } })
            .then((message) => message?.thread ?? null);
    if (owner?.createdBy === principal.userId) return;
    if (owner && access && 'threadId' in ref) {
      const share = await this.prisma.assistantThreadShare.findUnique({
        where: { threadId_userId: { threadId: ref.threadId, userId: principal.userId } },
      });
      if (share && (access === 'read' || share.mode === 'cowork')) return;
    }
    throw new NotFoundException(
      'threadId' in ref
        ? t('error.assistant.threadNotFound', { id: ref.threadId })
        : t('error.assistant.messageNotFoundById', { id: ref.messageId }),
    );
  }

  /** Apply to every agent history query, including direct IDs. A human share never widens this scope. */
  async agentThreadWhere(principal: Principal, workspaceId: string) {
    await runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.requireRole(principal, workspaceId, 'viewer'));
    return { workspaceId, createdBy: principal.userId, excludedFromAgentSearch: false };
  }

  async memberships(principal: Principal) {
    if (principal.mode === 'dev') return [];
    // A deleted workspace (#479) keeps its member rows until the teardown runs.
    return this.prisma.workspaceMember.findMany({ where: { userId: principal.userId, workspace: { deletedAt: null } } });
  }
}
