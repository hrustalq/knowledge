import { onScopeDispose, ref, watch } from 'vue'
import { usePreferredReducedMotion } from '@vueuse/core'
import type { LiveTurn } from './assistant.store'

// Coalesce tokens into one Markdown render per paint. Small deltas fit in
// one frame. A burst eases out, with a deadline so it never builds a queue.
const CATCH_UP_MS = 180

export function useStreamProse(turn: () => Pick<LiveTurn, 'text' | 'stopped'> | null) {
  const motion = usePreferredReducedMotion()
  const shown = ref(turn()?.text ?? '')
  let frame: number | undefined
  let lastPaint = 0
  let deadline = 0

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }

  function paint(now: number) {
    frame = undefined
    const text = turn()?.text ?? ''
    const remaining = text.length - shown.value.length
    // Quadratic ease-out over the time left, independent of refresh rate.
    const progress = Math.min(1, Math.max(0, now - lastPaint) / (deadline - lastPaint))
    const step = Math.max(12, Math.ceil(remaining * (1 - (1 - progress) ** 2)))
    if (step >= remaining) {
      shown.value = text
      return
    }
    let end = shown.value.length + step
    // Prefer a whole word, and never split a UTF-16 surrogate pair.
    const space = text.slice(end, end + 16).search(/\s/)
    if (space >= 0) end += space
    else if (text.codePointAt(end - 1)! > 0xffff) end++
    shown.value = text.slice(0, end)
    lastPaint = now
    frame = requestAnimationFrame(paint)
  }

  watch([() => turn()?.text, () => turn()?.stopped, motion], ([text, stopped, preference]) => {
    if (!text || stopped || preference === 'reduce' || !text.startsWith(shown.value)) {
      cancel()
      shown.value = text ?? ''
      return
    }
    const now = performance.now()
    deadline = now + CATCH_UP_MS
    if (frame !== undefined) return
    lastPaint = now
    frame = requestAnimationFrame(paint)
  })
  onScopeDispose(cancel)
  return shown
}
