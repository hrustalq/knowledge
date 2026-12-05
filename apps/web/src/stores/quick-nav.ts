import { defineStore } from 'pinia'

/**
 * Open state for the ⌘P quick navigator (#1602), kept in a store so the
 * topbar's keydown listener and trigger stay decoupled from the palette
 * mounted by the shell — the same shape as `useSearchUiStore`.
 */
export const useQuickNavStore = defineStore('quickNav', {
  state: () => ({
    open: false,
    /** The topbar button opened it (Safari does not focus a button on click, so focus return needs to know). */
    openedFromTrigger: false,
  }),
  actions: {
    openQuickNav(fromTrigger = false) {
      this.openedFromTrigger = fromTrigger
      this.open = true
    },
    close() {
      this.open = false
    },
  },
})
