<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import type { SkillInstallationDetail } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { api, apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { accessLost, plain, privateRead, type SkillVersion } from '../lib/skill-management'
import SkillDisclosure from './SkillDisclosure.vue'

const props = defineProps<{ entry: SkillInstallationDetail; version: SkillVersion }>()
const emit = defineEmits<{ unavailable: []; refresh: [message: string] }>()
const { t, te } = useI18n()
function findingLabel(group: 'rules' | 'reasons', key: string, fallback: string) {
  const id = `skillManage.${group}.${key}`
  return te(id) ? t(id) : fallback
}
const workspaceId = getWorkspaceId()
const { versionId, digest, reviewStatus, reviewPassed } = props.version
const { activeVersionId, enabled, history } = props.entry
const historical = history?.some(e => e.action === 'activated' && e.versionId === versionId)
const { data, isFetching, error, refetch } = useQuery({
  ...apiQueryOptions('/v1/skills/versions/{versionId}/review', { path: { versionId }, query: { workspaceId } }),
  ...privateRead, enabled: !!reviewStatus,
})
watch(error, e => { if (accessLost(e)) emit('unavailable') })
const report = computed(() => {
  const r = data.value
  if (!error.value && !isFetching.value && r?.versionId === versionId && r.digest === digest) return r
  return undefined
})
const passing = computed(() => {
  const r = report.value
  return reviewPassed && reviewStatus === 'passed' && r?.status === 'passed' &&
    r.coverage?.complete && r.preflight?.complete && !r.preflight.blocked &&
    r.preflight.digest === digest && r.preflight.policyVersion === r.policyVersion
})
const decision = computed(() => {
  const r = report.value
  // A restore with no current attempt can request review. The server refuses
  // the transition until a later, explicit decision under the current policy.
  if (!passing.value && reviewStatus && !(r?.status === 'inconclusive' && !r.retryAt)) return
  if (versionId === activeVersionId) return enabled ? undefined : 'enable'
  if (historical && activeVersionId) return 'rollback'
  if (passing.value && props.entry.taskRoles.length) return 'confirm'
  return undefined
})
defineExpose({ decision })
const busy = ref(false)
const controller = new AbortController()
onUnmounted(() => controller.abort())
async function retry() {
  if (busy.value || report.value?.status !== 'inconclusive' || !report.value.retryAt) return
  busy.value = true
  try {
    await api.post('/v1/skills/versions/{versionId}/review/retry', {
      path: { versionId }, body: { workspaceId }, signal: controller.signal,
    })
    emit('refresh', 'queued')
  } catch (e) {
    if (accessLost(e)) emit('unavailable')
    else emit('refresh', 'retryFailed')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="space-y-3 border-t pt-4">
    <h3 class="font-semibold">{{ t('skillManage.review') }}</h3>
    <p v-if="!reviewStatus">{{ t('skillManage.noReview') }}</p>
    <p v-else-if="isFetching" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="!report" role="alert">
      {{ t('skillLibrary.failed') }}
      <Button variant="outline" @click="refetch()">{{ t('common.retry') }}</Button>
    </div>
    <template v-else>
      <p role="status">{{ t(`skillInstall.review.${report.status}`) }} · {{ report.policyVersion }}</p>
      <p v-if="report.status === 'pending' || report.status === 'reviewing'">{{ t('skillManage.wait') }}</p>
      <p v-else-if="decision && !passing">{{ t('skillManage.restoreReview') }}</p>
      <p v-else-if="report.status === 'blocked' || report.status === 'inconclusive'">{{ t('skillManage.held') }}</p>
      <p v-else-if="!passing">{{ t('skillManage.recheck') }}</p>
      <div v-if="report.status === 'inconclusive' && report.retryAt" class="space-y-2">
        <p>{{ t('skillManage.retryAt', { date: formatDateTime(report.retryAt) }) }}</p>
        <Button variant="outline" :disabled="busy" @click="retry">{{ t('skillManage.retry') }}</Button>
      </div>
      <ul v-if="report.findings.length" class="list-disc pl-5">
        <li v-for="(finding, i) in report.findings" :key="i">
          <code>{{ plain(finding.path) }}</code> · {{ t(`skillManage.status.${finding.severity}`) }} · {{ findingLabel('reasons', finding.reason.toLowerCase().replaceAll(' ', '-'), finding.reason) }}
        </li>
      </ul>
      <p v-if="report.coverage">
        {{ t(report.coverage.complete ? 'skillManage.complete' : 'skillManage.partial') }} ·
        {{ t('skillManage.coverage', { reviewed: report.coverage.reviewed.length, planned: report.coverage.planned.length, images: report.coverage.passiveImages.length }) }}
      </p>
      <SkillDisclosure v-if="report.preflight" :default-open="report.preflight.blocked">
        <template #title>{{ t('skillManage.preflight') }} ·
          {{ t(report.preflight.blocked ? 'skillManage.status.block' : report.preflight.complete ? 'skillManage.status.allow' : 'skillManage.status.unreviewable') }}
        </template>
        <p v-for="(f, i) in report.preflight.reportFindings" :key="i">{{ findingLabel('rules', f.rule, f.message) }}</p>
        <ul class="divide-y">
          <li v-for="file in report.preflight.entries" :key="file.manifestIndex" class="py-2">
            <code>{{ plain(file.path) }}</code> · {{ t(`skillManage.status.${file.disposition}`) }}
            <p v-for="(f, i) in file.findings" :key="i">{{ findingLabel('rules', f.rule, f.message) }}</p>
          </li>
        </ul>
      </SkillDisclosure>
    </template>
  </section>
</template>
