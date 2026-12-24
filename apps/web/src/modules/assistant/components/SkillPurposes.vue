<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Label } from '@knowledge/ui/label'

const roles = defineModel<SkillTaskRole[]>({ required: true })
const { t } = useI18n()

function toggle(role: SkillTaskRole, enabled: boolean) {
  roles.value = enabled ? [...roles.value, role] : roles.value.filter(item => item !== role)
}
</script>

<template>
  <fieldset class="min-w-0 space-y-2">
    <legend class="text-ui font-medium">{{ t('skillInstall.purposes') }}</legend>
    <Label class="min-h-8 cursor-pointer font-normal">
      <Checkbox :model-value="roles.includes('documentation')" @update:model-value="toggle('documentation', $event === true)" />
      {{ t('skillInstall.write') }}
    </Label>
    <fieldset class="flex flex-wrap gap-x-5">
      <legend class="text-ui text-muted-foreground">{{ t('skillInstall.handoff') }}</legend>
      <Label v-for="role in SKILL_TASK_ROLES.slice(1)" :key="role" class="min-h-9 cursor-pointer font-normal">
        <Checkbox :model-value="roles.includes(role)" @update:model-value="toggle(role, $event === true)" />
        {{ t(`skillInstall.${role}`) }}
      </Label>
    </fieldset>
  </fieldset>
</template>
