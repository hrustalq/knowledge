<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { SetupDisplay } from '../model/use-setup-display'

defineProps<{ mode?: SetupDisplay['guidance']; steps: string[]; hint?: string; current?: number }>()
const { t } = useI18n({ useScope: 'parent' })
</script>

<template>
  <details v-if="mode === 'minimal'" class="text-sm">
    <summary class="min-h-11 cursor-pointer rounded-sm py-3 font-medium focus-visible:outline-2 focus-visible:outline-ring">
      {{ t('setupDisplay.help') }}
    </summary>
    <p v-for="line in steps" :key="line" class="mb-2 text-muted-foreground">{{ line }}</p>
  </details>
  <ol v-else-if="mode === 'steps'" class="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
    <li
      v-for="(line, i) in steps" :key="line" :aria-current="current === i ? 'step' : undefined"
      class="aria-[current=step]:font-medium aria-[current=step]:text-foreground"
    >{{ line }}</li>
  </ol>
  <p v-else-if="hint" class="text-sm text-muted-foreground">{{ hint }}</p>
</template>
