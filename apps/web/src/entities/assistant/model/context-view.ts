/**
 * What the composer's context donut draws (#1790), kept pure so the thresholds
 * and the clamped percent are testable without a browser.
 */
import type { AssistantThreadContext } from '@knowledge/contracts'

/** Which colour the ring takes; `full` is where the next turn is refused. */
export type ContextTone = 'normal' | 'near' | 'full'

export interface ContextView {
  /** 0–100, rounded and clamped: a thread already past its window reads 100. */
  percent: number
  /** Tokens left before the window is full; never negative. */
  remaining: number
  tone: ContextTone
}

/** Null while the model's window is unknown — there is nothing to draw a fraction of. */
export function contextView(context: AssistantThreadContext): ContextView | null {
  const limit = context.limitTokens
  if (limit == null || limit <= 0) return null
  const ratio = context.usedTokens / limit
  const percent = Math.min(100, Math.round(ratio * 100))
  let tone: ContextTone = 'normal'
  if (ratio >= 0.8) tone = 'near'
  if (ratio >= 1) tone = 'full'
  return { percent, remaining: Math.max(0, limit - context.usedTokens), tone }
}
