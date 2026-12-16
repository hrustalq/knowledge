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
