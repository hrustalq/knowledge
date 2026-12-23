<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Brain } from 'lucide-vue-next'
import type { ReasoningEffort } from '@knowledge/contracts'
import { Select, SelectContent, SelectItem, SelectLabel, SelectGroup, SelectTrigger, SelectValue } from '@knowledge/ui/select'

const props = defineProps<{
  levels: ReasoningEffort[]
  scope: 'reply' | 'background' | 'run'
  inherited?: ReasoningEffort | null
  disabled?: boolean
}>()
const effort = defineModel<ReasoningEffort | null>({ required: true })
const { t } = useI18n()
const label = computed(() => t(`chat.effort.${props.scope}`))
const fallback = computed(() => props.inherited && props.levels.includes(props.inherited)
  ? t('chat.effort.inherit', { level: t(`chat.effort.${props.inherited}`) })
  : t('chat.effort.default'))
const selected = computed(() => effort.value ? t(`chat.effort.${effort.value}`) : fallback.value)
</script>

<template>
  <div v-if="levels?.length || effort" :class="scope === 'reply' ? 'shrink-0' : 'grid gap-1 text-sm'">
    <span v-if="scope !== 'reply'" class="font-medium">{{ label }}</span>
    <Select
      :model-value="effort ?? 'default'"
      :disabled="disabled"
      @update:model-value="value => effort = levels.find(level => level === value) ?? null"
    >
      <SelectTrigger
        size="sm"
        :aria-label="label"
        :aria-description="selected"
        :title="label"
        :class="scope === 'reply' ? ['gap-0 border-0 px-1 shadow-none hover:bg-accent', effort && 'bg-accent text-primary'] : 'w-full'"
      >
        <Brain v-if="scope === 'reply'" class="size-4" aria-hidden="true" />
        <SelectValue v-else>{{ selected }}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectLabel>{{ label }}</SelectLabel>
          <SelectItem value="default">{{ fallback }}</SelectItem>
          <SelectItem v-for="level in levels" :key="level" :value="level">{{ t(`chat.effort.${level}`) }}</SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>
    <p v-if="effort && !levels.includes(effort)" class="text-caption text-muted-foreground">{{ t('chat.effort.unsupported') }}</p>
  </div>
</template>
