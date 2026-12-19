<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AgentIcon, useAgentNames } from '@/entities/person'

const props = defineProps<{ agentKey?: string }>()
const { t } = useI18n()
const { agentNames } = useAgentNames()
const name = computed(() => props.agentKey && agentNames.value.get(props.agentKey))
const label = computed(() => name.value ? t('chat.agent.reply', { name: name.value }) : t('chat.agent.assistant'))
</script>

<template>
  <span class="mt-2 flex size-6 shrink-0 items-center justify-center" role="img" :aria-label="label" :title="label">
    <AgentIcon :agent-key="agentKey" class="size-6" />
  </span>
</template>
