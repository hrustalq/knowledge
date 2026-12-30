import { currentTrace, withTrace } from '@knowledge/observability';
import type { AgentActivityEvent } from '@knowledge/contracts/observability';
import { createHash, randomUUID } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type AgentRun } from '@prisma/client';
import { isPrivateRun } from '../ai/run-privacy.js';
import type {
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import {
  AGENT_RUN_MAX_DOCUMENTS,
  type AgentFinding,
  type AgentRunDetails,
  type AgentRunInput,
  type BuiltInAgentKey,
} from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import type { Env } from '../config/env.js';
import {
  EMBEDDING_PROVIDER,
  type EmbeddingProvider,
} from '../embedding/embedding.provider.js';
import { t } from '../i18n/t.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GraphService } from '../graph/graph.service.js';
import {
  AssistantClient,
  ProviderAccountError,
  type AiCallContext,
  type ToolExecutor,
} from '../assistant/assistant.client.js';
import { DecisionClient } from '../assistant/decision.client.js';
import { ConflictsService } from '../conflicts/conflicts.service.js';
import { AssistantReadToolsService } from '../assistant/assistant-read-tools.service.js';
import { CodeResearchService } from '../connectors/code-research/code-research.service.js';
import { RepoSnapshotService } from '../connectors/code-research/repo-snapshot.service.js';
import { PullRequestService } from '../connectors/code-research/pull-request.service.js';
import { ApiDriftService } from '../connectors/code-research/api-drift.service.js';
import { ComponentUsagesService } from '../components/component-usages.service.js';
import { SearchService } from '../search/search.service.js';
import {
  WORKSPACE_AUDIENCE,
  type AccessScope,
} from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { AccessService } from '../auth/access.service.js';
import { ApiFixturesService } from '../api-specs/api-fixtures.service.js';
import { ApiTestSuitesService } from '../api-specs/api-test-suites.service.js';
import { ApiSpecDiffService } from '../api-specs/api-spec-diff.service.js';
import {
  AgentRegistryService,
  type ResolvedAgent,
} from './agent-registry.service.js';
import { AiSkillsService } from '../ai/ai-skills.service.js';
import { WebResearchService } from '../assistant/web-research.service.js';
import { BoardService } from '../projects/board.service.js';
import { AgentLearningsService } from '../ai/agent-learnings.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { GlossaryService } from '../glossary/glossary.service.js';
import { TemplatesService } from '../templates/templates.service.js';
import { CompareService } from '../documents/compare.service.js';
import { TrackerRegistry } from '../connectors/tracker-registry.service.js';
import type { Principal } from '../auth/principal.js';
import type { SkillRoleRequest } from '@knowledge/contracts/ai/skills';
import { SkillPackageResolver, type SkillPackageContext } from '../skill-packages/skill-package-resolver.service.js';
import { READ_TOOL_NAMES, SKILL_TOOLS } from '../assistant/assistant-tool-types.js';
import { capabilitiesFor } from './model-capabilities.js';
import { SkillScriptBroker } from '../skill-packages/skill-script-broker.service.js';
import { SkillPackageFilesService } from '../skill-packages/skill-package-files.service.js';
import { SCRIPT_GUIDANCE, selectTurnSkills } from '../ai/turn-skills.js';
import { appliedSkills } from '../memory/session-evidence.js';
import { currentAgentRun } from '../ai/agent-run-context.js';
export type { AgentRunLog, AgentRunStepInput } from '../ai/agent-run-context.js';
// A value import, not `import type`: DI reads the constructor's emitted type, and a type-only
// import emits `Object`, which `@Optional()` silently resolves to undefined (#1167).
import { MemoryRuntimeService } from '../memory/memory-runtime.service.js';

export interface AgentRunResult {
  summary: string;
  findings: AgentFinding[];
  /** What the run found that is not a finding: the sentinel's usages (#236), the glossarist's watermark (#74). */
  details?: AgentRunDetails;
}

/**
 * How a running executor says where it is (docs/features/29).
 *
 * The processor owns the write — it is the only thing that knows whether this
 * execution still owns the row — so an executor reports rather than updates.
 * Every call is also a heartbeat: `AgentScheduleSweeper` reads `updatedAt` to
 * decide a run is dead, and before this the row went untouched from claim to
 * result however long the run took.
 *
 * Reporting is best-effort by construction: the processor swallows its own
 * failures, so an executor never has to guard a progress call.
 */
export type AgentReporter = (update: {
  /** Free text, rendered through `labelFor` — see AgentRunSummary.stage. */
  stage?: string;
  /** 0–1, and only where it is honest. A step that cannot say omits it. */
  progress?: number;
  /** Something degraded but the run continues. Capped at MAX_RUN_WARNINGS. */
  warning?: string;
}) => Promise<void>;

function duringCall<T>(callId: string, fn: () => T): T {
  const trace = currentTrace();
  return trace ? withTrace({ ...trace, callId }, fn) : fn();
}

function toolError(name: string, args: Record<string, unknown>): AgentActivityEvent['errorCode'] {
  if (name === 'search_knowledge') {
    if (args?.query == null) return 'missing_query';
    if (typeof args.query !== 'string' || !args.query.trim()) return 'invalid_query';
  }
  return 'tool_failed';
}

/**
 * Thrown inside a run that is no longer this execution's (#1247). A pass over
 * many items stops on it (`stopsPass`); the processor's guarded settle then
 * writes nothing, because the row is already `cancelled` or someone else's.
 */
export class RunStoppedError extends Error {
  constructor() {
    super('The run was cancelled');
  }
}

/** The pages a tool result cites — a step's sources (#1247). Web and chat sources carry no page. */
function pagesOf(result: unknown): Array<{ documentId: string; title: string }> {
  const sources = (result as { sources?: unknown }).sources;
  if (!Array.isArray(sources)) return [];
  return sources.flatMap((s: { kind?: string; documentId?: unknown; title?: unknown }) =>
    (s.kind ?? 'document') === 'document' && typeof s.documentId === 'string'
      ? [{ documentId: s.documentId, title: typeof s.title === 'string' ? s.title : '' }]
      : [],
  );
}

/**
 * One background agent (#823): its key and the function that runs it, in its
 * own file under `runners/`. `svc` is the executor itself — the collaborators
 * and the per-run helpers every runner shares — passed rather than injected
 * so a runner is a plain function and the executor stays one provider.
 */
export interface AgentRunner {
  key: BuiltInAgentKey;
  run(
    svc: AgentServices,
    run: AgentRun,
    agent: ResolvedAgent,
    principal: Principal,
    report: AgentReporter,
  ): Promise<AgentRunResult>;
}

/** Findings kept from one run. A wall of findings is not a review, it is noise. */
export const MAX_FINDINGS = 20;

/**
 * What one run's prompt was built from (#305), collected as the executor
 * renders it and stamped on the run at the end. `trusted` holds only text a
 * person wrote or approved — skills, learnings, a styleguide — never page
 * content, which every executor wraps untrusted in the user turn.
 */
interface RunLedger {
  guidance: Promise<string> | null;
  context?: SkillPackageContext & SkillRoleRequest;
  packages?: Awaited<ReturnType<typeof selectTurnSkills>>;
  skills?: ReturnType<typeof appliedSkills>;
  trusted: Set<string>;
  learningIds: string[];
}

/**
 * SHA-256 over a run's trusted prompt: the agent's instructions (the built-in
 * prompt or its override) and the trusted parts, order-free and with empty
 * parts dropped, so an agent with no skills hashes the same whether or not its
 * executor asked for guidance. Untrusted content never reaches it — that is
 * what makes two runs over different pages comparable as one prompt.
 */
export function promptHashOf(
  instructions: string,
  trusted: Iterable<string>,
): string {
  const parts = [...new Set(trusted)].filter((p) => p.trim() !== '').sort();
  return createHash('sha256')
    .update(JSON.stringify([instructions, ...parts]))
    .digest('hex');
}

/**
 * What every runner shares: the executor's collaborators and the per-run
 * helpers (guidance, scope, the model call). A base class rather than a
 * context object so `AgentExecutor` keeps its constructor, which the specs
 * build positionally, and so a runner importing this file never imports the
 * executor that imports it (#822 made the same split for the MCP tools).
 */
@Injectable()
export class AgentServices {
  readonly logger = new Logger('AgentExecutor');
  /** The async context is unique even when two attempts overlap on one worker. */
  private readonly ledgers = new Map<object | string, RunLedger>();
  /** In-flight runs' memory recall, by run id: asked on a run's first model call, so a runner that never calls one never recalls. */
  private readonly memoryGroundings = new Map<string, () => Promise<string>>();
  /**
   * The model client every runner calls (#1167): inside a run, each call's last user turn
   * carries the run's memory recall. One wrapper, so a runner — or a helper it hands this
   * client to — cannot skip it. Services with their own client (`GlossaryService.suggest`,
   * memory's own extraction) are not wrapped.
   */
  readonly client: Pick<AssistantClient, 'chat' | 'runWithTools'>;

  constructor(
    readonly prisma: PrismaService,
    readonly graph: GraphService,
    readonly registry: AgentRegistryService,
    assistant: AssistantClient,
    readonly readTools: AssistantReadToolsService,
    readonly skills: AiSkillsService,
    readonly documents: DocumentsService,
    readonly glossary: GlossaryService,
    readonly code: CodeResearchService,
    readonly snapshots: RepoSnapshotService,
    readonly pullRequests: PullRequestService,
    readonly search: SearchService,
    @Inject(EMBEDDING_PROVIDER) readonly embedding: EmbeddingProvider,
    readonly config: ConfigService<Env, true>,
    readonly permissions: PermissionService,
    readonly learnings: AgentLearningsService,
    readonly componentUsages: ComponentUsagesService,
    readonly templates: TemplatesService,
    readonly apiDrift: ApiDriftService,
    readonly compare: CompareService,
    readonly conflicts: ConflictsService,
    readonly trackers: TrackerRegistry,
    readonly access: AccessService,
    readonly testSuites: ApiTestSuitesService,
    readonly fixtures: ApiFixturesService,
    readonly decision: DecisionClient,
    readonly specDiff: ApiSpecDiffService,
    @Optional() @Inject(MemoryRuntimeService) readonly memory: MemoryRuntimeService | undefined,
    private readonly packages: SkillPackageResolver,
    private readonly packageFiles: SkillPackageFilesService,
    private readonly scriptBroker: SkillScriptBroker,
    readonly board: BoardService,
    readonly web: WebResearchService,
  ) {
    // The same wrapper is where a run's step log is written (#1247): a step per
    // model call (per round of a tool loop) and per tool call, each asked
    // `live` first, so a cancelled run stops before its next step.
    this.client = {
      chat: async (call, messages, opts) => {
        const log = currentAgentRun()?.log;
        if (log && !await log.live(call.config.model)) throw new RunStoppedError();
        const run = currentAgentRun();
        if (run && this.ledgers.get(run)?.packages) call = { ...call, sensitive: true };
        const grounded = await this.withMemoryGrounding(messages, false);
        if (!log) return assistant.chat(call, grounded, opts);
        const model = { name: call.operation, callId: randomUUID(), round: 1 };
        await log.step({ ...model, kind: 'model-start' });
        if (log.signal.aborted) throw new RunStoppedError();
        const started = Date.now();
        try {
          const { content, tokens } = await duringCall(model.callId, () => assistant.chatWithUsage(call, grounded, opts));
          await log.step({ ...model, kind: 'model', tokens: tokens.totalTokens, durationMs: Date.now() - started });
          return content;
        } catch (error) {
          await log.step({ ...model, kind: 'model', ok: false, errorCode: 'model_failed', output: reasonOf(error), durationMs: Date.now() - started });
          throw error;
        }
      },
      runWithTools: async (call, messages, tools, execute, opts) => {
        const run = currentAgentRun();
        const log = run?.log;
        if (log && !await log.live(call.config.model)) throw new RunStoppedError();
        const ledger = run && this.ledgers.get(run);
        const selection = ledger?.packages;
        if (selection) call = { ...call, sensitive: true };
        // Only augment general read loops. A runner with a narrow custom tool
        // list (e.g. note audit) retains its own ceiling.
        if (selection && run?.tools?.length !== 0 && [...READ_TOOL_NAMES].every(name => name === 'search_chat' || tools.some(t => t.function.name === name))) {
          tools = [...tools, ...selection.tools];
          opts = { ...opts, scriptTool: selection.scriptTool };
          const runTool = execute;
          execute = (name, args, id, maxResultChars) => SKILL_TOOLS.has(name)
            ? selection.execute(name, args, ledger?.context?.taskRole, log?.signal ?? opts?.signal)
            : runTool(name, args, id, maxResultChars);
        }
        const allowed = run?.tools;
        if (allowed) tools = tools.filter(tool => allowed.includes(tool.function.name));
        const grounded = await this.withMemoryGrounding(messages, tools.some(t => t.function.name === 'read_skill_file'));
        if (!log) return assistant.runWithTools(call, grounded, tools, execute, opts);
        let round = 0;
        let modelId: string | undefined;
        let modelStart = 0;
        const beginTool = async (name: string) => {
          const step = { name, round, callId: randomUUID() };
          await log.step({ ...step, kind: 'tool-start' });
          return step;
        };
        const logged: ToolExecutor = async (name, args, providerId, maxResultChars) => {
          if (!(await log.live())) throw new RunStoppedError();
          await this.packageGrounding();
          const sensitive = SKILL_TOOLS.has(name);
          const step = { ...await beginTool(name), kind: 'tool' as const, args: sensitive ? '' : JSON.stringify(args) };
          if (log.signal.aborted) throw new RunStoppedError();
          const started = Date.now();
          try {
            const result = await duringCall(step.callId, () => execute(name, args, providerId, maxResultChars));
            await log.step({
              ...step, output: sensitive ? '' : result.content, ok: result.ok ?? true, sources: pagesOf(result),
              durationMs: Date.now() - started, errorCode: result.ok === false ? toolError(name, args) : undefined,
            });
            return result;
          } catch (error) {
            await log.step({ ...step, output: sensitive ? '' : reasonOf(error), ok: false, errorCode: toolError(name, args), durationMs: Date.now() - started });
            throw error;
          }
        };
        let result: Awaited<ReturnType<AssistantClient['runWithTools']>>;
        try {
          result = await assistant.runWithTools(call, grounded, tools, logged, {
            ...opts,
            signal: log.signal,
            onRefused: async (name, args) => {
              await log.step({ ...await beginTool(name), kind: 'tool', args, ok: false, errorCode: 'refused', durationMs: 0 });
            },
            onRoundStart: async (offered) => {
              if (round) await this.packageGrounding();
              modelId = randomUUID();
              const schemaHash = createHash('sha256').update(JSON.stringify(offered)).digest('hex');
              await log.step({ kind: 'model-start', name: call.operation, round: ++round, callId: modelId, schemaHash });
              if (log.signal.aborted) throw new RunStoppedError();
              modelStart = Date.now();
              return modelId;
            },
            onRound: async ({ tokens, durationMs }) => {
              await log.step({ kind: 'model', name: call.operation, round, callId: modelId, tokens: tokens.totalTokens, durationMs });
              modelId = undefined;
            },
          });
        } catch (error) {
          if (modelId && !log.signal.aborted) {
            await log.step({
              kind: 'model', name: call.operation, round, callId: modelId, ok: false,
              output: reasonOf(error), errorCode: 'model_failed', durationMs: Date.now() - modelStart,
            });
          }
          throw error;
        }
        if (result.cancelled) throw new RunStoppedError();
        return result;
      },
    };
  }

  /**
   * What a background agent is told beyond its instructions: the skills it
   * names, the learnings an admin approved for it, and the findings people
   * dismissed on its earlier runs (#70). One helper, so every executor renders
   * the same blocks in the same order and none can forget one.
   *
   * Only a person’s or trigger author’s note may select skills. The rest of
   * runBrief can include an untrusted webhook payload. Project skills need a
   * single attributed project visible to the workspace, even for an admin.
   */
  guidance(run: AgentRun, agent: ResolvedAgent): Promise<string> {
    // Rendered once per run, however many stages ask: the learnings stamped on
    // the run (#305) must be the ones every one of its calls was given.
    const ledger = this.ledgerOf(run);
    ledger.guidance ??= this.renderGuidance(run, agent, ledger);
    return ledger.guidance;
  }

  private async renderGuidance(
    run: AgentRun,
    agent: ResolvedAgent,
    ledger: RunLedger,
  ): Promise<string> {
    const { note, skillScript } = (run.input ?? {}) as AgentRunInput;
    const message = typeof note === 'string' ? note : '';
    const context = ledger.context;
    const pins = context?.principal.apiKey?.projectIds;
    const projectId = context?.projectId;
    const legacyScope = context && projectId && (!pins?.length || pins.includes(projectId))
      ? { scope: await this.runScope(run, context.principal), projectId } : undefined;
    const selection = context?.taskRole ? await selectTurnSkills({
      resolver: this.packages, files: this.packageFiles, allowedTools: agent.tools, context, taskRole: context.taskRole, message, picks: [], pins: agent.skillIds,
      ...(run.trigger === 'manual' && skillScript && capabilitiesFor(agent.config.model, agent.config.capabilities).has('tools') && {
        script: { broker: this.scriptBroker, request: skillScript, agentKey: agent.key, runId: run.id },
      }),
      legacy: await this.skills.activeSkills(run.workspaceId, legacyScope),
    }) : undefined;
    const skills = selection?.skills ?? await this.skills.forTurn(run.workspaceId, message, agent.skillIds, legacyScope);
    const projectIds = await this.runProjects(run);
    const [learnings, dismissed] = await Promise.all([
      this.learnings.promptFor({
        workspaceId: run.workspaceId,
        agentKey: agent.key,
        projectIds,
      }),
      this.learnings.dismissedPrompt(run.workspaceId, agent.key),
    ]);
    const skillText = this.skills.renderPrompt(skills);
    ledger.skills = appliedSkills(skills);
    if (selection?.blocks.length) {
      ledger.packages = selection;
    }
    ledger.trusted.add(skillText);
    ledger.trusted.add(learnings.prompt);
    ledger.learningIds = learnings.learningIds;
    // The dismissed block is not hashed: its titles are the agent's earlier
    // words written from page content, quoted as data, and they change with
    // every dismissal. Hashing them would split one prompt into many.
    const limitation = skillScript ? '\n' + SCRIPT_GUIDANCE : '';
    return skillText + learnings.prompt + dismissed + limitation;
  }

  /** The ledger of one run, created on first use. */
  protected ledgerOf(run: AgentRun): RunLedger {
    let ledger = this.ledgers.get(currentAgentRun() ?? run.id);
    if (!ledger) {
      ledger = { guidance: null, trusted: new Set(), learningIds: [] };
      this.ledgers.set(currentAgentRun() ?? run.id, ledger);
    }
    return ledger;
  }

  /** Trusted text a run's prompt carries besides its guidance — a styleguide's rules. */
  trust(run: AgentRun, part: string): void {
    this.ledgerOf(run).trusted.add(part);
  }

  /**
   * Stamps what produced the run (#305): the model, the prompt hash and the
   * learnings rendered. Guarded on the run still being ours, like every write
   * the processor makes, and never thrown: attribution is observability, and
   * it must not fail a run that did its work.
   */
  protected async stamp(run: AgentRun, agent: ResolvedAgent): Promise<void> {
    const ledger = this.ledgerOf(run);
    this.ledgers.delete(currentAgentRun() ?? run.id);
    try {
      const promptHash = promptHashOf(agent.instructions, ledger.trusted);
      const log = currentAgentRun()?.log;
      if (log) log.promptHash = promptHash;
      const policy = agent.memoryPolicy;
      const measure = ledger.skills?.length && policy && policy.project !== 'off' && policy.skillLearning !== 'off' &&
        !isPrivateRun(run) && await this.memory?.learningEnabled(run.workspaceId).catch(() => false);
      await this.prisma.agentRun.updateMany({
        where: { id: run.id, status: 'running', attempt: run.attempt },
        data: {
          providerId: agent.config.enabled ? agent.config.providerId : null,
          model: agent.config.enabled ? agent.config.model || null : null,
          promptHash,
          learningIds: ledger.learningIds,
          appliedSkills: measure ? ledger.skills : Prisma.DbNull,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Agent run ${run.id} could not record its attribution: ${String(error)}`,
      );
    }
  }

  /** The projects a run is about: its pages', else its connector's. Empty for a workspace-wide run. */
  private async runProjects(run: AgentRun): Promise<string[]> {
    const input = (run.input ?? {}) as AgentRunInput;
    if (input.documentIds?.length) {
      const pages = await this.prisma.document.findMany({
        where: { id: { in: input.documentIds }, workspaceId: run.workspaceId },
        select: { projectId: true },
      });
      return [...new Set(pages.map((p) => p.projectId))];
    }
    if (input.connectorId) {
      const connector = await this.prisma.connector.findFirst({
        where: { id: input.connectorId, workspaceId: run.workspaceId },
        select: { projectId: true },
      });
      return connector?.projectId ? [connector.projectId] : [];
    }
    return [];
  }

  /**
   * What a run may read (#76): its owner's pages, clamped to the workspace
   * audience. A run's summary and findings are listed to every member, and a
   * sentinel's verdict also lands on a pull request, so a page only some
   * members can open must not feed either — even when the owner is an admin.
   * Read once per stage for the run's own enumeration; the tool loop asks
   * again on every call through `ctx.audience`.
   */
  async runScope(run: AgentRun, principal: Principal): Promise<AccessScope> {
    return this.permissions.audienceScope(
      await this.permissions.scopeFor(principal, run.workspaceId),
      WORKSPACE_AUDIENCE,
    );
  }

  /** The tool context every agent loop runs with: the owner, clamped like {@link runScope}. */
  toolCtx(run: AgentRun, principal: Principal) {
    return {
      principal,
      workspaceId: run.workspaceId,
      audience: WORKSPACE_AUDIENCE,
      channel: 'agent' as const,
    };
  }

  /** `recall` runs at most once per run, on its first model call; a failure grounds nothing. */
  setMemoryGrounding(runId: string, recall: () => Promise<string>): void {
    let once: Promise<string> | undefined;
    this.memoryGroundings.set(runId, () => (once ??= recall().catch(() => '')));
  }

  clearMemoryGrounding(runId: string): void {
    this.memoryGroundings.delete(runId);
  }

  /** Reauthorize the original selection without reloading bytes or choosing replacements. */
  private async packageGrounding() {
    const run = currentAgentRun();
    const ledger = run && this.ledgers.get(run);
    if (!ledger || !ledger.context || !ledger.packages) return '';
    const { evidence, blocks } = ledger.packages;
    for (const entry of evidence) {
      if ('installationId' in entry) await this.packages.verify(ledger.context, entry.installationId, entry);
    }
    ledger.skills = evidence;
    return blocks.join('\n\n');
  }

  private async withMemoryGrounding(
    messages: ChatCompletionMessageParam[],
    canRead: boolean,
  ): Promise<ChatCompletionMessageParam[]> {
    const runId = currentAgentRun()?.agentRunId;
    const recall = runId ? this.memoryGroundings.get(runId) : undefined;
    const packages = await this.packageGrounding();
    const limitation = packages && !canRead ? 'Skill file access is unavailable in this call.' : '';
    const memory = [recall && await recall(), packages, limitation].filter(Boolean).join('\n\n');
    if (!memory) return messages;
    const last = messages.at(-1);
    if (last?.role === 'user' && typeof last.content === 'string') {
      return [
        ...messages.slice(0, -1),
        { role: 'user', content: `${memory}\n\n${last.content}` },
      ];
    }
    return [...messages, { role: 'user', content: memory }];
  }

  /**
   * The one model call of a JSON-answering agent: a single JSON call for a
   * model that cannot call tools, else the tool loop with the contract on its
   * last round — `json: true` sets response_format, which suppresses tool
   * calls. `tools` defaults to the read tools, read only on the tool path.
   */
  async callModel(
    call: AiCallContext,
    agent: ResolvedAgent,
    messages: ChatCompletionMessageParam[],
    execute: ToolExecutor,
    tools?: ChatCompletionFunctionTool[],
  ): Promise<string> {
    if (agent.missing.includes('tools'))
      return this.client.chat(call, messages, { json: true });
    return (
      await this.client.runWithTools(
        call,
        messages,
        tools ?? this.readTools.definitions(),
        execute,
        { jsonFinalRound: true },
      )
    ).content;
  }

  /** The read tools as the run's owner, clamped like {@link runScope}. */
  readTool(run: AgentRun, principal: Principal) {
    return (name: string, args: Record<string, unknown>, _id?: string, maxResultChars?: number) =>
      this.readTools.execute(name, args, { ...this.toolCtx(run, principal), maxResultChars });
  }

  /**
   * Whether a failed call ends the pass: every later call would fail the same
   * way when the provider refused the account, or — for a caller that passes
   * `budgetSpent` — when the workspace's budget is spent (429). Says so on the
   * run; anything else costs the caller one item, not the rest.
   */
  async stopsPass(
    error: unknown,
    report: AgentReporter,
    budgetSpent?: () => string,
  ): Promise<boolean> {
    // Cancelled, or handed to a retry (#1247): every later call would stop the same way.
    if (error instanceof RunStoppedError) return true;
    if (
      budgetSpent &&
      error instanceof HttpException &&
      error.getStatus() === HttpStatus.TOO_MANY_REQUESTS
    ) {
      await report({ warning: budgetSpent() });
      return true;
    }
    if (error instanceof ProviderAccountError) {
      await report({
        warning: t('agent.warning.stopped', { error: error.message }),
      });
      return true;
    }
    return false;
  }
}

/** What a warning shows: the message, never `ServiceUnavailableException: …`. */
export function reasonOf(error: unknown): string {
  return errorText(error);
}

/**
 * The page filter a page-scoped run (#70) adds to its gathering query, or
 * nothing. Spread beside the run's `visibilityWhere`, never instead of it:
 * naming a page the owner cannot open narrows the run to nothing, it does not
 * widen what the run may read.
 */
export function pageScope(run: AgentRun): { id?: { in: string[] } } {
  const ids = ((run.input ?? {}) as AgentRunInput).documentIds;
  return Array.isArray(ids) && ids.length > 0
    ? { id: { in: ids.slice(0, AGENT_RUN_MAX_DOCUMENTS) } }
    : {};
}

/**
 * What the run was asked beyond its own instructions: the trigger's or the
 * person's note, and — for a webhook run (#70) — the delivery's body. The note
 * is trusted (an admin or the person pressing Run wrote it); the payload never
 * is, so it reaches the model only inside `wrapUntrusted`. One helper so no
 * executor can render the payload any other way.
 */
export function runBrief(input: unknown): string {
  const { note, payload } = (input ?? {}) as {
    note?: unknown;
    payload?: unknown;
  };
  return (
    (typeof note === 'string' && note
      ? `Extra instructions: ${note}\n\n`
      : '') +
    (typeof payload === 'string' && payload
      ? `What started this run:\n${wrapUntrusted(payload, 'webhook', 'webhook')}\n\n`
      : '')
  );
}
