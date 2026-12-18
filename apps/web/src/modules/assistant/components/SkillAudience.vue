<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useProjectsStore } from '@/stores/projects'

defineProps<{ item: { ownerId?: string | null; projectId: string | null } }>()
const projects = useProjectsStore()
const { t } = useI18n()
</script>

<template>
  <span v-if="item.ownerId">{{ t('ai.learning.personal') }}</span>
  <span v-else-if="item.projectId">
    {{ t('ai.learning.project', { name: projects.items.find(p => p.projectId === item.projectId)?.name ?? item.projectId }) }}
  </span>
  <span v-else>{{ t('ai.learning.workspace') }}</span>
</template>
