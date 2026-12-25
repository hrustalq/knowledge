<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Sparkles } from 'lucide-vue-next'
import { SKILL_TASK_ROLES, type ProjectSummary, type SkillTaskRole } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { ResponsivePopover } from '@knowledge/ui/popover'
import type { SkillChoice } from '../model/skill-choices'
import SkillChoices from './SkillChoices.vue'

const { t } = useI18n()
const open = defineModel<boolean>('open', { required: true })
const projectId = defineModel<string | null>('projectId', { required: true })
const selected = defineModel<string[]>({ required: true })
const choice = defineModel<SkillTaskRole | 'handoff' | ''>('choice', { required: true })
const props = defineProps<{
  projects: ProjectSummary[]
  skills: SkillChoice[]
  pending: boolean
  failed: boolean
  needsPurpose: boolean
  availableRoles: readonly SkillTaskRole[]
}>()
defineEmits<{ retry: [] }>()

const recipients = SKILL_TASK_ROLES.slice(1)
const purpose = computed({
  get() {
    if (props.needsPurpose) return 'choose'
    return choice.value.startsWith('handoff') ? 'handoff' : choice.value
  },
  set(value: typeof choice.value | 'choose') {
    if (value !== 'choose') choice.value = value
  },
})
const label = computed(() => {
  const parts = [t('chat.applySkillsToMessage')]
  const project = props.projects.find(p => p.projectId === projectId.value)
  if (project) parts.push(project.name)
  if (choice.value === 'handoff') parts.push(t('skillChoice.chooseRecipient'))
  else if (choice.value) parts.push(t(`skillLibrary.role.${choice.value}`))
  if (selected.value.length) parts.push(t('skillChoice.selected', { count: selected.value.length }))
  return parts.join(' · ')
})
const field = 'h-9 w-full rounded-md border border-input bg-background px-2 text-ui focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring pointer-coarse:h-11'
</script>

<template>
  <ResponsivePopover
    v-model:open="open"
    :title="t('chat.applySkills')"
    :description="t('chat.skillsAutoApply')"
    panel-class="w-80 p-2"
  >
    <template #trigger>
      <Button
        variant="ghost"
        size="icon-sm"
        type="button"
        class="relative"
        :class="(selected.length > 0 || choice || projectId) && 'bg-primary/10 text-primary'"
        :aria-label="label"
        :title="label"
      >
        <Sparkles class="size-4" aria-hidden="true" />
        <span v-if="selected.length" class="absolute -top-1 -right-1 grid size-4 place-items-center rounded-full bg-primary text-caption text-primary-foreground tabular-nums">
          {{ selected.length }}
        </span>
      </Button>
    </template>

    <template #default="{ compact }">
      <div class="grid gap-2 border-b px-1 pb-3 text-xs">
        <label v-if="projects.length" class="grid min-w-0 gap-1">
          {{ t('skillChoice.project') }}
          <select v-model="projectId" :class="field">
            <option :value="null">{{ t('skillChoice.workspace') }}</option>
            <option v-for="project in projects" :key="project.projectId" :value="project.projectId">{{ project.name }}</option>
          </select>
        </label>
        <label class="grid min-w-0 gap-1">
          {{ t('skillLibrary.purpose') }}
          <select v-model="purpose" :class="field">
            <option v-if="needsPurpose" disabled value="choose">{{ t('skillChoice.choose') }}</option>
            <option value="">{{ t('skillChoice.none') }}</option>
            <option value="documentation" :disabled="needsPurpose && !availableRoles.includes('documentation')">{{ t('skillInstall.write') }}</option>
            <option value="handoff">{{ t('skillInstall.handoff') }}</option>
          </select>
        </label>
        <label v-if="purpose === 'handoff'" class="grid min-w-0 gap-1">
          {{ t('skillChoice.recipient') }}
          <select v-model="choice" required :class="field">
            <option disabled value="handoff">{{ t('skillChoice.chooseRecipient') }}</option>
            <option v-for="role in recipients" :key="role" :value="role"
              :disabled="choice === 'handoff' && !availableRoles.includes(role)">{{ t(`skillInstall.${role}`) }}</option>
          </select>
        </label>
        <p v-if="needsPurpose" role="status">{{ t('skillChoice.mismatch') }}</p>
      </div>
      <p v-if="!compact" class="px-1 pt-2 text-xs font-medium">{{ t('chat.applySkills') }}</p>
      <SkillChoices v-model="selected" :skills="skills" :pending="pending" :failed="failed" :limit="5"
        :compact="compact" @retry="$emit('retry')" />
      <p v-if="!compact" class="text-muted-foreground border-t px-1 pt-2 text-xs">
        {{ t('chat.skillsAutoApply') }}
      </p>
    </template>
  </ResponsivePopover>
</template>
