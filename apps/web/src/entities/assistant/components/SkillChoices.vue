<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import type { SkillChoice } from '../model/skill-choices'

const { t } = useI18n()
const selected = defineModel<string[]>({ required: true })
defineProps<{ skills: SkillChoice[]; pending: boolean; failed: boolean; limit: number; compact?: boolean }>()
defineEmits<{ retry: [] }>()

function toggle(id: string, on: boolean) {
  selected.value = on ? [...new Set([...selected.value, id])] : selected.value.filter(s => s !== id)
}
</script>

<template>
  <div class="p-1 text-ui" :class="!compact && 'max-h-[42vh] overflow-y-auto'">
    <p v-if="failed" role="alert">
      {{ t('chat.slash.skillsFailed') }}
      <Button type="button" size="sm" variant="outline" @click="$emit('retry')">{{ t('common.retry') }}</Button>
    </p>
    <p v-else-if="pending" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="!skills.length" role="status">{{ t('skillLibrary.empty') }}</p>
    <p v-if="selected.length >= limit" role="status">{{ t('skillChoice.limit', { limit }) }}</p>
    <label v-for="skill in skills" :key="skill.id"
      class="hover:bg-accent flex cursor-pointer items-start gap-2 rounded-sm p-2 sm:p-1.5">
      <Checkbox class="mt-0.5" :model-value="selected.includes(skill.id)"
        :disabled="pending || (selected.length >= limit && !selected.includes(skill.id))"
        @update:model-value="toggle(skill.id, $event === true)" />
      <span class="min-w-0 wrap-anywhere">
        <span class="block text-sm">{{ skill.name }}</span>
        <span class="text-muted-foreground block text-xs">{{ t(`skillLibrary.scope.${skill.scope}`) }}<template v-if="skill.description"> · {{ skill.description }}</template></span>
      </span>
    </label>
  </div>
</template>
