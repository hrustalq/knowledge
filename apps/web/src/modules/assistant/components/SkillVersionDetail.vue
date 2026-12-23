<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import type { SkillInstallationDetail, SkillTargetInput, SkillTaskRole } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { apiQueryOptions } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'
import { getWorkspaceId } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { accessLost, matchesTarget, privateRead, type InstallationSelection } from '../lib/skill-management'
import SkillReviewReport from './SkillReviewReport.vue'
import SkillVersionFiles from './SkillVersionFiles.vue'
import SkillDecision from './SkillDecision.vue'

const props = defineProps<{ target: SkillTargetInput; selection: InstallationSelection }>()
const emit = defineEmits<{ unavailable: []; removed: []; replace: [entry: SkillInstallationDetail] }>()
const { t } = useI18n()
const { installationId } = props.selection
const versionId = ref(props.selection.versionId ?? '')
const notice = ref('')
const review = useTemplateRef('review')
const auth = useAuthStore()
const { data, isFetching, error, refetch } = useQuery({
  ...apiQueryOptions('/v1/skills/installations/{installationId}', {
    path: { installationId }, query: { workspaceId: getWorkspaceId(), view: 'management' },
  }),
  ...privateRead,
})
const entry = computed(() => {
  const row = data.value
  if (row?.installationId === installationId && matchesTarget(row.target, props.target, auth.me?.userId)) return row
  return undefined
})
const version = computed(() => entry.value?.versions?.find(v => v.versionId === versionId.value &&
  (v.versionId !== props.selection.versionId || v.digest === props.selection.digest)))
const result = useTemplateRef('result')
watch(result, element => element?.focus())
watch(error, e => { if (accessLost(e)) emit('unavailable') })
function refresh(message = '') {
  notice.value = message
  void refetch()
}
function labels(roles: SkillTaskRole[]) {
  return roles.map(role => t(`skillLibrary.role.${role}`)).join(' · ')
}
</script>

<template>
  <p v-if="isFetching" role="status">{{ t('common.loading') }}</p>
  <div v-else-if="error || !entry" ref="result" tabindex="-1" role="alert">
    {{ t('skillLibrary.failed') }}
    <Button variant="outline" @click="refresh()">{{ t('common.retry') }}</Button>
  </div>
  <section v-else class="space-y-4 [overflow-wrap:anywhere]">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 ref="result" tabindex="-1" class="w-fit rounded-sm text-base font-semibold focus-visible:ring-3 focus-visible:ring-ring">{{ entry.name }}</h2>
      <div class="flex flex-wrap gap-2">
        <Button variant="outline" @click="refresh()">{{ t('skillManage.refresh') }}</Button>
        <Button v-if="entry.activeVersionId" variant="outline" @click="emit('replace', entry)">{{ t('skillManage.replace') }}</Button>
      </div>
    </div>
    <p v-if="notice" role="status">{{ t(`skillManage.${notice}`) }}</p>
    <div>
      <p v-if="entry.activeVersionId">
        {{ t(entry.enabled ? 'skillManage.activeDigest' : 'skillManage.disabledDigest') }} · <code>{{ entry.activeDigest }}</code>
      </p>
      <p v-else>{{ t('skillManage.pending') }}</p>
      <p>{{ t('skillManage.assigned') }} · {{ labels(entry.taskRoles) }}</p>
    </div>
    <label class="block">{{ t('skillManage.version') }}
      <select v-model="versionId" class="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3"
        @change="notice = ''">
        <option value="">{{ t('skillManage.choose') }}</option>
        <option v-for="v in entry.versions" :key="v.versionId" :value="v.versionId">
          {{ v.digest.slice(0, 12) }} · {{ formatDateTime(v.createdAt) }} ·
          {{ v.versionId === entry.activeVersionId ? t(entry.enabled ? 'skillLibrary.active' : 'skillManage.disabled') : t('skillManage.stored') }}
          {{ v.reviewStatus && ' · ' + t(`skillInstall.review.${v.reviewStatus}`) }}
        </option>
      </select>
    </label>
    <p v-if="versionId && !version" role="alert">{{ t('skillManage.missing') }}</p>
    <template v-if="version">
      <div>
        <p v-if="entry.activeVersionId === versionId">{{ t(entry.enabled ? 'skillInstall.live' : 'skillInstall.disabled') }}</p>
        <p v-else>{{ t('skillManage.selectedDigest') }} · <code>{{ version.digest }}</code></p>
        <p>{{ t('skillLibrary.field.version') }} · <code>{{ versionId }}</code></p>
      </div>
      <SkillReviewReport ref="review" :key="versionId" :version="version" :entry="entry"
        @refresh="refresh" @unavailable="emit('unavailable')" />
      <SkillVersionFiles :key="versionId" :version="version" :entry="entry" @unavailable="emit('unavailable')" />
    </template>
    <details v-if="entry.history?.length" class="border-t pt-2">
      <summary class="cursor-pointer py-2 font-medium">{{ t('skillManage.history') }}</summary>
      <ol class="divide-y">
        <li v-for="(event, i) in entry.history" :key="i" class="py-2">
          {{ formatDateTime(event.createdAt) }} · {{ t(`skillManage.events.${event.action}`) }}
          <code class="block">{{ event.versionId }}</code>
          {{ labels(event.taskRoles) }}
        </li>
      </ol>
    </details>
    <SkillDecision :key="versionId" :version="version" :decision="review?.decision" :entry="entry" :target="target" @refresh="refresh"
      @removed="emit('removed')" @unavailable="emit('unavailable')" />
  </section>
</template>
