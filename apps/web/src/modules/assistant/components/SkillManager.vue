<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillInstallationDetail, SkillTargetInput } from '@knowledge/contracts'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import { SelectGroup, SelectItem, SelectLabel } from '@knowledge/ui/select'
import SkillSelect from './SkillSelect.vue'
import SkillInstall from './SkillInstall.vue'
import SkillVersionDetail from './SkillVersionDetail.vue'
import SkillManagementList from './SkillManagementList.vue'
import type { InstallationSelection } from '../lib/skill-management'
import { Button } from '@knowledge/ui/button'

const props = defineProps<{ mode: 'import' | 'manage' }>()
const emit = defineEmits<{ unavailable: [] }>()
const { t } = useI18n()
const personal = usePermission('skill:manage-personal')
const workspace = usePermission('skill:manage-workspace')
const projects = useProjectsStore()
const scope = ref('')
const projectId = computed(() => projects.items.find(p => p.projectId === scope.value)?.projectId)
const manageProject = usePermission('project:manage-skills', projectId)
const target = computed<SkillTargetInput | undefined>(() => {
  if (scope.value === 'personal' && personal.value) return { kind: 'personal' }
  if (scope.value === 'workspace' && workspace.value) return { kind: 'workspace' }
  if (projectId.value && manageProject.value) return { kind: 'project', projectId: projectId.value }
  return undefined
})
const selection = ref<InstallationSelection>()
const replacement = ref<SkillInstallationDetail>()
const importing = ref(props.mode === 'import')
function reset() {
  selection.value = replacement.value = undefined
  importing.value = props.mode === 'import'
}
watch([scope, () => !!target.value], reset)
function list() {
  reset()
  importing.value = false
}
function staged(value: InstallationSelection) {
  replacement.value = undefined
  selection.value = value
  importing.value = false
}
</script>

<template>
  <section class="space-y-5 text-sm">
    <SkillSelect v-model="scope" class="max-w-sm" :label="t(mode === 'import' ? 'skillInstall.target' : 'skillLibrary.scopeLabel')"
      :placeholder="t('skillInstall.pick')">
      <SelectItem v-if="personal" value="personal">{{ t('skillLibrary.scope.personal') }}</SelectItem>
      <SelectItem v-if="workspace" value="workspace">{{ t('skillLibrary.scope.workspace') }}</SelectItem>
      <SelectGroup v-if="projects.items.length">
        <SelectLabel>{{ t('skillLibrary.project') }}</SelectLabel>
        <SelectItem v-for="p in projects.items" :key="p.projectId" :value="p.projectId">{{ p.name }}</SelectItem>
      </SelectGroup>
    </SkillSelect>
    <p v-if="scope && !target" role="status">{{ t('skillInstall.denied') }}</p>
    <template v-else-if="target">
      <Button v-if="selection || replacement" variant="outline" @click="list">{{ t('skillManage.list') }}</Button>
      <SkillInstall v-if="importing || replacement" :key="scope" :target="target" :replacement="replacement"
        @staged="staged" @unavailable="emit('unavailable')" />
      <SkillVersionDetail v-else-if="selection" :selection="selection" :target="target" @replace="replacement = $event"
        @removed="list" @unavailable="emit('unavailable')" />
      <SkillManagementList v-else :key="scope" :target="target" @open="selection = $event" @unavailable="emit('unavailable')" />
    </template>
  </section>
</template>
