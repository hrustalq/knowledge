<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { SKILL_LEARNING_MODES, type SkillLearningMode } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useFeaturesStore } from '@/stores/features'

const props = defineProps<{ canManage: boolean }>()
const { t } = useI18n()
const features = useFeaturesStore()
const workspaceId = getWorkspaceId()
const query = useQuery({
  ...apiQueryOptions('/v1/ai/agents', { query: { workspaceId } }),
  enabled: computed(() => props.canManage),
  staleTime: 0,
})
const agents = computed(() => props.canManage ? query.data.value?.agents.filter(a => !a.blueprintId) ?? [] : [])
const key = ref('')
const agent = computed(() => agents.value.find(a => a.key === key.value) ?? agents.value[0])
const mode = ref<SkillLearningMode>('off')
watch(agent, a => { mode.value = a?.memoryPolicy.skillLearning ?? 'off' }, { immediate: true })
const update = useApiMutation('patch', '/v1/ai/agents/{key}', {
  invalidates: () => [['/v1/ai/agents'], ['/v1/ai/skill-proposals']],
})
async function save() {
  if (!agent.value) return
  try {
    await update.mutateAsync({
      path: { key: agent.value.key },
      body: { workspaceId, memoryPolicy: { skillLearning: mode.value } },
    })
    toast.success(t('ai.agents.saved'))
  } catch (e) {
    toast.error((e as Error).message)
  }
}
</script>

<template>
  <div class="max-w-prose space-y-4 text-sm">
    <p>{{ t('ai.learning.policy') }}</p>
    <p v-if="!features.isOn('memory')" class="font-medium">{{ t('ai.learning.memoryOff') }}</p>
    <p v-if="!canManage">{{ t('ai.learning.adminOnly') }}</p>
    <p v-else-if="query.isPending.value" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="query.isError.value" role="alert">
      {{ t('common.unknownError') }}
      <Button variant="outline" size="sm" @click="query.refetch()">{{ t('common.retry') }}</Button>
    </p>
    <template v-else-if="agent">
      <Select :model-value="agent.key" :disabled="update.isPending.value" @update:model-value="key = String($event)">
        <SelectTrigger :aria-label="t('ai.learning.agent')" class="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="a in agents" :key="a.key" :value="a.key">{{ a.name }} · {{ a.key }}</SelectItem>
        </SelectContent>
      </Select>
      <p v-if="!agent.enabled" class="font-medium">{{ t('ai.learning.disabled') }}</p>
      <p v-if="agent.memoryPolicy.personal === 'off'">{{ t('ai.learning.noPersonal') }}</p>
      <p v-if="agent.memoryPolicy.project === 'off'">{{ t('ai.learning.noProject') }}</p>
    </template>
    <fieldset class="divide-y" :disabled="!agent || query.isError.value || update.isPending.value">
      <legend class="font-medium">{{ t('ai.learning.settings') }}</legend>
      <label v-for="value in SKILL_LEARNING_MODES" :key="value" class="flex items-start gap-3 py-3">
        <input v-if="agent" v-model="mode" type="radio" name="learning" :value="value" class="accent-primary mt-1 size-4 shrink-0" />
        <span>
          <strong class="font-medium">{{ t(`ai.learning.mode.${value}`) }}</strong>
          <span class="text-muted-foreground block">{{ t(`ai.learning.explain.${value}`) }}</span>
        </span>
      </label>
    </fieldset>
    <Button v-if="agent" size="sm" :disabled="query.isError.value || mode === agent.memoryPolicy.skillLearning || update.isPending.value" @click="save">
      {{ t('common.save') }}
    </Button>
  </div>
</template>
