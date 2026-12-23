<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts'

const roles = defineModel<SkillTaskRole[]>({ required: true })
const { t } = useI18n()
</script>

<template>
  <fieldset>
    <legend class="font-medium">{{ t('skillInstall.purposes') }}</legend>
    <label class="flex min-h-10 items-center gap-2">
      <input v-model="roles" type="checkbox" value="documentation" class="size-4 accent-primary" />
      {{ t('skillInstall.write') }}
    </label>
    <fieldset class="flex flex-wrap gap-x-5">
      <legend>{{ t('skillInstall.handoff') }}</legend>
      <label v-for="role in SKILL_TASK_ROLES.slice(1)" :key="role" class="flex min-h-10 items-center gap-2">
        <input v-model="roles" type="checkbox" :value="role" class="size-4 accent-primary" />
        {{ t(`skillInstall.${role}`) }}
      </label>
    </fieldset>
  </fieldset>
</template>
