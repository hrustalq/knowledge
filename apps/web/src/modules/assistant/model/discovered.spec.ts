import { describe, expect, it } from 'vitest'
import { addRows, discoveredPrice, hasDiscoveredPrice } from './discovered'

/**
 * #1789: the fetched list's price has to ride on the add request, or a model
 * added from it arrives unpriced and pricing detection looks broken.
 */
describe('addRows', () => {
  it('sends the ticked rows with the price discovery listed, and only the ticked ones', () => {
    expect(
      addRows(
        [
          { code: 'priced', pricePromptPerMTok: 0.15, priceCompletionPerMTok: 0.6, priceCachedPerMTok: 0.003, contextLimit: 1_000_000 },
          { code: 'unticked', pricePromptPerMTok: 1, priceCompletionPerMTok: 2 },
          { code: 'unpriced' },
        ],
        new Set(['priced', 'unpriced']),
      ),
    ).toEqual([
      { code: 'priced', pricePromptPerMTok: 0.15, priceCompletionPerMTok: 0.6, priceCachedPerMTok: 0.003, contextLimit: 1_000_000 },
      { code: 'unpriced' },
    ])
  })

  it('leaves a side the provider did not publish out, and keeps a published zero', () => {
    expect(addRows([{ code: 'free', pricePromptPerMTok: 0, priceCompletionPerMTok: 0 }], ['free'])).toEqual([
      { code: 'free', pricePromptPerMTok: 0, priceCompletionPerMTok: 0 },
    ])
  })
})

describe('discoveredPrice', () => {
  it('fills the form in USD only when a price was published', () => {
    expect(discoveredPrice({ code: 'a' })).toBeNull()
    expect(hasDiscoveredPrice({ code: 'a', pricePromptPerMTok: 0.15, priceCompletionPerMTok: 0.6 })).toBe(true)
    expect(discoveredPrice({ code: 'a', pricePromptPerMTok: 0.15, priceCompletionPerMTok: 0.6 })).toEqual({
      pricePromptPerMTok: 0.15,
      priceCompletionPerMTok: 0.6,
      priceCachedPerMTok: null,
      priceCurrency: 'USD',
    })
  })
})
