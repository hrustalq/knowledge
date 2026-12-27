import { computed, inject, type Ref } from 'vue'
import type { SetupDisplayPreferences } from '@knowledge/contracts'

export type SetupDisplay = SetupDisplayPreferences

// Change the space *between* controls. Keep the same touch targets and focus rings.
const layouts = {
  default: { stack: 'space-y-5', row: 'space-y-2 pt-3', grid: 'gap-3', review: 'py-3', options: '' },
  compact: { stack: 'space-y-3', row: 'space-y-1 pt-2', grid: 'gap-2', review: 'py-2', options: '' },
  spacious: { stack: 'space-y-7', row: 'space-y-4 pt-5', grid: 'gap-5', review: 'py-5', options: '[&>.grid]:gap-3' },
}

export function useSetupDisplay(personal = true) {
  const provided = inject<Readonly<Ref<SetupDisplay | undefined>> | undefined>('setupDisplay', undefined)
  const display = computed(() => personal ? provided?.value : undefined)
  const spacing = computed(() => layouts[display.value?.density ?? 'default'])
  const guidance = computed(() => display.value?.guidance)
  return { spacing, guidance }
}
