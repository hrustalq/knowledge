import { memberProjects, memberQuery, uniqueProject } from '@knowledge/contracts/member-path';
import { UUID_RE } from '@knowledge/contracts/ids';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { AssistantHistoryService } from '../assistant/assistant-history.service.js';
import { isOffered } from './mcp-tools.js';
import { ForbiddenException, Injectable } from '@nestjs/common';
import type { MemberCapability, WorkspaceRole } from '@knowledge/contracts';
import { ConfigService } from '@nestjs/config';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { CompareService } from '../documents/compare.service.js';
import { MergeRequestsService } from '../documents/merge-requests.service.js';
import { MergeRequestThreadsService } from '../documents/merge-request-threads.service.js';
import { SearchService } from '../search/search.service.js';
import { ContextService } from '../context/context.service.js';
import { EntitiesService } from '../entities/entities.service.js';
import { GraphService } from '../graph/graph.service.js';
import { GraphQueryService } from '../graph/graph-query.service.js';
import { PermissionService, type BranchRefs } from '../permissions/permission.service.js';
import { WorkItemHandoffService } from '../connectors/handoff/work-item-handoff.service.js';
import { ResourceAccessService } from '../permissions/resource-access.service.js';
import { AccessRequestsService } from '../permissions/access-requests.service.js';
import { HistoryService } from '../documents/history.service.js';
import { IngestionAdminService } from '../ingestion/ingestion-admin.service.js';
import { CheckpointService } from '../projects/checkpoint.service.js';
import { BoardService } from '../projects/board.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { ProjectScaffoldService } from '../projects/project-scaffold.service.js';
import { BlueprintsService } from '../blueprints/blueprints.service.js';
import { ConnectorProducer } from '../connectors/connector.producer.js';
import { ConnectorsService } from '../connectors/connectors.service.js';
import { ConnectorWorkItemsService } from '../connectors/connector-work-items.service.js';
import { RepoWikiService } from '../connectors/repo-wiki.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { AgentRegistryService } from '../agents/agent-registry.service.js';
import { SharedRedis } from '../redis/shared-redis.js';
import { SkillScriptBroker } from '../skill-packages/skill-script-broker.service.js';
import { SkillPackageFilesService } from '../skill-packages/skill-package-files.service.js';
import { SkillPackageResolver } from '../skill-packages/skill-package-resolver.service.js';
import { AiSkillsService } from '../ai/ai-skills.service.js';
import { AgentLearningsService } from '../ai/agent-learnings.service.js';
import { AccessService } from '../auth/access.service.js';
import { FeaturesService } from '../auth/features.service.js';
import { AiReadableService } from '../ai-readable/ai-readable.service.js';
import { ProvenanceService } from '../feedback/provenance.service.js';
import { AnswerFeedbackService } from '../feedback/answer-feedback.service.js';
import { KnowledgeIssuesService } from '../feedback/knowledge-issues.service.js';
import { VerificationService } from '../verification/verification.service.js';
import { TemplatesService } from '../templates/templates.service.js';
import { ShareLinksService } from '../publishing/share-links.service.js';
import { ExportService } from '../export/export.service.js';
import type { Principal } from '../auth/principal.js';
import { FlowsService } from '../flows/flows.service.js';
import { MemosService } from '../memos/memos.service.js';
import { NotesService } from '../notes/notes.service.js';
import { NoteSearchService } from '../notes/note-search.service.js';
import { NoteSettingsService } from '../notes/note-settings.service.js';
import { MemoryAccessService, type MemoryRole } from '../memory/memory-access.service.js';
import { MemoryRuntimeService } from '../memory/memory-runtime.service.js';
import { MemoryIntakeService } from '../memory/memory-intake.service.js';
import { MemoryRateService } from '../memory/memory-rate.service.js';
import { MemoryRecallService } from '../memory/memory-recall.service.js';
import { MemoryReflectService } from '../memory/memory-reflect.service.js';
import { MemoryWebService } from '../memory/memory-web.service.js';
import { EmbedsService } from '../embeds/embeds.service.js';
import { CaptureService } from '../captures/capture.service.js';
import { WorkGraphService } from '../components/work-graph.service.js';
import { ComponentUsagesService } from '../components/component-usages.service.js';
import { ApiSpecDiffService } from '../api-specs/api-spec-diff.service.js';
import { ApiSpecReadService } from '../api-specs/api-spec-read.service.js';
import { ApiFixturesService } from '../api-specs/api-fixtures.service.js';
import { ApiTestSuiteRequestsService } from '../api-specs/api-test-suite-requests.service.js';
import { ApiTestRunsService } from '../api-specs/api-test-runs.service.js';
import { ComponentDraftsService } from '../components/component-drafts.service.js';
import { StyleLintService } from '../assistant/style-lint.service.js';
import { QualityService } from '../quality/quality.service.js';
import { ReleaseTagsService } from '../temporal/release-tags.service.js';
import { TemporalResolverService } from '../temporal/temporal-resolver.service.js';
import { ConflictsService } from '../conflicts/conflicts.service.js';
import { CommunitiesService } from '../communities/communities.service.js';
import { ChatSearchService } from '../chat/chat-search.service.js';
import { AnalyticsRecorder } from '../analytics/analytics.recorder.js';
import { AnalyticsQueryService } from '../analytics/analytics-query.service.js';
import type { Env } from '../config/env.js';

/**
 * The collaborators every MCP tool reaches, and the per-tool guard (#822).
 * `McpService` extends it; the section registrars under `tools/` depend on
 * this class, never on `McpService`, so the registry and its sections import
 * in one direction only.
 */
@Injectable()
export class McpServices {
  constructor(
    readonly prisma: PrismaService,
    readonly storage: StorageService,
    readonly documents: DocumentsService,
    readonly compare: CompareService,
    readonly search: SearchService,
    readonly context: ContextService,
    readonly mergeRequests: MergeRequestsService,
    readonly mergeRequestThreads: MergeRequestThreadsService,
    readonly entities: EntitiesService,
    readonly graph: GraphService,
    readonly graphQuery: GraphQueryService,
    readonly permissions: PermissionService,
    readonly history: HistoryService,
    readonly ingestionAdmin: IngestionAdminService,
    readonly workflows: WorkflowsService,
    readonly projects: ProjectsService,
    readonly connectors: ConnectorsService,
    readonly workItems: ConnectorWorkItemsService,
    readonly connectorProducer: ConnectorProducer,
    readonly agents: AgentRegistryService,
    readonly access: AccessService,
    readonly features: FeaturesService,
    readonly config: ConfigService<Env, true>,
    readonly aiReadable: AiReadableService,
    readonly provenance: ProvenanceService,
    readonly feedback: AnswerFeedbackService,
    readonly issues: KnowledgeIssuesService,
    readonly verification: VerificationService,
    readonly templates: TemplatesService,
    readonly shareLinks: ShareLinksService,
    readonly exports: ExportService,
    readonly repoWiki: RepoWikiService,
    readonly resourceAccess: ResourceAccessService,
    readonly accessRequests: AccessRequestsService,
    readonly learnings: AgentLearningsService,
    readonly captures: CaptureService,
    readonly componentUsages: ComponentUsagesService,
    readonly componentDrafts: ComponentDraftsService,
    readonly apiSpecs: ApiSpecReadService,
    readonly apiDiffs: ApiSpecDiffService,
    readonly styleLint: StyleLintService,
    readonly quality: QualityService,
    readonly temporal: TemporalResolverService,
    readonly releaseTags: ReleaseTagsService,
    readonly conflicts: ConflictsService,
    readonly communities: CommunitiesService,
    readonly analytics: AnalyticsRecorder,
    readonly analyticsQuery: AnalyticsQueryService,
    readonly chatSearch: ChatSearchService,
    readonly handoffs: WorkItemHandoffService,
    readonly flows: FlowsService,
    readonly fixtures: ApiFixturesService,
    readonly testSuites: ApiTestSuiteRequestsService,
    readonly testRuns: ApiTestRunsService,
    readonly embeds: EmbedsService,
    readonly memos: MemosService,
    readonly blueprints: BlueprintsService,
    readonly scaffolds: ProjectScaffoldService,
    readonly notes: NotesService,
    readonly noteSettings: NoteSettingsService,
    readonly noteSearch: NoteSearchService,
    // The memory toolset (#1764): `memoryAccess` is the resolver every
    // `/v1/memory` route asks, and the rest are the services those routes call.
    readonly memoryAccess: MemoryAccessService,
    readonly memoryIntake: MemoryIntakeService,
    readonly memoryRuntime: MemoryRuntimeService,
    readonly memoryRecall: MemoryRecallService,
    readonly memoryReflect: MemoryReflectService,
    readonly memoryRate: MemoryRateService,
    readonly memoryWeb: MemoryWebService,
    readonly skills: AiSkillsService,
    readonly packages: SkillPackageResolver,
    readonly packageFiles: SkillPackageFilesService,
    readonly redis: SharedRedis,
    readonly scriptBroker: SkillScriptBroker,
    readonly tokens: TokenAuthService,
    readonly sessions: AssistantHistoryService,
    readonly workGraph: WorkGraphService,
    readonly board: BoardService,
    readonly checkpoints: CheckpointService,
  ) {}

  /**
   * The workspaces `principal` reaches, oldest first, and its role in each.
   * WorkspacesService.list's rule (dev and platform admins see every
   * workspace), read directly: WorkspacesModule carries a controller and so
   * cannot load in the stdio process.
   */
  protected async reachable(principal: Principal) {
    const pinned = principal.apiKey?.workspaceId ?? null;
    const seesAll = principal.mode === 'dev' || principal.isAdmin;
    const memberships = await this.prisma.workspaceMember.findMany({ where: { userId: principal.userId } });
    const roleOf = new Map(memberships.map((m) => [m.workspaceId, m.role as WorkspaceRole]));
    let ids = seesAll ? undefined : [...roleOf.keys()];
    if (pinned) ids = [pinned];
    const found = await this.prisma.workspace.findMany({
      where: { deletedAt: null, ...(ids && { id: { in: ids } }) },
      orderBy: { createdAt: 'asc' },
    });
    // A key pinned to a workspace its owner has since left reaches nothing.
    return { workspaces: found.filter((w) => seesAll || roleOf.has(w.id)), roleOf };
  }

  webUrl(): string {
    return this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  /**
   * The per-tool twin of AclGuard: resolve the tool's target to its workspace
   * in PG, then the same `requireRole` a REST route runs — key narrowing
   * included. The dev principal skips the lookup exactly as AclGuard does.
   */
  guardFor(principal: Principal) {
    const check = async (resolve: () => Promise<string>, role: WorkspaceRole, operator = false, capture = false) => {
      if (principal.mode === 'dev') return;
      await this.access.requireRole(principal, await resolve(), role, operator, { capture });
    };
    /**
     * A viewer tool whose answer is filtered to what the caller may open, so
     * a guest passes it too and sees only their grants — the twin of
     * `@Access('viewer', …, { guests: true })` (#76). Returns that scope.
     */
    const pages = async (workspaceId: string) => {
      if (principal.mode !== 'dev') {
        await this.access.requireRole(principal, await this.access.workspaceExists(workspaceId), 'viewer', false, {
          allowGuest: true,
        });
      }
      return this.permissions.scopeFor(principal, workspaceId);
    };
    // Cache roster reads only within this call. A subsequent tool invocation rechecks access.
    const catalog = async () => {
      const { workspaces } = await this.reachable(principal);
      const visible = workspaces.map(w => ({ workspaceId: w.id, name: w.name, slug: w.slug }));
      const rows = new Map<string, Awaited<ReturnType<ProjectsService['list']>>['projects']>();
      return async (workspace?: string, project?: string, path?: string, partial = false) => {
        const query = memberQuery(workspace, project, path);
        const origin = query.path?.origin;
        if (origin && origin !== new URL(this.webUrl()).origin &&
            origin !== new URL(this.config.get('API_PUBLIC_URL', { infer: true })).origin) {
          throw new Error('The link belongs to another Knowledge deployment.');
        }
        const result = await memberProjects(visible, async ({ workspaceId }) => {
          const saved = rows.get(workspaceId);
          if (saved) return saved;
          const scope = await pages(workspaceId);
          const { projects } = await this.projects.list({ workspaceId }, scope);
          rows.set(workspaceId, projects);
          return projects;
        }, { ...query, partial });
        return { query, result };
      };
    };
    const projectList = async (workspace?: string, project?: string, path?: string) => {
      const find = await catalog();
      const { result } = await find(workspace, project, path, true);
      return { ...result, nextCursor: null };
    };
    const searchScope = async (workspace?: string, projectIds?: string[], path?: string, project?: string) => {
      if (project && projectIds) throw new Error('Choose project or projectIds.');
      const refs = project ? [project] : projectIds;
      if (!path && workspace && UUID_RE.test(workspace) && (!refs || refs.every(id => UUID_RE.test(id)))) {
        return { workspaceId: workspace, scope: await pages(workspace), projectIds: refs };
      }
      if (!workspace && !refs?.length && !path) throw new Error('Choose a workspace, project or member URL.');
      const find = await catalog();
      const ids = new Set<string>();
      let workspaceId: string | undefined;
      let localPath = '/';
      for (const ref of refs?.length ? refs : [undefined]) {
        const { query, result } = await find(workspace, ref, path);
        const project = query.project || query.path?.project ? uniqueProject(result.projects) : undefined;
        const next = project?.workspaceId ?? result.workspaces[0]?.workspaceId;
        if (!next || (workspaceId && workspaceId !== next)) throw new Error('Select projects in one workspace.');
        if (project) ids.add(project.projectId);
        workspaceId = next;
        localPath = result.path;
      }
      if (!workspaceId) throw new Error('Choose a workspace.');
      return { workspaceId, scope: await pages(workspaceId), projectIds: [...ids], path: localPath };
    };
    return {
      sessions: async (workspaceId: string) => {
        await check(() => this.access.workspaceExists(workspaceId), 'viewer');
        const live = await this.tokens.sessionGrant(principal);
        if (!live || !isOffered('knowledge_list_sessions', live)) throw new ForbiddenException();
        await this.access.requireRole(live, workspaceId, 'viewer');
        return { principal: live, workspaceId };
      },
      ws: (workspaceId: string, role: WorkspaceRole, operator = false) =>
        check(() => this.access.workspaceExists(workspaceId), role, operator),
      /**
       * `ws` for a CAPTURE_TOOLS handler (issue #73): the one guard that lets a
       * `capture` key reach editor. Never call it from any other tool.
       */
      captureWs: (workspaceId: string) => check(() => this.access.workspaceExists(workspaceId), 'editor', false, true),
      // A page, its merge request or a project: the same page-level check the
      // REST guard makes (#76), so an MCP client opens exactly what its person can.
      // `doc` and `project` return the workspace they resolved, for a tool that then needs its scope.
      doc: async (id: string, role: WorkspaceRole, capability?: MemberCapability) => {
        const workspaceId = await this.access.workspaceOfDocument(id);
        await this.permissions.requireResource(principal, workspaceId, { type: 'document', id }, role, false, { capability });
        return workspaceId;
      },
      /**
       * After `doc`: the branches and revisions a tool names on that page, held
       * to the same role (#474) — the REST guard's `BRANCH_REFS`, per tool.
       */
      branches: async (documentId: string, refs: BranchRefs, role: WorkspaceRole) =>
        this.permissions.requireBranches(
          principal,
          await this.access.workspaceOfDocument(documentId),
          documentId,
          refs,
          role === 'viewer' ? 'view' : 'edit',
        ),
      /** `doc` at editor for a CAPTURE_TOOLS handler, the page twin of `captureWs`. */
      captureDoc: async (id: string) =>
        this.permissions.requireResource(principal, await this.access.workspaceOfDocument(id), { type: 'document', id }, 'editor', false, {
          capture: true,
        }),
      project: async (id: string, role: WorkspaceRole) => {
        const workspaceId = await this.access.workspaceOfProject(id);
        await this.permissions.requireResource(principal, workspaceId, { type: 'project', id }, role, false);
        return workspaceId;
      },
      /** Returns the merge request's workspace, for a tool that then lists its pages. */
      mr: async (id: string, role: WorkspaceRole) => {
        const { workspaceId, documentId } = await this.access.documentOfMergeRequest(id);
        await this.permissions.requireResource(principal, workspaceId, { type: 'document', id: documentId }, role, false);
        return workspaceId;
      },
      /**
       * The per-tool twin of the REST guard's history rule (#958): call it in
       * every tool that lists or compares revisions, reads one that may not be
       * the current page, or answers as of a point. See `requireHistory`.
       */
      history: (workspaceId: string, documentId?: string, revisionIds?: readonly string[]) =>
        this.permissions.requireHistoryAs(principal, workspaceId, documentId, revisionIds),
      /** The caller's page visibility over a workspace, for tools that list pages. */
      scope: (workspaceId: string) => this.permissions.scopeFor(principal, workspaceId),
      pages,
      projectList,
      searchScope,
      // Then the connector's project visibility, as AclGuard does (#555).
      connector: async (id: string, role: WorkspaceRole) => {
        await check(() => this.access.workspaceOf('connector', id), role);
        await this.permissions.requireConnectorVisible(principal, { connectorId: id });
      },
      connectorRun: async (id: string, role: WorkspaceRole) => {
        await check(() => this.access.workspaceOf('connector-run', id), role);
        await this.permissions.requireConnectorVisible(principal, { runId: id });
      },
      // A run is its root page's, as AclGuard resolves it (#1085).
      workflowRun: async (id: string, role: WorkspaceRole) => {
        const { workspaceId, resource } = await this.access.rootOfWorkflowRun(id);
        await this.permissions.requireResource(principal, workspaceId, resource, role, false);
      },
      exportJob: (id: string, role: WorkspaceRole) => check(() => this.access.workspaceOf('export', id), role),
      // The workspace only; whether the caller uploaded it is MemosService's 404 (#551).
      memo: (id: string, role: WorkspaceRole) => check(() => this.access.workspaceOf('memo', id), role),
      /**
       * The notes gate (#1390 § Auth, #1410, #1447): `assertEnabled` — the env
       * ceiling and the person's own switch, read on execution — then, for a
       * write, the key-scope refusal `AclGuard` makes on a REST write. A
       * `capture` key is refused `apiKeyCaptureOnly` and a `read` key
       * `apiKeyReadOnly`; a session and the dev principal carry no key scope and
       * pass. The owner check of a named note stays `NoteAccessService.require`
       * (a bare 404) inside the service.
       */
      notes: async (role: 'read' | 'write' = 'read') => {
        await this.notes.assertEnabled(principal);
        if (role !== 'write') return;
        const scope = principal.apiKey?.scope;
        if (scope && scope !== 'write') {
          throw new ForbiddenException(
            t(scope === 'capture' ? 'error.auth.apiKeyCaptureOnly' : 'error.auth.apiKeyReadOnly', { role: t('role.editor') }),
          );
        }
      },
      /**
       * The memory gate (#1764): the twin of the `memory-bank` `@Access` and
       * `@Feature('memory')` of every `/v1/memory` route, through
       * `MemoryAccessService.caller` — `MEMORY_ENABLED`, the key's pinned
       * workspace (the argument under AUTH_MODE=none), the role (viewer reads,
       * editor or a `capture` key retains), the key's scope and the workspace's
       * `memory` section. Returns that resolved caller, which the handler hands
       * to the service the route uses and attaches the bank to.
       */
      memory: (workspaceId: string | undefined, role: MemoryRole = 'viewer', opts: { capture?: boolean } = {}) =>
        this.memoryAccess.caller(principal, workspaceId, role, opts),
    };
  }
}
