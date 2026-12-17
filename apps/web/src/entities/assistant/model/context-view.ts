/**
 * What the composer's context donut draws (#1790), kept pure so the thresholds
 * and the clamped percent are testable without a browser.
 */
import type { AssistantContextBreakdown, AssistantThreadContext } from '@knowledge/contracts'

/** Which colour the ring takes for the latest call. */
export type ContextTone = 'normal' | 'near' | 'full'

export interface ContextView {
  /** 0–100, rounded and clamped: a thread already past its window reads 100. */
  percent: number
  /** Tokens left before the window is full; never negative. */
  remaining: number
  tone: ContextTone
}

/** Unknown capacity still allows a token count and a breakdown. */
export function contextView(context: AssistantThreadContext): ContextView | null {
  const limit = context.limitTokens
  if (limit == null || limit <= 0) return null
  const ratio = context.usedTokens / limit
  const percent = ratio >= 1 ? 100 : Math.min(99.9, Math.round(ratio * 1000) / 10)
  let tone: ContextTone = 'normal'
  if (ratio >= 0.8) tone = 'near'
  if (ratio >= 1) tone = 'full'
  return { percent, remaining: Math.max(0, limit - context.usedTokens), tone }
}

/** Match the longest bar to the largest contributor, independent of the window size. */
export function contextResources(breakdown?: AssistantContextBreakdown) {
  if (!breakdown) return []
  const rows = (Object.keys(breakdown) as (keyof AssistantContextBreakdown)[])
    .map((key) => ({ key, tokens: breakdown[key] }))
    .filter(({ tokens }) => tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key))
  return rows.map((row) => ({ ...row, width: (100 * row.tokens) / rows[0]!.tokens }))
}
