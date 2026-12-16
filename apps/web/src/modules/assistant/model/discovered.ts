/**
 * What a provider said about one model it serves (#1760). The discover endpoint
 * answers descriptors; a server that lists no price leaves them out, so the
 * fields the provider did not send stay as the admin typed them.
 */
import type { AiDiscoveredModel, ConfiguredPrice } from '@knowledge/contracts'

/** Both sides a price hint can show. */
export function hasDiscoveredPrice(row: AiDiscoveredModel): boolean {
  return row.pricePromptPerMTok != null && row.priceCompletionPerMTok != null
}

/**
 * The price fields a model prefills, in USD as the upstream lists it, or null
 * when the provider published no price at all. A side it did not send stays
 * empty rather than being guessed at.
 */
export function discoveredPrice(row: AiDiscoveredModel): Required<ConfiguredPrice> | null {
  if (row.pricePromptPerMTok == null && row.priceCompletionPerMTok == null) return null
  return {
    pricePromptPerMTok: row.pricePromptPerMTok ?? null,
    priceCompletionPerMTok: row.priceCompletionPerMTok ?? null,
    priceCachedPerMTok: row.priceCachedPerMTok ?? null,
    priceCurrency: 'USD',
  }
}

/** One model of an add request (#1789): its code, the price discovery listed for it, and its window (#1790). */
export interface AddAiModelRow {
  code: string
  pricePromptPerMTok?: number
  priceCompletionPerMTok?: number
  priceCachedPerMTok?: number
  contextLimit?: number
}

/**
 * The ticked rows of a discovery answer, as `POST /v1/ai/models` takes them. A
 * price the provider did not publish is left out, not sent as null, so the
 * server stores nothing for that side.
 */
export function addRows(models: AiDiscoveredModel[], ticked: Iterable<string>): AddAiModelRow[] {
  const chosen = new Set(ticked)
  return models
    .filter((model) => chosen.has(model.code))
    .map((model) => {
      const row: AddAiModelRow = { code: model.code }
      if (model.pricePromptPerMTok != null) row.pricePromptPerMTok = model.pricePromptPerMTok
      if (model.priceCompletionPerMTok != null) row.priceCompletionPerMTok = model.priceCompletionPerMTok
      if (model.priceCachedPerMTok != null) row.priceCachedPerMTok = model.priceCachedPerMTok
      if (model.contextLimit != null) row.contextLimit = model.contextLimit
      return row
    })
}
