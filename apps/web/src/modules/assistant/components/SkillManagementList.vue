<script setup lang="ts">
import { computed, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import type { SkillTargetInput } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { useAuthStore } from '@/stores/auth'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { accessLost, matchesTarget, privateRead, type InstallationSelection } from '../lib/skill-management'

const props = defineProps<{ target: SkillTargetInput }>()
const emit = defineEmits<{ open: [selection: InstallationSelection]; unavailable: [] }>()
const { t } = useI18n()
const auth = useAuthStore()
const { data, isFetching, error, refetch } = useQuery({
  ...apiQueryOptions('/v1/skills/installations', { query: {
    workspaceId: getWorkspaceId(), view: 'management',
    projectId: props.target.kind === 'project' ? props.target.projectId : undefined,
  } }),
  ...privateRead,
})
const rows = computed(() => data.value?.installations.filter(row => matchesTarget(row.target, props.target, auth.me?.userId)))
watch(error, e => { if (accessLost(e)) emit('unavailable') })
</script>

<template>
  <p v-if="isFetching" role="status">{{ t('common.loading') }}</p>
  <div v-else-if="error" role="alert">
    {{ t('skillLibrary.failed') }}
    <Button variant="outline" @click="refetch()">{{ t('common.retry') }}</Button>
  </div>
  <p v-else-if="!rows?.length" role="status">{{ t('skillManage.empty') }}</p>
  <ul v-else class="divide-y">
    <li v-for="row in rows" :key="row.installationId">
      <button type="button" class="flex w-full flex-wrap justify-between gap-2 rounded-sm px-2 py-3 text-left hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring"
        @click="emit('open', { installationId: row.installationId })">
        <strong class="[overflow-wrap:anywhere]">{{ row.name }}</strong>
        <span>{{ t(!row.activeVersionId ? 'skillManage.pending' : row.enabled ? 'skillLibrary.active' : 'skillManage.disabled') }}
          <code>{{ row.activeDigest?.slice(0, 12) }}</code>
        </span>
      </button>
    </li>
  </ul>
</template>
