<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useProjectsStore } from '@/stores/projects'
import { Label } from '@knowledge/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'

const projectId = defineModel<string>({ required: true })
const projects = useProjectsStore()
const { t } = useI18n()
</script>

<template>
  <div class="space-y-1.5">
    <Label for="destination-project">{{ t('editor.project') }}</Label>
    <Select v-model="projectId" required>
      <SelectTrigger id="destination-project" class="w-full"><SelectValue :placeholder="t('connectors.projectPlaceholder')" /></SelectTrigger>
      <SelectContent>
        <SelectItem v-for="project in projects.items" :key="project.projectId" :value="project.projectId">{{ project.name }}</SelectItem>
      </SelectContent>
    </Select>
  </div>
</template>
