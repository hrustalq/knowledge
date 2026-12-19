<script setup lang="ts">
import { computed } from 'vue'
import { Bot } from 'lucide-vue-next'
import { BUILT_IN_AGENT_KEYS } from '@knowledge/contracts'

const props = defineProps<{ agentKey?: string | null }>()
// Only shipped keys are asset paths. Custom, deleted and legacy identities use the bot.
const methodology = ['investigator', 'modeller', 'system-designer', 'contract-writer', 'unit-writer']
const icon = computed(() => {
  if (props.agentKey === 'auto') return 'router'
  const builtIn = BUILT_IN_AGENT_KEYS.find(key => key === props.agentKey)
  // ownedAgentKey appends the first eight characters of the blueprint id.
  const role = props.agentKey?.replace(/-[0-9a-f]{8}$/, '')
  return builtIn ?? methodology.find(key => key === role)
})
</script>

<template>
  <img v-if="icon" :src="`/agents/${icon}.webp`" class="shrink-0 object-contain" alt="" />
  <Bot v-else class="shrink-0 text-primary" aria-hidden="true" />
</template>
