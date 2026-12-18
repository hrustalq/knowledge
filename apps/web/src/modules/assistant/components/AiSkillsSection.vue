<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AiSkillsPanel from './AiSkillsPanel.vue'
import { PageTabs, panelId, tabId } from '@knowledge/ui/layout'
import SkillProposals from './SkillProposals.vue'
import SkillLearningSettings from './SkillLearningSettings.vue'

defineProps<{ canManage: boolean }>()
const { t } = useI18n()
const tab = ref<'roster' | 'proposals' | 'learning'>('roster')
const tabs = computed(() => [
  { key: 'roster', label: t('ai.learning.roster') },
  { key: 'proposals', label: t('ai.learning.proposals') },
  { key: 'learning', label: t('ai.learning.settings') },
] as const)
</script>

<template>
  <PageTabs v-model="tab" :tabs="tabs" scope="skills" :label="t('ai.tabSkills')" />
  <div :id="panelId(tab, 'skills')" role="tabpanel" :aria-labelledby="tabId(tab, 'skills')" class="mt-4">
    <SkillLearningSettings v-if="tab === 'learning'" :can-manage="canManage" />
    <SkillProposals v-else-if="tab === 'proposals'" />
    <AiSkillsPanel v-else :can-manage="canManage" />
  </div>
</template>
