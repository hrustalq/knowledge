<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import AiSkillsPanel from './AiSkillsPanel.vue'
import { PageTabs, panelId, tabId, usePageTabs } from '@knowledge/ui/layout'
import SkillProposals from './SkillProposals.vue'
import SkillLearningSettings from './SkillLearningSettings.vue'

defineProps<{ canManage: boolean }>()
const { t } = useI18n()
const SkillLibraryPanel = defineAsyncComponent(() => import('./SkillLibraryPanel.vue'))
const tabs = computed(() => [
  { key: 'roster', label: t('ai.learning.roster') },
  { key: 'library', label: t('skillLibrary.title') },
  { key: 'proposals', label: t('ai.learning.proposals') },
  { key: 'learning', label: t('ai.learning.settings') },
] as const)
const tab = usePageTabs(tabs, 'roster')
</script>

<template>
  <PageTabs v-model="tab" :tabs="tabs" scope="skills" :label="t('ai.tabSkills')" />
  <div :id="panelId(tab, 'skills')" role="tabpanel" :aria-labelledby="tabId(tab, 'skills')" class="mt-4">
    <SkillLibraryPanel v-if="tab === 'library'" />
    <SkillLearningSettings v-else-if="tab === 'learning'" :can-manage="canManage" />
    <SkillProposals v-else-if="tab === 'proposals'" />
    <AiSkillsPanel v-else :can-manage="canManage" />
  </div>
</template>
