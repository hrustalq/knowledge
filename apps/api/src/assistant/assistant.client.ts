import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import OpenAI from 'openai';
import type {
  ChatCompletionFunctionTool,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import type { ReasoningEffort, AssistantToolCall, AiDiscoveredModel, AiUsageOperation } from '@knowledge/contracts';
import { estimatePrompt, type ContextMeter } from './context-meter.js';
import { clipToolResult, resultChars, toolLimits, type ToolLimits } from './tool-budget.js';
import { ReasoningStream } from './reasoning-stream.js';
import { parseModelList } from './model-list.js';
import { proposalArguments } from './proposal-arguments.js';
import { errorText } from '@knowledge/utils/error-text';
import type { ResolvedAiConfig } from '../ai/ai-config.service.js';
import {
  AiUsageService,
  estimateTokens,
  type AiUsageRecordInput,
  type AiUsageTokens,
} from '../ai/ai-usage.service.js';
import { SESSION_TOOLS, SKILL_TOOLS, FREE_TOOLS, PARALLEL_SAFE_TOOLS, PROMPT_TOOLS, WEB_TOOLS } from './assistant-tool-types.js';
import type { Locale } from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { currentTrace, emitBacktest, withTrace } from '@knowledge/observability';
import { currentAgentRun } from '../ai/agent-run-context.js';
import { deepSeekThinking, effortLevels, providerFetch } from '../ai/provider-endpoint.js';
import { providerHeaders } from '../ai/provider-headers.js';

/** Safe to propagate across the package review boundary. Never attach the SDK error. */
export class TransientSkillReviewError extends Error {}

/**
 * Everything one upstream call needs to know beyond its messages: which
 * provider config to use (feature 12 resolves it per workspace, so it is no
 * longer a boot-time constant) and who to bill the tokens to.
 */
export interface AiCallContext {
  config: ResolvedAiConfig;
  userId: string;
  operation: AiUsageOperation;
  contextMeter?: ContextMeter;
  effort?: ReasoningEffort;
  /** A provider error can echo package instructions or file paths. */
  sensitive?: boolean;
  /** Short, best-effort routing call before the assistant answers. */
  skillSelection?: true;
  threadId?: string;
  /** The project the call is for, when the caller knows it (#927); a run or a thread's page is found without it. */
  projectId?: string | null;
  /**
   * Language the model must answer in (docs/features/18). Applied centrally in
   * `create`/`createStream`, so every caller gets it without editing prompts.
   * `'source'` sends no directive: for a call whose output is stored as the
   * same knowledge as its input (memory facts and observations, #1022), which
   * keeps the language it was written in rather than the caller's.
   */
  locale: Locale | 'source';
}

/**
 * Append the language directive to the outgoing system message (docs/features/18).
 *
 * Done here rather than in each of the prompt builders so a new entry point
 * cannot forget it. Pure — the caller's message array is never mutated, which
 * matters because runWithTools reuses one conversation across rounds.
 */
export function withLocaleDirective(
  messages: ChatCompletionMessageParam[],
  locale: Locale | 'source',
): ChatCompletionMessageParam[] {
  if (locale === 'source') return messages;
  const directive = t('prompt.localeDirective', undefined, locale);
  const at = messages.findIndex((m) => m.role === 'system');
  if (at === -1) return [{ role: 'system', content: directive }, ...messages];
  const system = messages[at];
  if (typeof system.content !== 'string') return messages;
  return messages.map((m, i) =>
    i === at
      ? { ...m, content: `${system.content as string}\n\n${directive}` }
      : m,
  );
}

// Use a fresh catalogue ceiling for this turn without mutating the cached route.
function withModelWindow(ctx: AiCallContext, model?: AiDiscoveredModel): AiCallContext {
  if (!model) return ctx;
  let contextLimit = ctx.config.contextLimit;
  if (model.contextLimit && (!contextLimit || model.contextLimit < contextLimit)) {
    contextLimit = model.contextLimit;
    ctx.contextMeter?.setWindow(contextLimit);
  }
  return { ...ctx, config: { ...ctx.config, contextLimit, providerLimits: model } };
}

// The model and executor need the original arguments. The live and saved
// tool traces do not need a copy of a web query or an outbound URL.
function traceArguments(call: { name: string; arguments: string }): string {
  return SESSION_TOOLS.has(call.name) || WEB_TOOLS.has(call.name) || SKILL_TOOLS.has(call.name) ? '' : call.arguments.slice(0, 500);
}

function toolArguments(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    // Let the tool return its structured error for missing arguments.
    return {};
  }
}

/** How many distinct provider configurations keep a live SDK instance. */
const CLIENT_CACHE_MAX = 32;

/** More than any admin will read: a limit on what one upstream answer can put in a response. */
const MODEL_LIST_MAX = 2_000;
const CATALOGUE_TTL_MS = 10 * 60_000;

// A batch can spend many calls, and a refused call spends none. Bound both axes.
const roundsFor = (budget: number): number => Math.min(264, Math.max(12, budget + 8));

const FINISH = 'Finish your answer using what you gathered. Say plainly what you could not check. ' +
  'Never write tool-call syntax. Only refer to a form or button if its tool already succeeded.';

const LAST_ROUND_NUDGE: ChatCompletionMessageParam = {
  role: 'system',
  content: FINISH + ' No more tools are available. Ask any outstanding question in plain text.',
};

function closingInstruction(offered: ChatCompletionFunctionTool[], promptSent: boolean): ChatCompletionMessageParam {
  if (promptSent) return { role: 'system', content: FINISH + ' The question was sent. Do not repeat it.' };
  if (!offered.length) return LAST_ROUND_NUDGE;
  return {
    role: 'system',
    content: FINISH + ' No further research is available. You may still use ' +
      offered.map(t => t.function.name).join(' or ') + ' if needed.',
  };
}

/**
 * Last-resort scrub of tool-call markup that reached the prose anyway.
 *
 * Providers leak their internal call syntax under load or after a refusal, and
 * the alternative to stripping it is showing the reader machine tokens and
 * calling them an answer. Deliberately narrow: it only removes the leaked
 * block, never rewrites the model's actual words.
 */
export function stripToolMarkup(content: string): string {
  if (!content.includes('DSML') && !content.includes('tool_calls'))
    return content;
  return content
    .replace(
      /<[|｜\s]*DSML[\s\S]*?(?:<\/[|｜\s]*DSML[|｜\s]*(?:tool_)?calls\s*>|$)/g,
      '',
    )
    .replace(/<\s*tool_calls\s*>[\s\S]*?(?:<\/\s*tool_calls\s*>|$)/g, '')
    .replace(/<\/\s*tool_calls\s*>/g, '')
    .trim();
}

/** Provider-reported usage → our shape. */
export function fromUsage(
  usage: OpenAI.Completions.CompletionUsage,
): AiUsageTokens {
  // DeepSeek reports cache hits at the top level, OpenAI and gen-api under the details; gen-api adds its charge.
  const extra = usage as { prompt_cache_hit_tokens?: number; cost?: unknown };
  return {
    promptTokens: usage.prompt_tokens ?? 0,
    completionTokens: usage.completion_tokens ?? 0,
    totalTokens:
      usage.total_tokens ??
      (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
    estimated: false,
    cachedPromptTokens:
      extra.prompt_cache_hit_tokens ??
      usage.prompt_tokens_details?.cached_tokens ??
      0,
    ...(typeof extra.cost === 'number' ? { reportedCost: extra.cost } : {}),
  };
}

/**
 * Fallback when the provider reports nothing — several OpenAI-compatible
 * servers ignore `stream_options`, and an errored call never reports at all.
 * Flagged `estimated` so the UI can say so rather than implying billing truth.
 */
function estimateFor(
  messages: ChatCompletionMessageParam[],
  completion: string,
  tools?: unknown,
  calls?: unknown[],
): AiUsageTokens {
  const promptTokens = estimatePrompt(messages, tools);
  const completionTokens = estimateTokens(completion + (calls?.length ? JSON.stringify(calls) : ''));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  };
}

interface ToolLoopResult {
  content: string;
  trace: AssistantToolCall[];
  cancelled: boolean;
  budgetExhausted?: boolean;
}

export interface ToolExecutionResult {
  content: string;
  ok?: boolean;
  /**
   * A human name for what this call touched (#1598) — a page title, the query,
   * a host and path. The executor derives it where the tool's own result is
   * known (`assistant-tool-label.ts`); absent means the transcript shows the
   * call's verb alone, never the raw arguments.
   */
  label?: string;
}

/** `callId` is the model's id for this call — what lets a streamed preview and its execution be matched up. */
export type ToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  callId?: string,
  maxResultChars?: number,
) => Promise<ToolExecutionResult>;

/**
 * The provider refused the account, not the request — out of credit (402) or
 * a rejected key (401/403). Every later call fails the same way, so a pass
 * over many pages stops at the first one (`stopsPass` in the agent executor).
 */
export class ProviderAccountError extends ServiceUnavailableException {}

/**
 * Records one upstream model call: its `ai_usage` row and its measurement
 * twin on the JSONL stream. Every client funnels through here — including
 * failure and cancellation paths, the calls worth measuring most.
 *
 * Deliberately not awaited: token accounting is observability, and a failed
 * insert must never turn a good answer into an error (AiUsageService.record
 * swallows and warns, same as ActivityService). The ai_usage row stays billing
 * truth in Postgres; the event carries the trace id, so a model or prompt
 * change can be compared against the run before it without a SQL join per
 * experiment.
 */
export function recordAiCall(
  usage: AiUsageService,
  input: AiUsageRecordInput,
): void {
  void usage.record(input);
  emitBacktest({
    ...(currentTrace() ?? { traceId: 'unscoped', source: 'cli' as const }),
    workspaceId: input.config.workspaceId,
    userId: input.userId,
    kind: 'ai.call',
    ts: new Date().toISOString(),
    durationMs: input.durationMs,
    operation: input.operation,
    provider: input.config.provider,
    model: input.config.model,
    promptTokens: input.tokens.promptTokens,
    completionTokens: input.tokens.completionTokens,
    toolCallCount: input.toolCallCount ?? 0,
    ok: input.ok,
    estimated: input.tokens.estimated,
  });
}

/**
 * An upstream failure as the error a caller sees. A refused account (402, or
 * a 401/403 key) is a `ProviderAccountError`, which stops a pass over many
 * pages; any other status, or no response at all, is a plain 503.
 */
export function upstreamException(
  logger: Logger,
  label: string,
  err: unknown,
  http: { status?: number; message: string } | null,
): ServiceUnavailableException {
  if (http) {
    logger.warn(
      `${label} upstream ${http.status}: ${String(http.message).slice(0, 300)}`,
    );
    if (http.status === 402)
      return new ProviderAccountError(t('error.assistant.upstreamNoCredit'));
    if (http.status === 401 || http.status === 403) {
      return new ProviderAccountError(
        t('error.assistant.upstreamAuth', { status: http.status }),
      );
    }
    return new ServiceUnavailableException(
      http.status
        ? t('error.assistant.upstreamStatus', { status: http.status })
        : t('error.assistant.upstreamError'),
    );
  }
  logger.warn(
    `${label} request failed: ${errorText(err)}`,
  );
  return new ServiceUnavailableException(t('error.assistant.unreachable'));
}

/**
 * Thin wrapper around the official OpenAI SDK: one place that knows how a
 * resolved config becomes a client, the error mapping, the bounded
 * tool-calling loop (harness), and where token usage is recorded. Services
 * never touch the SDK directly.
 *
 * Since feature 12 the configuration arrives per call (`AiCallContext`) rather
 * than being read once in the constructor, so an admin can change model or
 * provider from the settings UI without restarting the API. SDK instances are
 * cached by the fields that actually shape a connection.
 */
@Injectable()
export class AssistantClient {
  private readonly logger = new Logger(AssistantClient.name);
  private readonly clients = new Map<string, OpenAI>();
  // Each SDK instance is scoped to the endpoint, credentials and network policy.
  private readonly catalogues = new WeakMap<OpenAI, { until: number; models: Promise<AiDiscoveredModel[]> }>();

  constructor(private readonly usage: AiUsageService) {}

  /**
   * One SDK instance per distinct (provider kind, endpoint, credential, timeout).
   * Bounded so a workspace churning its settings cannot grow the map without
   * limit; the eviction is plain insertion-order (oldest first), which is
   * enough for something this small.
   *
   * The kind is part of the key because it decides the headers: an OpenCode Go
   * client carries a session id that another kind's client must not send, and
   * shares its `ses_…` across every call that reuses the instance (#1761).
   */
  private clientFor(config: ResolvedAiConfig): OpenAI {
    if (!config.enabled) {
      throw new ServiceUnavailableException(
        t('error.assistant.providerDisabled'),
      );
    }
    const key = `${config.provider}|${config.baseUrl}|${config.apiKey}|${config.timeoutMs}|${config.privateOk}`;
    const hit = this.clients.get(key);
    if (hit) return hit;
    // The headers the provider kind needs besides the key (OpenCode Go's
    // session id, #1761); the cache key above carries the kind so a client
    // built for another kind cannot carry the wrong ones.
    const defaultHeaders = providerHeaders(config.provider);
    const client = new OpenAI({
      baseURL: config.baseUrl || undefined,
      // Local OpenAI-compatible servers (Ollama, LM Studio) need no key.
      apiKey: config.apiKey || 'unused',
      timeout: config.timeoutMs,
      maxRetries: 1,
      defaultHeaders,
      // A workspace base URL is dialled through the SSRF filter (GHSA-7hf4-5chc-29gr).
      fetch: providerFetch(config.privateOk),
    });
    if (this.clients.size >= CLIENT_CACHE_MAX) {
      const oldest = this.clients.keys().next().value;
      if (oldest !== undefined) this.clients.delete(oldest);
    }
    this.clients.set(key, client);
    return client;
  }

  /** What the endpoint says it serves, sorted, with whatever price it lists (#1760). Throws with the upstream message when it has no list. */
  async listModels(config: ResolvedAiConfig): Promise<AiDiscoveredModel[]> {
    const client = this.clientFor(config);
    const page = await client.models.list();
    // The SDK's Model type knows only `id`; an aggregator's name, limits and
    // cost ride on the same JSON, so they are read from the raw entry.
    const models = parseModelList(page.data).slice(0, MODEL_LIST_MAX);
    this.catalogues.set(client, { until: Date.now() + CATALOGUE_TTL_MS, models: Promise.resolve(models) });
    return models;
  }

  /** Share one short lookup across simultaneous runs. A missing /models route
   * cannot block tool use or cause a retry on each round. */
  async cachedModels(config: ResolvedAiConfig): Promise<AiDiscoveredModel[]> {
    if (!config.enabled || !config.baseUrl) return [];
    const client = this.clientFor(config);
    let entry = this.catalogues.get(client);
    if (!entry || entry.until <= Date.now()) {
      const models = this.listModelsForTools(client, config.timeoutMs);
      entry = { until: Date.now() + CATALOGUE_TTL_MS, models };
      this.catalogues.set(client, entry);
    }
    return entry.models;
  }

  private async toolModel(config: ResolvedAiConfig, tools: ChatCompletionFunctionTool[]) {
    if (!tools.length) return;
    const live = (await this.cachedModels(config)).find(row => row.code === config.model);
    return { code: config.model, ...config.providerLimits, ...live };
  }

  private async listModelsForTools(client: OpenAI, timeoutMs: number): Promise<AiDiscoveredModel[]> {
    try {
      const page = await client.models.list({ timeout: Math.min(timeoutMs, 2_000), maxRetries: 0 });
      return parseModelList(page.data).slice(0, MODEL_LIST_MAX);
    } catch {
      return [];
    }
  }

  /** Single-shot completion (review / suggest). `json` asks for a JSON object response. */
  async chat(
    ctx: AiCallContext,
    messages: ChatCompletionMessageParam[],
    opts?: { json?: boolean },
  ): Promise<string> {
    const completion = await this.create(ctx, {
      messages,
      ...(opts?.json
        ? { response_format: { type: 'json_object' as const } }
        : {}),
    });
    const choice = completion.choices[0];
    if ((ctx.skillSelection || ctx.operation === 'chat-title' || ctx.operation === 'skill-package-review') && choice?.finish_reason !== 'stop') return '';
    if (ctx.operation === 'skill-package-review' && (choice.message.refusal || choice.message.tool_calls?.length)) return '';
    return choice?.message?.content ?? '';
  }

  /** `chat`, with the tokens the call was billed for — for a caller whose own response reports them (#986). */
  async chatWithUsage(
    ctx: AiCallContext,
    messages: ChatCompletionMessageParam[],
    opts?: { json?: boolean },
  ): Promise<{ content: string; tokens: AiUsageTokens }> {
    const completion = await this.create(ctx, {
      messages,
      ...(opts?.json
        ? { response_format: { type: 'json_object' as const } }
        : {}),
    });
    const content = completion.choices[0]?.message?.content ?? '';
    return {
      content,
      tokens: completion.usage
        ? fromUsage(completion.usage)
        : estimateFor(withLocaleDirective(messages, ctx.locale), content),
    };
  }

  /**
   * The tool harness: a bounded agentic loop. The model may call the given
   * tools; every call is executed through `execute` (which enforces access
   * control) and the result fed back. When the budget is spent the final
   * round runs WITHOUT tools so the model must answer with what it has.
   */
  async runWithTools(
    ctx: AiCallContext,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[],
    execute: ToolExecutor,
    /**
     * Ask for a JSON object on the final, toolless round. `json_object` cannot
     * be set on a tool-calling round — it suppresses tool calls outright — so a
     * caller with a JSON output contract (the cartographer) gets it applied only
     * where no tools are offered.
     */
    opts?: {
      scriptTool?: () => ChatCompletionFunctionTool | undefined;
      jsonFinalRound?: boolean;
      /** Stops the loop before its next round or side effect — a background run that was cancelled (#1247). */
      signal?: AbortSignal;
      onRoundStart?: (offered: ChatCompletionFunctionTool[]) => Promise<string>;
      onRefused?: (name: string, args: string) => Promise<void>;
      /** After each model round, with what it cost — a background run's step log (#1247). */
      onRound?: (round: { tokens: AiUsageTokens; durationMs: number }) => Promise<void>;
    },
  ): Promise<ToolLoopResult & { usage: AiUsageTokens }> {
    const usage: AiUsageTokens = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimated: false,
      cachedPromptTokens: 0,
    };
    const model = await this.toolModel(ctx.config, tools);
    ctx = withModelWindow(ctx, model);
    const result = await this.toolLoop(
      ctx.config.maxToolCalls,
      messages,
      tools,
      execute,
      {
        limits: toolLimits(ctx.config, model), locale: ctx.locale,
        scriptTool: opts?.scriptTool,
        jsonFinalRound: opts?.jsonFinalRound,
        signal: opts?.signal,
        onRefused: opts?.onRefused,
        complete: async (params) => {
          const callId = await opts?.onRoundStart?.(params.tools ?? []);
          const trace = currentTrace();
          const started = Date.now();
          const completion = callId && trace
            ? await withTrace({ ...trace, callId }, () => this.create(ctx, params))
            : await this.create(ctx, params);
          const message = completion.choices[0]?.message;
          // No choices at all is an upstream failure, not an empty answer.
          if (!message)
            throw this.upstreamError(
              new Error('Provider returned no completion choices'),
            );
          const tokens = completion.usage
            ? fromUsage(completion.usage)
            : estimateFor(withLocaleDirective(params.messages, ctx.locale), message.content ?? '', params.tools, message.tool_calls);
          usage.promptTokens += tokens.promptTokens;
          usage.completionTokens += tokens.completionTokens;
          usage.totalTokens += tokens.totalTokens;
          usage.estimated ||= tokens.estimated;
          usage.cachedPromptTokens =
            (usage.cachedPromptTokens ?? 0) + (tokens.cachedPromptTokens ?? 0);
          if (tokens.reportedCost !== undefined)
            usage.reportedCost =
              (usage.reportedCost ?? 0) + tokens.reportedCost;
          await opts?.onRound?.({ tokens, durationMs: Date.now() - started });
          const toolCalls = (message.tool_calls ?? [])
            .filter(
              (c): c is ChatCompletionMessageFunctionToolCall =>
                c.type === 'function',
            )
            .map((c) => ({
              id: c.id,
              name: c.function.name,
              arguments: c.function.arguments,
            }));
          // The provider's own message goes back into the transcript, whatever else it carries.
          return {
            content: message.content ?? '',
            toolCalls,
            cancelled: false,
            assistant: message,
            used: tokens.totalTokens,
          };
        },
      },
    );
    return { ...result, usage };
  }

  /**
   * Streaming twin of {@link runWithTools}. Same bounded loop, same access
   * control, but the model's prose is handed to `on.delta` as it arrives and
   * tool calls are announced on both edges.
   *
   * The loop is round-based: the model may narrate, call tools, and narrate
   * again. `on.roundEnd` fires with whatever prose preceded a tool round, so
   * the caller can keep that as reasoning without it leaking into the final
   * answer — only the last round is returned as `content`, exactly matching
   * the non-streaming path.
   */
  async runWithToolsStream(
    ctx: AiCallContext,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[],
    execute: ToolExecutor,
    on: {
      scriptTool?: () => ChatCompletionFunctionTool | undefined;
      summary?: (text: string) => void;
      delta: (text: string) => void;
      toolStart: (tool: string, args: string) => Promise<void> | void;
      toolEnd: (tool: string, ok: boolean) => Promise<void> | void;
      roundEnd: (text: string) => void;
      /**
       * A tool call's arguments grew. Fires per fragment, before the call has
       * finished arriving — for a caller that can use half an argument list
       * (`edit_draft` streams its text into the editor). Optional; nothing
       * else in the harness reads arguments before they are complete.
       */
      toolArgs?: (call: {
        id: string;
        name: string;
        arguments: string;
      }) => void;
    },
    /** Aborted when the client hangs up — see the controller's Stop handling. */
    signal?: AbortSignal,
  ): Promise<ToolLoopResult> {
    const model = await this.toolModel(ctx.config, tools);
    ctx = withModelWindow(ctx, model);
    const reasoning = on.summary ? new ReasoningStream(on.summary, ctx.effort, model?.outputLimit) : undefined;
    return this.toolLoop(ctx.config.maxToolCalls, messages, tools, execute, {
      ...on,
      limits: toolLimits(ctx.config, model), locale: ctx.locale,
      signal,
      complete: (params) =>
        this.createStream(ctx, params, on.delta, signal, on.toolArgs, reasoning),
    });
  }

  /**
   * The one round loop behind {@link runWithTools} and {@link runWithToolsStream}.
   * `complete` runs one round, buffered or streamed; the hooks and `signal`
   * are the stream's.
   */
  async toolLoop(
    maxToolCalls: number,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[],
    execute: ToolExecutor,
    loop: {
      limits?: ToolLimits;
      locale?: AiCallContext['locale'];
      complete: (params: {
        messages: ChatCompletionMessageParam[];
        tools?: ChatCompletionFunctionTool[];
        response_format?: { type: 'json_object' };
      }) => Promise<{
        content: string;
        toolCalls: Array<{ id: string; name: string; arguments: string }>;
        cancelled: boolean;
        continuation?: string;
        used?: number;
        /** The assistant turn to replay; built from `content` + `toolCalls` when absent. */
        assistant?: ChatCompletionMessageParam;
      }>;
      scriptTool?: () => ChatCompletionFunctionTool | undefined;
      jsonFinalRound?: boolean;
      signal?: AbortSignal;
      onRefused?: (name: string, args: string) => Promise<void>;
      toolStart?: (tool: string, args: string) => Promise<void> | void;
      toolEnd?: (tool: string, ok: boolean) => Promise<void> | void;
      roundEnd?: (text: string) => void;
    },
  ): Promise<ToolLoopResult> {
    const { signal } = loop;
    const trace: AssistantToolCall[] = [];
    const convo: ChatCompletionMessageParam[] = [...messages];

    const free = tools.filter((t) => FREE_TOOLS.has(t.function.name));
    const { limits = {}, locale = 'source' } = loop;
    const maxRounds = roundsFor(Math.min(maxToolCalls, limits.calls ?? Infinity));
    let callsLeft = limits.calls ?? Infinity;
    let serverLeft = limits.serverCalls ?? Infinity;
    const deadline = Date.now() + (limits.timeMs ?? Infinity);
    let tokensLeft = limits.tokens ?? Infinity;
    let previousReads = '';
    let repeatedReads = 0;
    let incompleteProposals = 0;
    let promptSent = false;
    let closingAttempted = false;
    let used = 0;
    let contextFull = false;
    // Prose from the round that asked the user something (#1186): kept as part of
    // the answer, ahead of whatever the closing round says about the form.
    let asked = '';
    const answer = (text: string) => stripToolMarkup([asked, text.trim()].filter(Boolean).join('\n\n'));

    for (let round$ = 0; ; round$++) {
      if (signal?.aborted) return { content: '', trace, cancelled: true };
      // A hard stop independent of the budget: free tools do not consume it,
      // so without this a model that kept calling one could loop forever.
      // Defensive only: the last permitted round is forced toolless below, so
      // the loop normally exits through the no-tools-requested return with real
      // prose. This used to return '' — a blank bubble shown to the reader as
      // the answer, which is worse than saying plainly that nothing came back.
      if (round$ >= maxRounds)
        return {
          content: t('error.assistant.roundsExhausted'),
          trace,
          cancelled: false,
        };

      const budgetLeft = maxToolCalls - trace.filter((c) => !FREE_TOOLS.has(c.tool)).length;
      // Spending the budget is no longer the only way to reach the end: the
      // final round offers no tools at all, so a model that would otherwise keep
      // calling has to answer with what it has.
      // A successful load in the preceding round may have unlocked one explicit request.
      const script = loop.scriptTool?.();
      const available = script ? [...tools, script] : tools;
      const onlyQuestions = serverLeft <= 0 || repeatedReads >= 3 || incompleteProposals >= 3;
      const closing = budgetLeft <= 0 || onlyQuestions;
      let candidates = closing ? free : available;
      if (onlyQuestions) candidates = free.filter(t => PROMPT_TOOLS.has(t.function.name));
      if (limits.input !== undefined && !contextFull) {
        const estimate = estimatePrompt(withLocaleDirective(convo, locale), candidates);
        contextFull = Math.max(used, estimate) >= limits.input;
      }
      const finalRound = contextFull || callsLeft <= 0 || limits.serverCalls === 0 || promptSent || closingAttempted ||
        tokensLeft <= 0 || Date.now() >= deadline || round$ >= maxRounds - 1;
      const offered = finalRound ? [] : candidates;
      const round = await loop.complete({
        messages: (finalRound || closing) && tools.length ? [...convo, closingInstruction(offered, promptSent)] : convo,
        ...(offered.length > 0 ? { tools: offered } : {}),
        ...(loop.jsonFinalRound && offered.length === 0
          ? { response_format: { type: 'json_object' as const } }
          : {}),
      });

      if (round.cancelled)
        return {
          content: stripToolMarkup(round.content),
          trace,
          cancelled: true,
        };
      if (round.toolCalls.length === 0) {
        const result: ToolLoopResult = { content: answer(round.content), trace, cancelled: false };
        if (trace.length && (closing || (finalRound && !promptSent))) result.budgetExhausted = true;
        return result;
      }

      // A refused closing question must not reopen research or loop on invalid arguments.
      if (onlyQuestions || finalRound) closingAttempted = true;
      loop.roundEnd?.(round.content);
      const continuation = round.continuation ? { reasoning_content: round.continuation } : {};
      convo.push(
        round.assistant ?? {
          role: 'assistant',
          ...continuation,
          ...(round.content ? { content: round.content } : {}),
          tool_calls: round.toolCalls.map((c) => ({
            id: c.id,
            type: 'function' as const,
            function: { name: c.name, arguments: c.arguments },
          })),
        },
      );

      // The budget is per call, not per round: one round can ask for ten tools
      // at once, and counting rounds would let it run all ten against a budget
      // of six. Everything past the line still needs a `tool` reply — the
      // protocol requires one per tool_call_id — so the overflow is answered
      // with an error instead of being dropped.
      //
      // Allowance is decided up front, in request order, rather than by a
      // counter incremented as each call runs. The two give identical answers;
      // only the first survives execution that is no longer one-at-a-time.
      //
      // A name this round did not offer never runs (GHSA-q976-7233-2h43). Mode,
      // the agent's allowlist and the pane-only tools are all decided when the
      // list is built, and a provider may return any name it likes, so this is
      // the one place every caller is held to its own list.
      const offeredNames = new Set(offered.map((t) => t.function.name));
      // Share the remaining input across the entire batch, including parallel
      // reads. Account for replayed arguments, locale, schema and the final nudge.
      const estimate = estimatePrompt(withLocaleDirective([...convo, LAST_ROUND_NUDGE], locale), offered);
      used = Math.max((round.used ?? 0) + estimatePrompt([LAST_ROUND_NUDGE]), estimate);
      const chars = resultChars(limits, used, round.toolCalls.length);
      if (!chars) contextFull = true;
      tokensLeft -= round.used ?? estimate;
      let spent = 0;
      let promptPlanned = false;
      let incompletePlanned = false;
      const planned = round.toolCalls.map((call) => {
        const isOffered = offeredNames.has(call.name);
        const prompt = PROMPT_TOOLS.has(call.name);
        // A batch may contain several versions of the same incomplete proposal.
        // Charge one attempt and leave room for a corrected call, even in this batch.
        const args = isOffered && call.name === 'propose_update' ? toolArguments(call.arguments) : undefined;
        const proposal = args === undefined ? undefined : proposalArguments(args);
        const incomplete = typeof proposal === 'string';
        if (incomplete && incompletePlanned) return { call, isOffered, allowed: false, error: proposal };
        const allowed = isOffered && !contextFull && callsLeft > 0 &&
          (prompt ? !promptPlanned : serverLeft > 0) && (FREE_TOOLS.has(call.name) || spent++ < budgetLeft);
        if (allowed) {
          if (incomplete) incompletePlanned = true;
          callsLeft--;
          if (prompt) promptPlanned = true;
          else serverLeft--;
        }
        return { call, isOffered, allowed, args, incomplete };
      });
      const results: (ToolExecutionResult | undefined)[] = [];

      const runOne = async (
        call: { id: string; name: string; arguments: string },
        at: number,
      ): Promise<void> => {
        await loop.toolStart?.(call.name, traceArguments(call));
        const args = planned[at].args ?? toolArguments(call.arguments);
        let result: ToolExecutionResult;
        try {
          result = await execute(call.name, args, call.id, chars);
        } catch (err) {
          this.logger.warn(
            SKILL_TOOLS.has(call.name) ? 'Skill tool failed' : `Tool ${call.name} failed: ${err instanceof Error ? err.message : err}`,
          );
          result = {
            content: JSON.stringify({ error: 'Tool execution failed' }),
            ok: false,
          };
        }
        // Count missing arguments across rounds, independent of MR wording.
        // A complete proposal resets the guard, even if a page check fails.
        if (call.name === 'propose_update') {
          incompleteProposals = planned[at].incomplete && result.ok === false ? incompleteProposals + 1 : 0;
        }
        results[at] = result;
        await loop.toolEnd?.(call.name, result.ok ?? true);
      };

      // Reads together, everything else one at a time (docs/features/29). Ten
      // parallel tool_calls used to be ten sequential awaits, so a round of
      // web_fetches spent minutes of wall clock on work the model asked for at
      // once. PARALLEL_SAFE_TOOLS is an allowlist of calls with no side effects
      // rather than "not a declared write": a plugin tool is an external
      // server's code this process cannot see the effects of.
      //
      // A cancelled turn stops before the next side effect. Tools can create
      // pages and open merge requests, so "stop" has to mean stop *before* one
      // of those runs, not merely stop showing the user the result. A batch in
      // flight cannot be interrupted between its members, which is why only
      // reads are batched: the abort check stays exactly where the side effects
      // are — before each serial call.
      if (signal?.aborted)
        return { content: round.content, trace, cancelled: true };
      const live = planned
        .map((p, at) => ({ ...p, at }))
        .filter((p) => p.allowed);
      await Promise.all(
        live
          .filter((p) => PARALLEL_SAFE_TOOLS.has(p.call.name))
          .map((p) => runOne(p.call, p.at)),
      );
      for (const p of live) {
        if (PARALLEL_SAFE_TOOLS.has(p.call.name)) continue;
        // Keep the trace of completed writes even when the next call is cancelled.
        if (signal?.aborted) break;
        await runOne(p.call, p.at);
      }

      // Compare only consecutive read batches. Different arguments or fresh data
      // indicate progress. Never persist these raw values in the saved trace.
      if (live.length && live.every(p => PARALLEL_SAFE_TOOLS.has(p.call.name))) {
        const reads = JSON.stringify(live.map(({ call, at }) => [call.name, call.arguments, results[at]?.content]));
        repeatedReads = reads === previousReads ? repeatedReads + 1 : 1;
        previousReads = reads;
      } else {
        repeatedReads = 0;
        previousReads = '';
      }

      // Replayed in the order the model asked, whatever order they finished in:
      // this transcript is what the next round reads, and it should not depend
      // on which fetch happened to return first.
      const replay = (id: string, text: string) => {
        const content = clipToolResult(text, chars);
        used += estimateTokens(content);
        convo.push({ role: 'tool', tool_call_id: id, content });
      };
      for (const [at, { call, allowed, isOffered, error }] of planned.entries()) {
        if (signal?.aborted && !results[at]) continue;
        if (!allowed) await loop.onRefused?.(call.name, SKILL_TOOLS.has(call.name) || SESSION_TOOLS.has(call.name) ? '' : call.arguments);
        if (!isOffered) {
          this.logger.warn(`Refused tool ${call.name}: not offered this round`);
          trace.push({
            tool: call.name,
            arguments: traceArguments(call),
            ok: false,
          });
          replay(call.id, JSON.stringify({
            error: `Tool ${call.name} is not available here; use only the tools you were given.`,
          }));
          continue;
        }
        const result = allowed ? results[at] : undefined;
        if (!result) {
          replay(call.id, JSON.stringify({ error: error ?? 'Tool budget for this turn is exhausted; answer with what you have.' }));
          continue;
        }
        if (PROMPT_TOOLS.has(call.name) && result.ok !== false) {
          promptSent = true;
          asked = round.content.trim();
        }
        trace.push({
          tool: call.name,
          arguments: traceArguments(call),
          ok: result.ok ?? true,
          // The target, when the executor could name one (#1598). Omitted
          // rather than set to `undefined`: a persisted row then simply has
          // no key, which is what older threads look like too.
          ...(result.label ? { label: result.label } : {}),
        });
        // A partial file can split its untrusted wrapper or a base64 payload.
        const oversized = SKILL_TOOLS.has(call.name) && result.content.length > chars;
        replay(call.id, oversized ? 'Skill result exceeds the model input limit.' : result.content);
      }
      if (signal?.aborted) return { content: round.content, trace, cancelled: true };
    }
  }

  /**
   * One streamed completion. Tool calls arrive as fragments keyed by `index`
   * (a name in one chunk, arguments split across many), so they are
   * reassembled here rather than by every caller.
   */
  private async createStream(
    ctx: AiCallContext,
    params: { messages: ChatCompletionMessageParam[]; tools?: ChatCompletionFunctionTool[] },
    onDelta: (text: string) => void,
    signal?: AbortSignal,
    onToolArgs?: (call: {
      id: string;
      name: string;
      arguments: string;
    }) => void,
    reasoning?: ReasoningStream,
  ): Promise<{
    continuation?: string;
    used?: number;
    content: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    cancelled: boolean;
  }> {
    const messages = withLocaleDirective(params.messages, ctx.locale);
    this.assertFitsContext(ctx.config, messages, params.tools);
    ctx.contextMeter?.begin(messages, params.tools);
    const client = this.clientFor(ctx.config);
    const startedAt = Date.now();
    let content = '';
    // DeepSeek requires its private continuation on subsequent tool rounds.
    // It lives only in this loop, never in the answer, callbacks or saved trace.
    const deepSeek = ctx.effort && !reasoning;
    const sampling = deepSeek
      ? { reasoning_effort: ctx.effort, thinking: { type: 'enabled' } }
      : { temperature: ctx.config.temperature };
    let continuation = '';
    let reported: AiUsageTokens | null = null;
    const partial = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    try {
      const stream = reasoning
        ? reasoning.read(client, ctx.config.model, messages, params.tools, signal)
        : await client.chat.completions.create(
            {
              model: ctx.config.model,
              ...sampling,
              stream: true,
              // Feature 12: without this the stream carries no usage block at all
              // and every streamed turn would be invisible to token accounting.
              stream_options: { include_usage: true },
              ...params,
              messages,
            },
            signal ? { signal } : undefined,
          );
      for await (const chunk of stream) {
        // The usage-bearing chunk arrives last and has no choices.
        if (chunk.usage) reported = fromUsage(chunk.usage);
        const delta = chunk.choices[0]?.delta;
        if (!delta) continue;
        if (deepSeek && 'reasoning_content' in delta && typeof delta.reasoning_content === 'string') {
          continuation += delta.reasoning_content;
        }
        if (delta.content) {
          content += delta.content;
          ctx.contextMeter?.append(delta.content.length);
          onDelta(delta.content);
        }
        for (const call of delta.tool_calls ?? []) {
          const slot = partial.get(call.index) ?? {
            id: '',
            name: '',
            arguments: '',
          };
          if (call.id) slot.id = call.id;
          if (call.function?.name) slot.name = call.function.name;
          if (call.function?.arguments) {
            slot.arguments += call.function.arguments;
            ctx.contextMeter?.append(call.function.arguments.length);
          }
          partial.set(call.index, slot);
          // Some providers send the id only on the first fragment and some not
          // at all; the index is stable within a round either way.
          if (onToolArgs && call.function?.arguments && slot.name && !SKILL_TOOLS.has(slot.name) && !SESSION_TOOLS.has(slot.name)) {
            onToolArgs({ ...slot, id: slot.id || `call-${call.index}` });
          }
        }
      }
    } catch (err) {
      // A cancelled request rejects like any other; the text produced up to
      // that point is still real, and the caller decides what to keep. Either
      // way the tokens were spent upstream, so the call is still recorded.
      const cancelled = signal?.aborted === true;
      // Provider exceptions can quote the original request or private continuation state.
      const failure = reasoning || deepSeek ? new ServiceUnavailableException(t('error.assistant.upstreamError')) : err;
      const detail = ctx.sensitive ? 'Provider error' : errorText(failure);
      this.bill(
        ctx,
        reported ?? estimateFor(messages, content, params.tools, [...partial.values()]),
        startedAt,
        {
          ok: cancelled,
          error: cancelled ? 'cancelled by client' : detail,
          toolCallCount: partial.size,
        },
      );
      if (cancelled) return { content, toolCalls: [], cancelled: true };
      if (reasoning || deepSeek) throw failure;
      throw this.upstreamError(err, ctx.sensitive);
    }
    // Same id fallback the argument stream used, so a preview and its execution agree.
    const toolCalls = [...partial.entries()]
      .map(([index, c]) => ({ ...c, id: c.id || `call-${index}` }))
      .filter((c) => c.name);
    const tokens = reported ?? estimateFor(messages, content, params.tools, [...partial.values()]);
    this.bill(
      ctx,
      tokens,
      startedAt,
      {
        ok: true,
        toolCallCount: toolCalls.length,
      },
    );
    return { content, toolCalls, cancelled: false, continuation, used: tokens.totalTokens };
  }

  private async create(
    ctx: AiCallContext,
    params: Omit<
      OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
      'model' | 'temperature'
    >,
  ) {
    const messages = withLocaleDirective(params.messages, ctx.locale);
    this.assertFitsContext(ctx.config, messages, params.tools);
    ctx.contextMeter?.begin(messages, params.tools);
    const client = this.clientFor(ctx.config);
    const startedAt = Date.now();
    // These background calls must never retry or log an upstream echo of private input.
    const title = ctx.operation === 'chat-title';
    const short = title || ctx.skillSelection;
    const singleAttempt = short || ctx.operation === 'skill-review' || ctx.operation === 'skill-package-review';
    const options = singleAttempt ? { maxRetries: 0 } : undefined;
    if (title) params.max_tokens = 48;
    if (ctx.skillSelection) params.max_tokens = 16;
    const requested = singleAttempt ? undefined : currentAgentRun()?.effort;
    const effort = requested && effortLevels(ctx.config, ctx.config.model).includes(requested) ? requested : undefined;
    const sampling = effort ? { reasoning_effort: effort } : { temperature: ctx.config.temperature };
    const providerOptions: { thinking?: { type: 'enabled' | 'disabled' } } = {};
    if (deepSeekThinking(ctx.config, ctx.config.model)) {
      // A short response's entire output budget can otherwise go to internal reasoning.
      if (short) providerOptions.thinking = { type: 'disabled' };
      if (effort) providerOptions.thinking = { type: 'enabled' };
    }
    try {
      const completion = await client.chat.completions.create({
        model: ctx.config.model,
        ...sampling,
        ...providerOptions,
        ...params,
        messages,
      }, short ? { ...options, timeout: Math.min(ctx.config.timeoutMs, ctx.skillSelection ? 3000 : 5000) } : options);
      const choice = completion.choices[0];
      // Count unusable title calls in usage without storing any provider or chat text.
      let titleError: string | undefined;
      if (title && (choice?.finish_reason !== 'stop' || !choice.message.content?.trim())) {
        titleError = choice?.finish_reason === 'length' ? 'Chat title output truncated' : 'Chat title unavailable';
      }
      this.bill(
        ctx,
        completion.usage
          ? fromUsage(completion.usage)
          : estimateFor(
              messages,
              completion.choices[0]?.message?.content ?? '',
              params.tools,
              completion.choices[0]?.message?.tool_calls,
            ),
        startedAt,
        {
          ok: !titleError,
          error: titleError,
          toolCallCount: choice?.message?.tool_calls?.length ?? 0,
        },
      );
      return completion;
    } catch (err) {
      const message = title ? 'Chat title unavailable' : ctx.skillSelection ? 'Skill selection unavailable' : 'Skill review unavailable';
      let failure = err;
      if (singleAttempt) failure = new Error(message);
      if (effort) failure = new Error(t('error.assistant.upstreamError'));
      this.bill(ctx, estimateFor(messages, '', params.tools), startedAt, {
        ok: false,
        error: ctx.sensitive ? 'Provider error' : errorText(failure),
      });
      if (ctx.operation === 'skill-package-review' && err instanceof OpenAI.APIError &&
          (err instanceof OpenAI.APIConnectionError || err.status === 408 || err.status === 429 ||
            (err.status !== undefined && err.status >= 500))) {
        throw new TransientSkillReviewError(message);
      }
      throw this.upstreamError(failure, ctx.sensitive);
    }
  }

  /** One upstream call of create() or createStream(), through `recordAiCall`. */
  private bill(
    ctx: AiCallContext,
    tokens: AiUsageTokens,
    startedAt: number,
    outcome: { ok: boolean; error?: string; toolCallCount?: number },
  ): void {
    if (outcome.ok) ctx.contextMeter?.finish(tokens);
    recordAiCall(this.usage, {
      config: ctx.config,
      userId: ctx.userId,
      operation: ctx.operation,
      threadId: ctx.threadId,
      projectId: ctx.projectId,
      tokens,
      durationMs: Date.now() - startedAt,
      ok: outcome.ok,
      error: outcome.error,
      toolCallCount: outcome.toolCallCount ?? 0,
    });
  }

  /**
   * Refuse a prompt larger than the model's context window (#1790) before
   * spending an upstream call that could only come back as the provider's own
   * "maximum context length" error. Unknown window (null) → no check.
   *
   * Includes locale, tool schemas and replayed arguments. The composer measures the
   * latest model call including tools and generated output.
   */
  private assertFitsContext(
    config: ResolvedAiConfig,
    messages: ChatCompletionMessageParam[],
    tools?: unknown,
  ): void {
    const limit = Math.min(config.contextLimit || Infinity, config.providerLimits?.inputLimit || Infinity);
    if (!Number.isFinite(limit)) return;
    const estimate = estimatePrompt(messages, tools);
    if (estimate <= limit) return;
    throw new BadRequestException(
      t('error.assistant.contextWindowExceeded', {
        used: estimate,
        limit,
        model: config.model,
      }),
    );
  }

  private upstreamError(err: unknown, sensitive = false): ServiceUnavailableException {
    return upstreamException(
      this.logger,
      'Assistant',
      sensitive ? 'Provider error' : err,
      err instanceof OpenAI.APIError
        ? { status: err.status, message: sensitive ? 'Provider error' : String(err.message) }
        : null,
    );
  }
}
