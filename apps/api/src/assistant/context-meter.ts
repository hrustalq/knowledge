import { randomUUID } from 'node:crypto';
import type { AssistantContextBreakdown, AssistantThreadContext } from '@knowledge/contracts';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ResolvedAiConfig } from '../ai/ai-config.service.js';
import type { AiUsageTokens } from '../ai/ai-usage.service.js';
import { READ_TOOL_NAMES, WEB_TOOLS } from './assistant-tool-types.js';

type Prompt = Omit<AssistantContextBreakdown, 'output'>;
type Grounding = Pick<Prompt, 'documents' | 'attachments' | 'memory' | 'skills'>;

function toolResource(name: string): keyof Prompt {
  if (WEB_TOOLS.has(name)) return 'web';
  if (READ_TOOL_NAMES.has(name) && name !== 'search_chat') return 'documents';
  return 'tools';
}

// Use the actual provider payload after truncation, locale, tool scoping and
// replay. Attribute only the *last* user message's grounding to its sources.
function measure(messages: ChatCompletionMessageParam[], tools: unknown, parts: Grounding): Prompt {
  const sizes: Prompt = { ...parts, system: 0, chat: 0, web: 0, tools: tools ? JSON.stringify(tools).length : 0 };
  const names = new Map<string, string>();
  for (const message of messages) {
    const content = message.content ?? '';
    const chars = typeof content === 'string' ? content.length : JSON.stringify(content).length;
    if (message.role === 'system' || message.role === 'developer') {
      sizes.system += chars;
    } else if (message.role === 'tool') {
      sizes[toolResource(names.get(message.tool_call_id) ?? '')] += chars;
    } else {
      sizes.chat += chars;
    }
    if (message.role !== 'assistant' || !message.tool_calls) continue;
    if ('reasoning_content' in message && typeof message.reasoning_content === 'string') {
      sizes.tools += message.reasoning_content.length;
    }
    sizes.tools += JSON.stringify(message.tool_calls).length;
    for (const call of message.tool_calls) {
      if (call.type === 'function') names.set(call.id, call.function.name);
    }
  }
  sizes.system = Math.max(0, sizes.system - parts.skills);
  sizes.chat = Math.max(0, sizes.chat - parts.documents - parts.attachments - parts.memory);
  return sizes;
}

function tokensFor(sizes: Prompt): number {
  return Math.ceil(Object.values(sizes).reduce((sum, size) => sum + size, 0) / 4);
}

/** Same message, schema and replayed tool-call accounting as the context ring. */
export function estimatePrompt(messages: ChatCompletionMessageParam[], tools?: unknown): number {
  return tokensFor(measure(messages, tools, { documents: 0, attachments: 0, memory: 0, skills: 0 }));
}

// Round cumulative boundaries so every token belongs to exactly one category,
// even when the provider's tokenizer differs from the local chars/4 estimate.
function allocate(sizes: Prompt, total: number): Prompt {
  const result = { ...sizes };
  const chars = Object.values(sizes).reduce((sum, size) => sum + size, 0);
  if (!chars) return { ...result, system: total };
  let consumed = 0;
  let assigned = 0;
  for (const key of Object.keys(sizes) as (keyof Prompt)[]) {
    consumed += sizes[key];
    const end = Math.round((consumed / chars) * total);
    result[key] = end - assigned;
    assigned = end;
  }
  return result;
}

/** One per turn. Repeated prompts across tool rounds count once, unlike spend. */
export class ContextMeter {
  current?: AssistantThreadContext;
  onUpdate?: (context: AssistantThreadContext) => void;
  private readonly meterId = randomUUID();
  private callSequence = 0;
  private sizes?: Prompt;
  private promptEstimate = 0;
  private generated = 0;
  private lastUpdate = 0;

  constructor(
    private config: Pick<ResolvedAiConfig, 'model' | 'contextLimit'>,
    private readonly parts: Grounding,
  ) {}

  setWindow(contextLimit: number): void {
    this.config = { ...this.config, contextLimit };
  }

  begin(messages: ChatCompletionMessageParam[], tools: unknown): void {
    this.callSequence++;
    this.sizes = measure(messages, tools, this.parts);
    this.generated = 0;
    this.promptEstimate = tokensFor(this.sizes);
    this.set(this.promptEstimate, 0, true);
    this.lastUpdate = Date.now();
    if (this.current) this.onUpdate?.(this.current);
  }

  append(chars: number): void {
    this.generated += chars;
    const now = Date.now();
    if (!this.onUpdate || now - this.lastUpdate < 150 || !this.current) return;
    this.lastUpdate = now;
    this.set(this.promptEstimate, Math.ceil(this.generated / 4), true);
    if (this.current) this.onUpdate(this.current);
  }

  finish(tokens: AiUsageTokens): void {
    if (!this.current) return;
    if (tokens.estimated) {
      this.set(this.promptEstimate, Math.max(tokens.completionTokens, Math.ceil(this.generated / 4)), true);
    } else {
      this.set(tokens.promptTokens, tokens.completionTokens, false);
    }
  }

  private set(prompt: number, output: number, estimated: boolean): void {
    if (!this.sizes) return;
    this.current = {
      meterId: this.meterId,
      callSequence: this.callSequence,
      model: this.config.model,
      limitTokens: this.config.contextLimit,
      estimated,
      usedTokens: prompt + output,
      breakdown: { ...allocate(this.sizes, prompt), output },
    };
  }
}
