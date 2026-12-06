import type { AssistantToolCall } from '@knowledge/contracts'

/**
 * How many tool calls an answer's footer draws as chips before collapsing the
 * rest behind a `+N` control (issue #1534).
 *
 * Two fit the footer's width on the narrowest chat pane without wrapping. A
 * long agent turn makes ten or more calls, and drawn one chip each they turned
 * the receipt line into a multi-row wall that pushed the answer and the next
 * turn out of view — the same failure the sources footer had in #1460.
 */
export const INLINE_TOOL_LIMIT = 2

export interface ToolOverflow {
  /** The first calls, in execution order — what stays inline. */
  inline: AssistantToolCall[]
  /** Everything after them, same order — what the `+N` control opens. */
  overflow: AssistantToolCall[]
  /** The number the `+N` control stands for; always `overflow.length`. */
  hiddenCount: number
  /**
   * True when at least one call behind the control failed.
   *
   * A failure is never hidden silently: the footer draws this state on the
   * control itself (the destructive tone and a cross), so a reader sees that a
   * call failed without opening the panel, and the panel names which one.
   */
  hiddenFailed: boolean
}

/**
 * Split an answer's tool calls into the chips the footer draws and the ones the
 * overflow panel holds.
 *
 * Execution order is preserved and nothing is re-sorted: the footer is a
 * receipt of what happened first, and the panel continues it. A failed call in
 * the inline slice keeps its destructive chip; a failed call in `overflow` is
 * what `hiddenFailed` carries. The calls ride along untouched — this rule reads
 * neither a call's `label` nor its `arguments`, because naming the target
 * (#1598) and clipping a row are the surfaces' jobs, not the split's.
 */
export function toolOverflow(
  calls: readonly AssistantToolCall[],
  limit: number = INLINE_TOOL_LIMIT,
): ToolOverflow {
  // A negative limit would slice from the end and hide the calls it meant to
  // keep; zero is the only sensible floor.
  const at = Math.max(0, Math.trunc(limit))
  const inline = calls.slice(0, at)
  const overflow = calls.slice(at)
  return {
    inline,
    overflow,
    hiddenCount: Math.max(0, calls.length - at),
    hiddenFailed: overflow.some((call) => !call.ok),
  }
}
