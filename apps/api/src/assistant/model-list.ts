import type { AiDiscoveredModel } from '@knowledge/contracts';

/** A finite, non-negative number from an unknown value, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// These counts are copied into model rows. Ignore malformed values and keep
// zero meaningful only for an explicit tool opt-out.
function limitCount(value: unknown): number | undefined {
  const count = num(value);
  return count && Number.isInteger(count) && count <= 2_147_483_647 ? count : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The answer to `GET {baseUrl}/models` as descriptors (#1760). `id` is the code;
 * an aggregator (opencode, the models.dev shape) adds a display name, the two
 * limits and a price per 1M tokens under `cost.text`. Everything else is ignored
 * rather than guessed at, so a server that sends no price leaves the fields empty
 * and the admin types them.
 *
 * The context window is read wherever a provider actually reports one (#1790):
 * opencode / models.dev put it at `limit.context`, gen-api sends
 * `max_input_tokens` on the few models it lists it for, OpenRouter-shaped lists
 * use `context_length` (and `top_provider.context_length`), vLLM sends
 * `max_model_len`. First present wins; a list that carries none (DeepSeek's own
 * `/models` is id/object/owned_by only, as is OpenAI's) leaves the window null
 * and the contracts code table answers for known codes.
 */
export function parseModelList(data: unknown): AiDiscoveredModel[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const models: AiDiscoveredModel[] = [];
  for (const entry of data) {
    const row = record(entry);
    const code = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!code || code.length > 200 || seen.has(code)) continue;
    seen.add(code);

    const model: AiDiscoveredModel = { code };
    if (typeof row?.name === 'string' && row.name && row.name !== code) model.name = row.name.slice(0, 200);

    const limit = record(row?.limit);
    const context =
      limitCount(limit?.context) ??
      limitCount(row?.context_length) ??
      limitCount(record(row?.top_provider)?.context_length) ??
      limitCount(row?.max_model_len) ??
      limitCount(row?.max_input_tokens);
    if (context !== undefined) model.contextLimit = context;
    const input = limitCount(limit?.input) ?? limitCount(row?.max_input_tokens);
    if (input && input !== context) model.inputLimit = input;
    const output = limitCount(limit?.output) ?? limitCount(row?.max_output_tokens) ?? limitCount(record(row?.top_provider)?.max_completion_tokens);
    if (output !== undefined) model.outputLimit = output;
    const tools = record(record(row?.capabilities)?.tools);
    const calls = num(limit?.tool_calls) ?? num(row?.max_tool_calls) ?? num(tools?.max_calls);
    if (tools?.supported === false) model.maxToolCalls = 0;
    else if (calls !== undefined) model.maxToolCalls = Math.floor(calls);
    const result = limitCount(limit?.tool_result) ?? limitCount(row?.max_tool_result_tokens);
    if (result) model.toolResultLimit = result;

    const cost = record(record(row?.cost)?.text);
    const prompt = num(record(cost?.input)?.price);
    if (prompt !== undefined) model.pricePromptPerMTok = prompt;
    const completion = num(record(cost?.output)?.price);
    if (completion !== undefined) model.priceCompletionPerMTok = completion;
    const cached = num(record(record(cost?.input)?.cache)?.read);
    if (cached !== undefined) model.priceCachedPerMTok = cached;

    models.push(model);
  }
  return models.sort((a, b) => a.code.localeCompare(b.code));
}
