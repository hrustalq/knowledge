<script setup lang="ts">
/**
 * The wizard's live preview (#1225, #1782): the endpoint and the command the
 * answers build, re-rendered on every answer. The command is the output now —
 * the CLI writes each chosen harness's files — so the pane shows exactly what
 * will be pasted, with the key in the environment line and never in the
 * arguments.
 */
import { computed, onBeforeUnmount, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CopyBlock } from '@/entities/access'

const props = defineProps<{
  url: string
  /** The `knowledge init` command, null until a harness is picked. */
  command: string | null
  /** The `export …` / `$env:…` line, or null when the CLI signs in through the browser. */
  env: string | null
  secret: boolean
}>()
const { t } = useI18n()

const snippet = computed(() => (props.command ? [props.env, props.command].filter(Boolean).join('\n') : ''))
const flashing = reactive(new Set<string>())
let timer: ReturnType<typeof setTimeout> | undefined
watch(snippet, (now, before) => {
  if (!now || now === before) return
  clearTimeout(timer)
  flashing.add('command')
  timer = setTimeout(() => flashing.delete('command'), 1200)
})
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="grid min-w-0 gap-3">
    <CopyBlock :code="url" :label="t('connect.wizard.pane.endpoint')" />

    <p v-if="!command" class="rounded-lg border border-dashed px-4 py-8 text-center text-xs text-muted-foreground">
      {{ t('connect.wizard.pane.empty') }}
    </p>
    <div v-else class="min-w-0 rounded-lg" :class="{ 'kn-flash': flashing.has('command') }">
      <CopyBlock :code="snippet" :label="t('connect.wizard.pane.command')" :secret="secret" wrap />
    </div>
  </div>
</template>

<style scoped>
.kn-flash {
  animation: kn-flash 1.2s cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes kn-flash {
  from {
    box-shadow: 0 0 0 3px color-mix(in oklab, var(--primary) 28%, transparent);
    background: color-mix(in oklab, var(--primary) 8%, transparent);
  }
  to {
    box-shadow: 0 0 0 3px transparent;
    background: transparent;
  }
}
/* No fade, but the change is still marked for as long as the tint would have lasted. */
@media (prefers-reduced-motion: reduce) {
  .kn-flash {
    animation: none;
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--primary) 35%, transparent);
  }
}
</style>
