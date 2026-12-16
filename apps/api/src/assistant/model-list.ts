import type { AiDiscoveredModel } from '@knowledge/contracts';

/** A finite, non-negative number from an unknown value, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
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
    const context = num(limit?.context);
    if (context !== undefined) model.contextLimit = context;
    const output = num(limit?.output);
    if (output !== undefined) model.outputLimit = output;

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
