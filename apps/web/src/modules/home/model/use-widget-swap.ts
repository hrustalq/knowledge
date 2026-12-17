import { onBeforeUnmount, reactive, ref } from 'vue'
import { isHomeWidget, type HomeWidget } from '@knowledge/contracts'

/** One grip supports pointer drag, two taps, or Enter on two widgets. Capture keeps touch drags
 * alive between tiles. Only the grip owns touch-action, so the rest of the grid still scrolls. */
export function useWidgetSwap(swap: (from: HomeWidget, to: HomeWidget) => void) {
  const selected = ref<HomeWidget>()
  const target = ref<HomeWidget>()
  const dragging = ref(false)
  const position = reactive({ x: 0, y: 0 })
  let ignoreClick = false
  let frame = 0
  let pointer: { id: number; x: number; y: number; source: HomeWidget; main: HTMLElement | null } | undefined

  function cancel() {
    cancelAnimationFrame(frame)
    pointer = undefined
    selected.value = undefined
    target.value = undefined
    dragging.value = false
  }

  function pick(widget: HomeWidget) {
    if (!selected.value) {
      selected.value = widget
      return
    }
    const source = selected.value
    cancel()
    if (source !== widget) swap(source, widget)
  }

  function start(event: PointerEvent, source: HomeWidget) {
    if (event.button !== 0 || !event.isPrimary) return
    ignoreClick = false
    const grip = event.currentTarget as HTMLElement
    grip.setPointerCapture(event.pointerId)
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, source, main: grip.closest('main') }
  }

  function hit(x: number, y: number) {
    const widget = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-home-widget]')?.dataset.homeWidget
    target.value = isHomeWidget(widget) && widget !== selected.value ? widget : undefined
  }

  function scroll() {
    if (!pointer?.main) return
    const { main, x, y } = pointer
    const { top, bottom } = main.getBoundingClientRect()
    const delta = Math.min(0, y - top - 48) + Math.max(0, y - bottom + 48)
    if (delta) {
      main.scrollTop += Math.max(-18, Math.min(18, delta / 3))
      hit(x, y)
    }
    frame = requestAnimationFrame(scroll)
  }

  function move(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return
    if (!dragging.value) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 6) return
      ignoreClick = true
      selected.value = pointer.source
      dragging.value = true
      frame = requestAnimationFrame(scroll)
    }
    pointer.x = event.clientX
    pointer.y = event.clientY
    position.x = pointer.x
    position.y = pointer.y
    hit(pointer.x, pointer.y)
  }

  function end(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return
    if (!dragging.value) {
      pointer = undefined
      return
    }
    hit(event.clientX, event.clientY)
    if (target.value) pick(target.value)
    else cancel()
  }

  function lost(event: PointerEvent) {
    if (pointer?.id === event.pointerId) cancel()
  }

  // Capture can deliver a synthetic click after dropping, even on a different widget.
  function click(event: MouseEvent, widget: HomeWidget) {
    if (!ignoreClick || event.detail === 0) pick(widget)
  }

  onBeforeUnmount(cancel)
  return { selected, target, dragging, position, cancel, click, start, move, end, lost }
}
