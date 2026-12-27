<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { getWorkspaceId } from '@/shared/api/api'
import { usePermission } from '@/stores/permissions'
import WorkspaceOnboardingEditor from '../components/WorkspaceOnboardingEditor.vue'

const { t } = useI18n()
const admin = usePermission('workspace:local-admin')
</script>

<template>
  <div class="w-full min-w-0 max-w-3xl space-y-5">
    <header>
      <h1 class="font-display text-2xl font-bold tracking-tight">{{ t('workspaceOnboarding.title') }}</h1>
      <p class="mt-1 max-w-prose text-sm text-muted-foreground">{{ t('workspaceOnboarding.intro') }}</p>
    </header>
    <!-- Replacing the whole editor also isolates outstanding reads and stale comparisons. -->
    <WorkspaceOnboardingEditor v-if="admin" :key="getWorkspaceId()" :workspace-id="getWorkspaceId()" />
    <p v-else role="alert">{{ t('workspaceOnboarding.denied') }}</p>
  </div>
</template>
