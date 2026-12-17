import { ref } from 'vue'
import { useTimeoutFn } from '@vueuse/core'

/** A pointer preview leaves focus in the editor. Pressing or using the panel keeps it open. */
export function usePreviewPopover() {
  const open = ref(false)
  const preview = ref(false)
  const show = useTimeoutFn(() => {
    preview.value = true
    open.value = true
  }, 240, { immediate: false })
  const hide = useTimeoutFn(() => { open.value = false }, 190, { immediate: false })

  function enter(event: PointerEvent) {
    hide.stop()
    if (event.pointerType === 'mouse' && !open.value) show.start()
  }

  function leave() {
    show.stop()
    if (preview.value) hide.start()
  }

  function toggle(next: boolean) {
    show.stop()
    hide.stop()
    if (next) preview.value = false
    open.value = next
  }

  function keepFocus(event: Event) {
    if (preview.value) event.preventDefault()
  }

  return { open, enter, leave, toggle, keepFocus }
}
