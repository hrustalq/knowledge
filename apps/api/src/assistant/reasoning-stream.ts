import type { ReasoningEffort } from '@knowledge/contracts';
import type OpenAI from 'openai';
import type { ChatCompletionChunk, ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ResponseInput, ResponseUsage } from 'openai/resources/responses/responses';

// Feed the existing tool loop and accounting path. No Responses object crosses
// the turn boundary, including the encrypted state required after a tool call.
type Chunk = {
  choices: { delta: ChatCompletionChunk.Choice.Delta }[];
  usage?: OpenAI.Completions.CompletionUsage;
};

function toolChunk(call: ChatCompletionChunk.Choice.Delta.ToolCall): Chunk {
  return { choices: [{ delta: { tool_calls: [call] } }] };
}

function usageChunk(usage: ResponseUsage): Chunk {
  return {
    choices: [],
    usage: {
      prompt_tokens: usage.input_tokens,
      prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens },
      completion_tokens: usage.output_tokens,
      total_tokens: usage.total_tokens,
    },
  };
}

// The provider's typed summary event is the display boundary. Also reject
// markup, instruction labels and copied passages from hidden messages.
function echoesInstructions(text: string, messages: ChatCompletionMessageParam[]): boolean {
  if (/[<>]|(?:system|developer|hidden)\s+(?:prompt|instructions?)|chain.of.thought/i.test(text)) return true;
  const normalized = text.toLowerCase().replace(/\s+/g, ' ');
  for (const message of messages) {
    if (message.role !== 'system' && message.role !== 'developer') continue;
    if (typeof message.content !== 'string') return true;
    const prompt = message.content.toLowerCase().replace(/\s+/g, ' ');
    if (prompt.includes(normalized) || normalized.includes(prompt)) return true;
    for (let i = 0; i + 32 <= normalized.length; i += 8) {
      if (prompt.includes(normalized.slice(i, i + 32))) return true;
    }
  }
  return false;
}

/** One instance per opted-in turn, never cached with the provider connection. */
export class ReasoningStream {
  private readonly rounds: ResponseInput[] = [];
  private remaining = 8_000;

  constructor(
    private readonly summary: (text: string) => void,
    private readonly effort: ReasoningEffort = 'medium',
    private readonly outputLimit?: number,
  ) {}

  private input(messages: ChatCompletionMessageParam[]): ResponseInput {
    const input: ResponseInput = [];
    let round = 0;
    for (const message of messages) {
      if (message.role === 'assistant' && message.tool_calls?.length) {
        input.push(...this.rounds[round++]);
      } else if (message.role === 'tool') {
        input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: String(message.content) });
      } else if (message.role !== 'function' && typeof message.content === 'string') {
        input.push({ role: message.role, content: message.content });
      } else {
        throw new Error('Unsupported chat input');
      }
    }
    return input;
  }

  async *read(
    client: OpenAI,
    model: string,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[] | undefined,
    signal?: AbortSignal,
  ): AsyncGenerator<Chunk> {
    const stream = await client.responses.create({
      model, stream: true, store: false, max_output_tokens: this.outputLimit || 16_384,
      reasoning: { effort: this.effort, summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      input: this.input(messages),
      tools: tools?.map(({ function: fn }) => ({
        type: 'function', name: fn.name, description: fn.description,
        parameters: fn.parameters ?? null, strict: fn.strict ?? false,
      })),
    }, { signal, maxRetries: 0 });
    for await (const event of stream) {
      signal?.throwIfAborted();
      switch (event.type) {
        // Only complete summary parts. This excludes raw reasoning, opaque
        // state and split markup, and avoids duplicating the streamed deltas.
        case 'response.reasoning_summary_text.done': {
          const text = typeof event.text === 'string' ? event.text.trim() : '';
          if (!text || text.length > this.remaining || echoesInstructions(text, messages)) break;
          this.remaining -= text.length + 2;
          this.summary(text);
          break;
        }
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          yield { choices: [{ delta: { content: event.delta } }] };
          break;
        case 'response.output_item.added':
          if (event.item.type === 'function_call') {
            yield toolChunk({ index: event.output_index, id: event.item.call_id, function: { name: event.item.name } });
          }
          break;
        case 'response.function_call_arguments.delta':
          yield toolChunk({ index: event.output_index, function: { arguments: event.delta } });
          break;
        case 'response.completed': {
          const replay: ResponseInput = [];
          for (const item of event.response.output) {
            if (item.type === 'reasoning') {
              replay.push({ type: 'reasoning', id: item.id, encrypted_content: item.encrypted_content, summary: [] });
            } else if (item.type === 'function_call' || item.type === 'message') {
              replay.push(item);
            }
          }
          this.rounds.push(replay);
          if (event.response.usage) yield usageChunk(event.response.usage);
          return;
        }
        case 'response.incomplete':
        case 'response.failed':
          if (event.response.usage) yield usageChunk(event.response.usage);
          throw new Error('Unfinished response');
        case 'error':
          throw new Error('Response failed');
      }
    }
    throw new Error('Response stream ended early');
  }
}
