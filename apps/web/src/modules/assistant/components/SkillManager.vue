<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillTargetInput } from '@knowledge/contracts'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import SkillInstall from './SkillInstall.vue'
import SkillVersionDetail from './SkillVersionDetail.vue'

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
const selection = ref<{ installationId: string; versionId: string; digest: string }>()
watch(target, () => { selection.value = undefined })
</script>

<template>
  <section class="space-y-5 border-y py-5 text-ui">
    <label class="block max-w-sm">{{ t('skillInstall.target') }}
      <select v-model="scope" class="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3">
        <option disabled value="">{{ t('skillInstall.pick') }}</option>
        <option v-if="personal" value="personal">{{ t('skillLibrary.scope.personal') }}</option>
        <option v-if="workspace" value="workspace">{{ t('skillLibrary.scope.workspace') }}</option>
        <optgroup v-if="projects.items.length" :label="t('skillLibrary.project')">
          <option v-for="p in projects.items" :key="p.projectId" :value="p.projectId">{{ p.name }}</option>
        </optgroup>
      </select>
    </label>
    <p v-if="scope && !target" role="status">{{ t('skillInstall.denied') }}</p>
    <SkillVersionDetail v-else-if="selection && target" :selection="selection" :target="target" @unavailable="emit('unavailable')" />
    <SkillInstall v-else-if="target" :key="scope" :target="target" @staged="selection = $event" @unavailable="emit('unavailable')" />
  </section>
</template>
