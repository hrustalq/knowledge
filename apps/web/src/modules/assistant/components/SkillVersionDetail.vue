<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import type { SkillTargetInput } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { apiQueryOptions, isApiRequestError } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'
import { getWorkspaceId } from '@/shared/api/api'

const props = defineProps<{
  target: SkillTargetInput
  selection: { installationId: string; versionId: string; digest: string }
}>()
const emit = defineEmits<{ unavailable: [] }>()
const { t } = useI18n()
const { installationId, versionId, digest } = props.selection
const workspaceId = getWorkspaceId()
const auth = useAuthStore()
const { data, isFetching, error, refetch } = useQuery({
  ...apiQueryOptions('/v1/skills/installations/{installationId}', { path: { installationId }, query: { workspaceId, view: 'management' } }),
  gcTime: 0, retry: false, staleTime: 0,
})
const version = computed(() => {
  const entry = data.value
  if (entry?.installationId !== installationId || entry.target.kind === 'built-in') return
  if (entry.target.workspaceId !== workspaceId || entry.target.kind !== props.target.kind) return
  if (entry.target.kind === 'personal' && entry.target.ownerId !== auth.me?.userId) return
  if (entry.target.kind === 'project' && (props.target.kind !== 'project' || entry.target.projectId !== props.target.projectId)) return
  return entry.versions?.find(v => v.versionId === versionId && v.digest === digest)
})
const result = useTemplateRef('result')
watch(result, element => element?.focus())
watch(error, e => {
  if (isApiRequestError(e) && [401, 403, 404].includes(e.status)) emit('unavailable')
})
</script>

<template>
  <p v-if="isFetching" role="status">{{ t('common.loading') }}</p>
  <div v-else-if="error || !version || !data" ref="result" tabindex="-1" role="alert">
    {{ t('skillLibrary.failed') }}
    <Button variant="outline" @click="refetch()">{{ t('common.retry') }}</Button>
  </div>
  <section v-else class="space-y-2 [overflow-wrap:anywhere]">
    <h2 ref="result" tabindex="-1" class="w-fit rounded-sm text-base font-semibold focus-visible:ring-3 focus-visible:ring-ring">{{ data.name }}</h2>
    <p role="status">
      {{ data.activeVersionId === versionId ? t(data.enabled ? 'skillInstall.live' : 'skillInstall.disabled') : t('skillInstall.staged') }}
      {{ version.reviewStatus && t(`skillInstall.review.${version.reviewStatus}`) }}
    </p>
    <p>{{ t('skillLibrary.field.version') }} · <code>{{ versionId }}</code></p>
    <p>{{ t('skillLibrary.field.digest') }} · <code>{{ version.digest }}</code></p>
    <p>{{ data.taskRoles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</p>
  </section>
</template>
