<script setup lang="ts">
// Applies project and workspace skills to the next turn. Skills also join a turn on their
// own when a trigger word matches, so this is the override for "use this one
// even though I did not say the magic word" — hence the hint in the footer.
import { useI18n } from 'vue-i18n'
import { Sparkles } from 'lucide-vue-next'
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts'
import type { SkillChoice } from '../model/skill-choices'
import { Button } from '@knowledge/ui/button'
import SkillChoices from './SkillChoices.vue'
import { ResponsivePopover } from '@knowledge/ui/popover'

const { t } = useI18n()

const taskRole = defineModel<SkillTaskRole | ''>('taskRole', { required: true })
const selected = defineModel<string[]>({ default: () => [] })

defineProps<{ skills: SkillChoice[]; pending: boolean; failed: boolean }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <!-- A popover, not a dropdown menu: this is a multi-select that stays open
       while you tick rows, and a menu's items are meant to be chosen and
       dismissed. On a phone the same list arrives as a bottom sheet. -->
  <ResponsivePopover
    v-if="skills.length || failed || pending"
    :title="t('chat.applySkills')"
    :description="t('chat.skillsAutoApply')"
    panel-class="w-80 max-w-[94vw] p-2"
  >
    <template #trigger>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        class="gap-1.5"
        :class="selected.length > 0 && 'text-primary'"
        :aria-label="t('chat.applySkillsToMessage')"
      >
        <Sparkles class="size-4" />
        <span v-if="selected.length > 0" class="text-xs tabular-nums">{{ selected.length }}</span>
      </Button>
    </template>

    <template #default="{ compact }">
      <p v-if="!compact" class="text-muted-foreground px-1 pb-1.5 text-xs font-medium">{{ t('chat.applySkills') }}</p>
      <label v-if="skills.some(s => s.roles)" class="block px-1 pb-2 text-xs">{{ t('skillLibrary.purpose') }}
        <select v-model="taskRole" class="mt-1 h-9 w-full rounded-md border bg-background px-2 focus-visible:ring-3 focus-visible:ring-ring">
          <option value="">{{ t('skillChoice.none') }}</option>
          <option v-for="role in SKILL_TASK_ROLES" :key="role" :value="role">{{ t(`skillLibrary.role.${role}`) }}</option>
        </select>
      </label>
      <SkillChoices v-model="selected" :skills="skills" :pending="pending" :failed="failed" :limit="5" @retry="$emit('retry')" />
      <p v-if="!compact" class="text-muted-foreground border-t px-1 pt-1.5 text-xs">
        {{ t('chat.skillsAutoApply') }}
      </p>
    </template>
  </ResponsivePopover>
</template>
