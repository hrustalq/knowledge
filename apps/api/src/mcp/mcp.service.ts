import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CAPTURE_KIT_CLIENTS, MCP_LEARNING_TARGET, SKILL_DIRS, SKILL_DIR_KEYS, mcpClients, type CaptureKitClient, type SkillDirKey } from '@knowledge/contracts';
import type { CaptureKitResponse, McpSkillStamp, McpMemoryAccess, McpToolSummary, McpToolset, SkillStackResponse, WorkspaceFeature, WorkspaceRole } from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { DEV_PRINCIPAL, type Principal } from '../auth/principal.js';
import { CAPTURE_TOOLS, MCP_SERVER_NAME, authoringOf, featureOfTool, instructionsFor, isOffered, memoryFor, offeredToolsets, settleTools, trackTools } from './mcp-tools.js';
import { publishModeOf } from '../auth/editing-policy.service.js';
import { CAPTURE_KIT_VERSION, renderCaptureKit, renderCaptureKitInstaller } from './capture-kit.js';
import { renderSetupInstaller, type SetupInput } from './setup.js';
import {
  SKILL_STACK_VERSION,
  renderMcpLearnings,
  renderSkill,
  renderSkillStack,
  renderSkillStackInstaller,
  skillStamp,
  type McpLearningGroup,
  type McpWhoami,
  type SkillInput,
  type StackSkill,
} from './skill.js';
import { registerCaptureTools } from './capture-tools.js';
import { json, type McpToolContext } from './tools/context.js';
import { McpServices } from './mcp-services.js';
import { registerSearchTools } from './tools/search.js';
import { registerPagesTools } from './tools/pages.js';
import { registerWorkspaceTools } from './tools/workspace.js';
import { registerNotesTools } from './tools/notes.js';
import { registerMemoryTools } from './tools/memory.js';
import { registerConnectorsTools } from './tools/connectors.js';
import { registerGraphTools } from './tools/graph.js';
import { registerAgentsTools } from './tools/agents.js';
import { registerCodeTools } from './tools/code.js';
import { registerQaTools } from './tools/qa.js';
import { registerDocumentsTools } from './tools/documents.js';
import { registerMergeRequestsTools } from './tools/merge-requests.js';
import { registerResourcesTools } from './tools/resources.js';
import { registerDraftTools, type McpDraftTools } from './draft-tools.js';
import type { AnalyticsCaller } from '../analytics/analytics.recorder.js';
import { PRODUCT_VERSION } from '../config/version.js';

/**
 * MCP tools (plan.md §9). Tool names use underscores (MCP tool names must
 * match [a-zA-Z0-9_-]) but map 1:1 onto the plan's dotted names:
 *
 *   knowledge_search            → knowledge.search            (Phase 1)
 *   knowledge_get_document      → knowledge.get_document      (Phase 1)
 *   knowledge_list_revisions    → knowledge.list_revisions    (Phase 2)
 *   knowledge_compare_revisions → knowledge.compare_revisions (Phase 2)
 *   knowledge_create_branch     → knowledge.create_branch     (Phase 2)
 *   knowledge_create_revision   → knowledge.create_revision   (Phase 2)
 *   knowledge_patch_document    → (#603, line-range edits)
 *   knowledge_find_relations    → knowledge.find_relations    (Phase 4)
 *   knowledge_impact_analysis   → knowledge.impact_analysis   (Phase 4)
 *   knowledge_trace_relation    → knowledge.trace_relation    (Phase 4)
 *   knowledge_code_usages       → where code is used, and the pages documenting it (#236)
 *   knowledge_document_component → draft a component page from code → merge request (#236)
 *   knowledge_list_api_operations → operations of the API specs the caller may open (#78)
 *   knowledge_get_api_operation → one operation's text + the pages linking it (#78)
 *   knowledge_diff_api_spec     → classified spec diff between two revisions (#78)
 *   knowledge_list_test_fixtures → the QA fixture library, by operation or spec (#483)
 *   knowledge_get_test_fixture  → one fixture: steps, the operations it calls, its issues (#483)
 *   knowledge_get_test_suite    → one operation's QA suite, or its bash / Postman export (#468, #483)
 *   knowledge_generate_test_suite → Generate / Regenerate that suite (#468)
 *   knowledge_suggest_test_fixtures → fixtures that could set the suite up, and its bindings (#483)
 *   knowledge_set_test_fixtures → confirm the suite's bindings (#483)
 *   knowledge_get_test_run_plan → the suite as a run plan an agent executes itself (#483)
 *   knowledge_qa_overview       → every operation's QA suite status, worst first (#483)
 *   knowledge_run_test_suite    → run a QA suite on the server against a test environment (#483)
 *   knowledge_get_test_run      → a server run's results, or a suite's recent runs (#483)
 *   knowledge_create_relation   → knowledge.create_relation   (Phase 4, curated)
 *   knowledge_query_graph       → knowledge.query_graph       (Phase 5, audited)
 *   knowledge_get_historical_context → knowledge.get_historical_context (Phase 5)
 *   knowledge_ingest            → knowledge.ingest            (Phase 5)
 *   knowledge_list_projects     → knowledge.list_projects     (projects layer)
 *   knowledge_list_blueprints   → what a new project can start from (#716)
 *   knowledge_scaffold_project  → a project + conventions + pages from a blueprint (#716)
 *   knowledge_get_workspace_graph → knowledge.get_workspace_graph
 *   knowledge_list_workflows    → knowledge.list_workflows    (workflows, feature 17)
 *   knowledge_start_workflow    → knowledge.start_workflow
 *   knowledge_get_workflow_run  → knowledge.get_workflow_run
 *   knowledge_list_connectors   → knowledge.list_connectors   (connectors, feature 19)
 *   knowledge_sync_connector    → knowledge.sync_connector
 *   knowledge_get_connector_run → knowledge.get_connector_run
 *   knowledge_list_agents       → knowledge.list_agents       (agents, feature 20)
 *
 *   knowledge_whoami            → identity, key narrowing, workspaces + projects (feature 33)
 *   knowledge_list_documents    → the page tree of a workspace/project
 *   knowledge_get_document_content → a page's full markdown (read before revising)
 *   knowledge_create_document   → a new page with inline markdown
 *   knowledge_feedback          → rate an answer built from knowledge_search (docs/features/38)
 *   knowledge_report_issue      → report a page as wrong / stale; checked by the sentinel (docs/features/38)
 *   knowledge_lint_draft        → check text against its project's styleguide (#74)
 *   knowledge_get_page_quality  → a page's newest quality score, issues and history (#74)
 *   knowledge_get_page_insights → how often a page is read, by people, the assistant and agents (#79)
 *   knowledge_list_search_gaps  → searches that found nothing or nothing anyone opened (#79)
 *   knowledge_list_memos        → your own memos (recordings) and where each stands (#551)
 *   knowledge_get_memo          → one memo: masked transcript, summary, proposals and drops (#551), plus the participant roster and the speaker matches (#551, #89)
 *
 *   Agent-session memory (issue #73, capture-tools.ts) — writes propose, never publish:
 *   knowledge_capture_decision      → a decision + rationale → merge request (new page or amended page)
 *   knowledge_capture_note          → a gotcha / convention / how-to → merge request
 *   knowledge_propose_glossary_term → a term → the captures inbox, approved by an editor
 *   knowledge_propose_relation      → a frontmatter relation → merge request
 *   knowledge_propose_answer        → a cited answer → merge request
 *   knowledge_find_similar          → the nearest pages by raw cosine, and what a capture would decide
 *   knowledge_list_captures         → captures and where they went
 *
 *   The memory toolset (#1764) — an agent's own memory banks, in native shapes:
 *   knowledge_retain_memory     → store items in a bank (sync or async), with tags, documentId and metadata
 *   knowledge_recall_memory     → the memories of a bank that answer a query, fused and ranked
 *   knowledge_reflect_memory    → an answer written from a bank's memories, its directives and mental models
 *   knowledge_list_memories     → a bank's memories, newest first, paged
 *   knowledge_forget_memory     → delete one memory of a bank
 *
 * Two transports, one tool set (docs/features/33). `buildServer(principal)`
 * binds every tool to a caller: each one runs the same `requireRole` its REST
 * twin's `@Access` does, and every write is attributed to that caller.
 *
 *   stdio (mcp.main.ts)      → optional named key, otherwise the local dev principal
 *                              without private session access.
 *   HTTP  (POST /v1/mcp)     → the bearer's principal, narrowed by its key's
 *                              scope and workspace pin. A read-only key is not
 *                              even offered the write tools.
 */
/**
 * Tools only the API process can serve, passed in by its HTTP controller.
 * The stdio server builds without them (issue #316): it has no collab gateway.
 */
export interface McpExtras {
  drafts?: McpDraftTools;
  /** The HTTP request sent `DNT: 1` or `Sec-GPC: 1` (#79). */
  noTrack?: boolean;
  /**
   * The server instructions with this caller's `mcp` learnings (#305), from
   * `instructionsFor`. Async, so computed by the caller, and only when the
   * request is an `initialize` — the one message that carries instructions.
   */
  instructions?: string;
  /**
   * The sections off in every workspace this caller reaches (#945), from
   * `discoveryFor`: their toolsets are not offered. Async, so computed by the
   * caller. Absent offers every section's tools — the per-call gate is the check.
   */
  offSections?: readonly WorkspaceFeature[];
  memory?: McpMemoryAccess;
  /**
   * Toolsets withheld for a reason no workspace owns (#1410): `notes` until the
   * person turns notes on. Computed by the caller like `offSections`, because the
   * read is async and `buildServer` stays synchronous.
   */
  offToolsets?: readonly McpToolset[];
}


@Injectable()
export class McpService extends McpServices {
  private readonly logger = new Logger(McpService.name);

  async serveStdio(transport = new StdioServerTransport()): Promise<void> {
    const key = this.config.get('MCP_STDIO_API_KEY', { infer: true });
    const principal = key ? await this.tokens.resolve(key, { mcp: true }) : DEV_PRINCIPAL;
    if (key && (principal.mode !== 'api-key' || !key.startsWith('kn_'))) throw new ForbiddenException();
    // ponytail: learnings read once at startup; a learning approved later reaches a restarted stdio server.
    // Likewise the sections and the person's own switches: one turned off later is refused per call
    // until a restart drops its tools.
    const { offSections, memory, offToolsets } = await this.discoveryFor(principal);
    const instructions = await this.instructionsFor(principal, offSections, offToolsets, memory);
    const { server } = this.buildServer(principal, { instructions, offSections, offToolsets, memory });
    if (key) {
      // Gate discovery and resources as well as calls. The SDK installs onmessage before start.
      const start = transport.start.bind(transport);
      transport.start = async () => {
        const receive = transport.onmessage!;
        transport.onmessage = async message => {
          if (await this.tokens.isCurrent(principal).catch(() => false)) receive(message);
          else if ('id' in message) await transport.send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Credential expired or revoked' } });
        };
        await start();
      };
    }
    await server.connect(transport);
  }

  /** The instructions for the tools this caller is offered, plus the team guidance it is given (#305). */
  async instructionsFor(principal: Principal, offSections?: readonly WorkspaceFeature[], offToolsets?: readonly McpToolset[], memory?: McpMemoryAccess): Promise<string> {
    const whoami = await this.whoami(principal);
    return (
      instructionsFor(principal, offSections, authoringOf(whoami.workspaces), offToolsets, memory) +
      renderMcpLearnings(await this.learningsFor(whoami), 'text')
    );
  }

  /**
   * The active `mcp` learnings (#305, phase 3) for every workspace the caller
   * reaches: workspace-wide ones, and those for a project it may see — only
   * the key's projects when the key is narrowed to some. Learnings for every
   * agent are not included (`everyAgent: false`); the budget and the
   * derived/manual split are the agents' (`choosePromptLearnings`).
   */
  private async learningsFor(whoami: McpWhoami): Promise<McpLearningGroup[]> {
    const pin = whoami.apiKey?.projectIds ?? null;
    const groups = await Promise.all(
      whoami.workspaces.map(async (w) => {
        const projects = pin ? w.projects.filter((p) => pin.includes(p.projectId)) : w.projects;
        const names = new Map(projects.map((p) => [p.projectId, p.name]));
        const rows = await this.learnings.forPrompt({
          workspaceId: w.workspaceId,
          agentKey: MCP_LEARNING_TARGET,
          projectIds: [...names.keys()],
          everyAgent: false,
        });
        return { name: w.name, items: rows.map((l) => ({ text: l.text, project: l.projectId ? (names.get(l.projectId) ?? null) : null })) };
      }),
    );
    return groups.filter((g) => g.items.length > 0);
  }

  /** What `principal` would be offered — the connection page's list and the skill's catalogue. */
  toolsFor(principal: Principal, extras: McpExtras = {}): McpToolSummary[] {
    return this.buildServer(principal, extras).tools;
  }

  /**
   * A server whose every tool acts as `principal`. Cheap enough to build per
   * HTTP request (registration is a map insert per tool), which is what lets
   * the HTTP transport stay stateless: no session to pin a principal to.
   */
  buildServer(principal: Principal, extras: McpExtras = {}): { server: McpServer; tools: McpToolSummary[] } {
    const server = new McpServer(
      { name: MCP_SERVER_NAME, version: PRODUCT_VERSION },
      { instructions: extras.instructions ?? instructionsFor(principal, extras.offSections, undefined, extras.offToolsets, extras.memory) },
    );
    // Every call is filed as `mcp` traffic (#79), whoever the principal is.
    const caller: AnalyticsCaller = { principal, channel: 'mcp', ...(extras.noTrack ? { noTrack: true } : {}) };
    const handles = trackTools(
      server,
      (call) => void this.analytics.toolCall(caller, call),
      (tool, args) => this.featureGate(principal, tool, args),
    );
    const guard = this.guardFor(principal);
    const ctx: McpToolContext = {
      server,
      principal,
      caller,
      guard,
      svc: this,
      // A tools/call request has no listing extras. Derive the live offer and stamp from one read.
      whoami: async () => {
        const input = await this.skillInput(principal, undefined, extras);
        const names = new Set(input.tools.map((tool) => tool.name));
        return {
          ...input.whoami,
          memory: input.memory,
          toolsets: offeredToolsets((name) => names.has(name)),
          skill: { stamp: skillStamp(input), kitVersion: CAPTURE_KIT_VERSION },
        };
      },
      skill: () => this.skillFor(principal, undefined, extras),
      stack: () => this.skillStackOf(principal, extras),
      offered: (tool) => isOffered(tool, principal, extras.offSections, extras.offToolsets, extras.memory),
    };
    registerSearchTools(ctx);
    registerPagesTools(ctx);
    registerWorkspaceTools(ctx);
    registerNotesTools(ctx);
    registerMemoryTools(ctx);
    registerConnectorsTools(ctx);
    registerGraphTools(ctx);
    registerAgentsTools(ctx);
    registerCodeTools(ctx);
    registerQaTools(ctx);
    registerDocumentsTools(ctx);
    registerMergeRequestsTools(ctx);
    registerResourcesTools(ctx);

    registerCaptureTools(server, {
      captures: this.captures,
      flows: this.flows,
      principal,
      guard,
      workspaceOfDocument: (id) => this.access.workspaceOfDocument(id),
      json,
    });

    if (extras.drafts?.enabled) {
      registerDraftTools(server, { drafts: extras.drafts, principal, guard, json });
    }

    return { server, tools: settleTools(handles, principal, extras.offSections, extras.offToolsets, extras.memory) };
  }

  /** The SKILL.md for `principal` — see skill.ts. `url` overrides the endpoint it names. */
  async skillFor(principal: Principal, url?: string, extras: McpExtras = {}): Promise<string> {
    return renderSkill(await this.skillInput(principal, url, extras));
  }

  /** What a skill generated for `principal` now would carry (#1349): knowledge_whoami and the connection page. */
  async skillStampFor(principal: Principal, extras: McpExtras = {}): Promise<McpSkillStamp> {
    return { stamp: skillStamp(await this.skillInput(principal, undefined, extras)), kitVersion: CAPTURE_KIT_VERSION };
  }

  /** The same playbooks as a stack: a core skill and one per offered toolset that has one (#945). */
  async skillStackOf(principal: Principal, extras: McpExtras = {}): Promise<StackSkill[]> {
    return renderSkillStack(await this.skillInput(principal, undefined, extras));
  }

  /** The stack as files under a client's skills directory, `dir` a key of SKILL_DIRS. */
  async skillStackFor(principal: Principal, dir: string | undefined, extras: McpExtras = {}): Promise<SkillStackResponse> {
    const key = this.skillDirKey(dir);
    const skills = await this.skillStackOf(principal, extras);
    return {
      version: SKILL_STACK_VERSION,
      dir: SKILL_DIRS[key],
      files: skills.map((s) => ({ path: `${s.name}/SKILL.md`, content: s.content, toolset: s.toolset })),
    };
  }

  /** The stack as a shell script that installs it — `curl … | sh`. */
  async skillStackInstallerFor(principal: Principal, dir: string | undefined, extras: McpExtras = {}): Promise<string> {
    const key = this.skillDirKey(dir);
    return renderSkillStackInstaller(await this.skillStackOf(principal, extras), SKILL_DIRS[key], `${this.publicUrl()}/skills/install?dir=${key}`);
  }

  private skillDirKey(dir: string | undefined): SkillDirKey {
    const key = dir ?? 'claude';
    if (!(SKILL_DIR_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException({
        statusCode: 400,
        message: t('error.capture.skillsDir', { dir: key, dirs: SKILL_DIR_KEYS.join(', ') }),
        reason: 'skills-dir',
      });
    }
    return key as SkillDirKey;
  }

  private async skillInput(principal: Principal, url: string | undefined, extras: McpExtras): Promise<SkillInput> {
    const whoami = await this.whoami(principal);
    const { offSections, memory, offToolsets } = await this.discoveryFor(principal, extras);
    return {
      url: url ?? this.publicUrl(),
      serverName: MCP_SERVER_NAME,
      version: PRODUCT_VERSION,
      authMode: this.config.get('AUTH_MODE') === 'api-key' ? 'api-key' : 'none',
      webUrl: this.webUrl(),
      whoami,
      memory,
      tools: this.toolsFor(principal, { ...extras, offSections, offToolsets, memory }),
      learnings: await this.learningsFor(whoami),
      git: this.config.get('GIT_REMOTE_ENABLED') === true && !offSections.includes('git'),
    };
  }

  /**
   * The capture kit for `client`, generated for `principal` (issue #73) — see
   * capture-kit.ts. Refused to a credential offered no capture tools, whose
   * kit would remind its model to make calls it cannot make.
   */
  async captureKitFor(principal: Principal, client: string): Promise<CaptureKitResponse> {
    if (!(CAPTURE_KIT_CLIENTS as readonly string[]).includes(client)) {
      throw new BadRequestException({
        statusCode: 400,
        message: t('error.capture.kitClient', { client, clients: CAPTURE_KIT_CLIENTS.join(', ') }),
        reason: 'capture-kit-client',
      });
    }
    if (!this.capturesOffered(principal)) {
      throw new ForbiddenException({ statusCode: 403, message: t('error.capture.kitNotOffered'), reason: 'capture-not-offered' });
    }
    const whoami = await this.whoami(principal);
    // A capture key pinned to projects captures into those alone, so the kit names no other.
    const pin = whoami.apiKey?.projectIds ?? null;
    return renderCaptureKit({
      client: client as CaptureKitClient,
      url: this.publicUrl(),
      serverName: MCP_SERVER_NAME,
      webUrl: this.webUrl(),
      workspaces: whoami.workspaces.map((w) => ({
        workspaceId: w.workspaceId,
        name: w.name,
        projects: pin ? w.projects.filter((p) => pin.includes(p.projectId)) : w.projects,
      })),
    });
  }

  /** The same kit as a shell script that installs it — `curl … | sh`. */
  async captureKitInstallerFor(principal: Principal, client: string): Promise<string> {
    return renderCaptureKitInstaller(await this.captureKitFor(principal, client), `${this.publicUrl()}/capture-kit/install`);
  }

  private capturesOffered(principal: Principal): boolean {
    return [...CAPTURE_TOOLS].some((name) => isOffered(name, principal));
  }

  /**
   * One setup script for `clientId` (#1347) — see setup.ts. It composes the
   * skill and capture-kit installers rather than restating them; the kit step
   * is absent for a credential offered no capture tool, as the kit route
   * refuses it. `skill: 'single'` and `kit: 'no'` follow the wizard's answers.
   * `scope: 'project'` (#1348) writes the client's committable config into the
   * repository instead; a client with none is refused with the reason, never
   * given the user-level setup in its place. `signIn: 'oauth'` (#1371)
   * registers the server with no credential and prints how the client signs
   * in; refused while the server signs nobody in, never quietly a key setup.
   */
  async setupInstallerFor(
    principal: Principal,
    clientId: string,
    opts: { skill?: string; kit?: string; scope?: string; signIn?: string } = {},
    extras: McpExtras = {},
  ): Promise<string> {
    const auth = this.config.get('AUTH_MODE') === 'api-key';
    if (opts.signIn !== undefined && opts.signIn !== 'key' && opts.signIn !== 'oauth') {
      throw new BadRequestException({ statusCode: 400, message: t('error.capture.setupSignIn', { signIn: opts.signIn }), reason: 'setup-sign-in' });
    }
    if (opts.signIn === 'oauth' && !(auth && this.config.get('MCP_OAUTH_ENABLED') === true)) {
      throw new BadRequestException({ statusCode: 400, message: t('error.capture.setupSignInOff'), reason: 'setup-sign-in-off' });
    }
    const signIn = opts.signIn === 'oauth' ? 'oauth' : 'key';
    const clients = mcpClients({ url: this.publicUrl(), serverName: MCP_SERVER_NAME, auth, key: null, signIn });
    const client = clients.find((c) => c.id === clientId);
    if (!client) {
      throw new BadRequestException({
        statusCode: 400,
        message: t('error.capture.setupClient', { client: clientId, clients: clients.map((c) => c.id).join(', ') }),
        reason: 'setup-client',
      });
    }
    if (opts.scope !== undefined && opts.scope !== 'user' && opts.scope !== 'project') {
      throw new BadRequestException({ statusCode: 400, message: t('error.capture.setupScope', { scope: opts.scope }), reason: 'setup-scope' });
    }
    const project = opts.scope === 'project' ? client.projectConfig : null;
    if (project && 'refused' in project) {
      throw new BadRequestException({
        statusCode: 400,
        message: t(`error.capture.setupProject.${project.refused === 'no-env-in-headers' ? 'noEnv' : 'noFile'}`, { client: client.name }),
        reason: 'setup-project-unsupported',
        refused: project.refused,
      });
    }
    const stackDir = opts.skill === 'single' ? undefined : SKILL_DIR_KEYS.find((k) => SKILL_DIRS[k] === client.skillDir);
    const kit: SetupInput['kit'] = !client.captureKit
      ? { skipped: 'no-kit' }
      : opts.kit === 'no'
        ? { skipped: 'declined' }
        : !this.capturesOffered(principal)
          ? { skipped: 'not-offered' }
          : await this.captureKitFor(principal, client.captureKit).then((k) => ({
              installer: renderCaptureKitInstaller(k, `${this.publicUrl()}/capture-kit/install`),
              files: k.files.map((f) => f.path),
            }));
    const query = new URLSearchParams({ client: clientId, ...opts });
    return renderSetupInstaller({
      client,
      url: this.publicUrl(),
      serverName: MCP_SERVER_NAME,
      // A client signing in carries no credential, so no placeholder to replace.
      auth: auth && !client.oauth,
      skillStack: stackDir ? await this.skillStackInstallerFor(principal, stackDir, extras) : null,
      skill: !stackDir && client.skillDir ? await this.skillFor(principal, undefined, extras) : null,
      kit,
      project,
      sourceUrl: `${this.publicUrl()}/setup/install?${query}`,
    });
  }

  /** `$API_PUBLIC_URL/v1/mcp` — what every generated config points at. */
  publicUrl(): string {
    const base = this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/+$/, '');
    return `${base}/v1/mcp`;
  }

  /**
   * The workspaces `principal` reaches, oldest first, and its role in each.
   * WorkspacesService.list's rule (dev and platform admins see every
   * workspace), read directly: WorkspacesModule carries a controller and so
   * cannot load in the stdio process.
   */
  private async reachable(principal: Principal) {
    const pinned = principal.apiKey?.workspaceId ?? null;
    const seesAll = principal.mode === 'dev' || principal.isAdmin;
    const memberships = await this.prisma.workspaceMember.findMany({ where: { userId: principal.userId } });
    const roleOf = new Map(memberships.map((m) => [m.workspaceId, m.role as WorkspaceRole]));
    const ids = pinned ? [pinned] : seesAll ? undefined : [...roleOf.keys()];
    const found = await this.prisma.workspace.findMany({
      where: ids ? { id: { in: ids } } : {},
      orderBy: { createdAt: 'asc' },
    });
    // A key pinned to a workspace its owner has since left reaches nothing.
    return { workspaces: found.filter((w) => seesAll || roleOf.has(w.id)), roleOf };
  }

  /** One offer for listings, instructions, skill stamps and tools/call requests without listing extras. */
  async discoveryFor(principal: Principal, extras: McpExtras = {}) {
    const offToolsets = extras.offToolsets ?? await this.offToolsetsFor(principal).catch((err: unknown) => {
      this.logger.warn({ err }, 'MCP note settings unavailable; the notes toolset is withheld');
      return ['notes'] as const;
    });
    if (extras.offSections) {
      return { offToolsets, offSections: extras.offSections, memory: extras.memory ?? memoryFor(principal, extras.offSections) };
    }
    try {
      // Use the actual membership before whoami caps page editing for capture keys.
      const { workspaces, roleOf } = await this.reachable(principal);
      const offSections = await this.features.offEverywhere(workspaces.map((w) => w.id));
      const pin = principal.apiKey?.workspaceId;
      const role = pin && !principal.isAdmin ? (roleOf.get(pin) ?? 'guest') : undefined;
      return { offToolsets, offSections, memory: memoryFor(principal, offSections, role) };
    } catch (err) {
      this.logger.warn({ err }, 'MCP sections unavailable');
      return { offToolsets, offSections: [], memory: memoryFor(principal, [], 'unknown') };
    }
  }

  /**
   * The toolsets a caller's own settings withhold (#1410): `notes` until
   * `NOTES_ENABLED` and the person's row are both on (`NoteSettingsService.availableFor`,
   * the predicate every notes route asks). One query, read per request;
   * stdio reads it once at startup, as it does the sections.
   */
  async offToolsetsFor(principal: Principal): Promise<McpToolset[]> {
    return (await this.noteSettings.availableFor(principal)) ? [] : ['notes'];
  }

  async whoami(principal: Principal): Promise<McpWhoami> {
    const { workspaces: reachable, roleOf } = await this.reachable(principal);
    const projects = await Promise.all(
      reachable.map(async (w) => {
        // A key pinned to a workspace its person has left reaches no project in it.
        const scope = await this.permissions.scopeFor(principal, w.id).catch(() => null);
        return scope ? this.projects.list({ workspaceId: w.id }, scope) : { projects: [], nextCursor: null };
      }),
    );
    // #958: one read for every workspace. Advice for the agent only — the write path enforces the mode —
    // so a failed read says `review`, the path that works in both.
    const modes = await this.prisma.workspaceSettings
      .findMany({ where: { workspaceId: { in: reachable.map((w) => w.id) } }, select: { workspaceId: true, publishMode: true } })
      .then((rows) => new Map(rows.map((r) => [r.workspaceId, r.publishMode])))
      .catch(() => new Map<string, string | null>());
    // A capture key proposes, it does not edit (issue #73): viewer is what it may do with a page.
    const readOnly = principal.apiKey !== undefined && principal.apiKey.scope !== 'write';
    return {
      userId: principal.userId,
      email: principal.email,
      displayName: principal.displayName,
      mode: principal.mode,
      apiKey: principal.apiKey
        ? {
            scope: principal.apiKey.scope,
            workspaceId: principal.apiKey.workspaceId,
            projectIds: principal.apiKey.projectIds?.length ? principal.apiKey.projectIds : null,
          }
        : null,
      workspaces: reachable.map((w) => {
        const role = roleOf.get(w.id) ?? 'admin';
        // A guest reads only what is granted to them (#76), so the workspace's
        // project names are not theirs to list, and a read-only key cannot
        // lift them to viewer.
        const guest = role === 'guest';
        return {
          workspaceId: w.id,
          name: w.name,
          // What this connection may actually do, not merely the membership
          // row: a read-only key caps it, and dev/platform admin has no row.
          role: readOnly && !guest ? 'viewer' : role,
          publishMode: publishModeOf(modes.get(w.id)),
          projects: guest
            ? []
            : projects[reachable.indexOf(w)].projects.map((p) => ({ projectId: p.projectId, name: p.name })),
        };
      }),
    };
  }

  /**
   * The gate every call passes. First the offer rule. Then
   * #604: refuse a tool of a section its workspace switched off, as `@Feature`
   * refuses the REST twin. Membership first, as AclGuard orders it, so the 404
   * tells only a member that the section is off.
   */
  private async featureGate(principal: Principal, tool: string, args: Record<string, unknown>): Promise<void> {
    // A tool outside the key's scope or toolset list is not registered for it (#945); refused here as well.
    if (!isOffered(tool, principal)) throw new ForbiddenException({ statusCode: 403, message: t('error.auth.apiKeyToolNotOffered', { tool }), tool });
    const feature = featureOfTool(tool);
    if (!feature) return;
    const id = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : null);
    const documentId = id('documentId');
    const memoId = id('memoId');
    const runId = tool === 'knowledge_get_workflow_run' ? id('runId') : null;
    // The section is the subject's workspace's, not whatever `workspaceId`
    // says (#1090): a tool acts on the memo, page or run it names, so a call
    // naming one under another workspace is refused rather than gated by the
    // wrong workspace's switch — `knowledge_resolve_conflict`'s rule, for all.
    const subjectWs = documentId
      ? await this.access.workspaceOfDocument(documentId)
      : memoId
        ? await this.access.workspaceOf('memo', memoId)
        : runId
          ? await this.access.workspaceOf('workflow-run', runId)
          : null;
    const named = id('workspaceId');
    if (named && subjectWs && named !== subjectWs) {
      throw new NotFoundException({ statusCode: 404, message: t('error.workspace.subjectElsewhere', { workspaceId: named }) });
    }
    const workspaceId = subjectWs ?? named;
    if (!workspaceId) return;
    await this.access.requireRole(principal, workspaceId, 'viewer', false, { allowGuest: true });
    await this.features.require(workspaceId, feature);
  }
}
