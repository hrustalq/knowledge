<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { SelectTrigger as ToolbarTrigger } from 'reka-ui'
import type { ReasoningEffort } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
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
      <ToolbarTrigger v-if="scope === 'reply'" as-child :aria-label="label" :aria-description="selected">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          class="data-[state=open]:bg-accent"
          :title="`${label} · ${selected}`"
          :disabled="disabled"
        >
          <img :src="`/effort/${effort ?? 'default'}.webp`" alt="" class="size-4 dark:invert" />
        </Button>
      </ToolbarTrigger>
      <SelectTrigger v-else size="sm" :aria-label="label" :aria-description="selected" class="w-full">
        <SelectValue>{{ selected }}</SelectValue>
      </SelectTrigger>
      <SelectContent :collision-padding="8" class="min-w-48">
        <SelectGroup>
          <SelectLabel>{{ label }}</SelectLabel>
          <SelectItem value="default">
            <img src="/effort/default.webp" alt="" class="size-4 dark:invert" />
            {{ fallback }}
          </SelectItem>
          <SelectItem v-for="level in levels" :key="level" :value="level">
            <img :src="`/effort/${level}.webp`" alt="" class="size-4 dark:invert" />
            {{ t(`chat.effort.${level}`) }}
          </SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>
    <p v-if="effort && !levels.includes(effort)" class="text-caption text-muted-foreground">{{ t('chat.effort.unsupported') }}</p>
  </div>
</template>
