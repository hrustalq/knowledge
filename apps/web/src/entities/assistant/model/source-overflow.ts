import type { AssistantSource } from '@knowledge/contracts'

/**
 * How many sources an answer's footer draws as chips before collapsing the
 * rest behind a `+N` control (issue #1460).
 *
 * Three fit the footer's width on the narrowest chat pane without wrapping; a
 * research-heavy answer can cite a dozen pages, and drawn inline they turned
 * the receipts into a multi-row wall that pushed the conversation out of view.
 */
export const INLINE_SOURCE_LIMIT = 3

export interface SourceOverflow {
  /** The first sources, in the answer's own order — what stays inline. */
  inline: AssistantSource[]
  /** Everything after them, same order — what the `+N` control opens. */
  overflow: AssistantSource[]
  /** The number the `+N` control stands for; always `overflow.length`. */
  hiddenCount: number
}

/**
 * Split an answer's sources into the chips the footer draws and the ones the
 * overflow panel holds.
 *
 * The message's own order is preserved and nothing is re-sorted or
 * de-duplicated here: the footer, the collar of `[S1]` markers in the answer
 * and the sources rail all number one series, so the first three *are* the
 * first three the answer cited. Callers key the rows by `assistantSourceKey`,
 * never by index — two web citations can share a host but not a key, and a
 * chat window has no document id at all.
 */
export function sourceOverflow(
  sources: readonly AssistantSource[],
  limit: number = INLINE_SOURCE_LIMIT,
): SourceOverflow {
  // A negative limit would slice from the end and hide the ones it meant to
  // keep; zero is the only sensible floor.
  const at = Math.max(0, Math.trunc(limit))
  return { inline: sources.slice(0, at), overflow: sources.slice(at), hiddenCount: Math.max(0, sources.length - at) }
}
