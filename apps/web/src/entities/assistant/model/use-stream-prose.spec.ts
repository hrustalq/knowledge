import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useStreamProse } from './use-stream-prose'

const motion = ref('no-preference')
vi.mock('@vueuse/core', () => ({ usePreferredReducedMotion: () => motion }))

function stream() {
  const live = ref<{ text: string; stopped: boolean } | null>({ text: '', stopped: false })
  const scope = effectScope()
  const shown = scope.run(() => useStreamProse(() => live.value))!
  let paint: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    paint = callback
    return 0
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    paint = undefined
  })
  function frame(ms: number) {
    const callback = paint
    paint = undefined
    callback?.(ms)
  }
  return { live, shown, scope, frame, pending: () => !!paint }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  motion.value = 'no-preference'
})

describe('streamed prose', () => {
  it('paints small deltas together and eases a burst without falling behind', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const { live, shown, scope, frame, pending } = stream()
    live.value!.text = 'One '
    await nextTick()
    live.value!.text += 'two.'
    await nextTick()
    frame(16)
    expect(shown.value).toBe('One two.')
    live.value!.text += ' More words.'.repeat(100)
    await nextTick()
    frame(32)
    expect(shown.value.length).toBeGreaterThan(8)
    expect(shown.value.length).toBeLessThan(live.value!.text.length)
    expect(live.value!.text.startsWith(shown.value)).toBe(true)
    frame(180)
    expect(shown.value).toBe(live.value!.text)
    expect(pending()).toBe(false)
    scope.stop()
  })

  it('flushes on stop or reduced motion and drops pending frames when the turn ends', async () => {
    const { live, shown, scope, pending } = stream()
    live.value!.text = 'A burst '.repeat(80)
    await nextTick()
    expect(pending()).toBe(true)
    live.value!.stopped = true
    await nextTick()
    expect(pending()).toBe(false)
    expect(shown.value).toBe(live.value!.text)
    motion.value = 'reduce'
    live.value!.stopped = false
    live.value!.text += 'More words '.repeat(80)
    await nextTick()
    expect(shown.value).toBe(live.value!.text)
    expect(pending()).toBe(false)
    motion.value = 'no-preference'
    live.value!.text += 'More words '.repeat(50)
    await nextTick()
    expect(pending()).toBe(true)
    live.value = null
    await nextTick()
    expect(pending()).toBe(false)
    expect(shown.value).toBe('')
    scope.stop()
  })
})
