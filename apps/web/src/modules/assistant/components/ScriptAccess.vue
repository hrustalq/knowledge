<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  SkillInstallationSummary, SkillScriptAudience, SkillScriptConsentStatus, SkillScriptInspection, SkillScriptRecipient,
} from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { usePermission } from '@/stores/permissions'
import { useAuthStore } from '@/stores/auth'
import { useWorkspacePages } from '@/entities/assistant'
import { accessLost } from '../lib/skill-management'

const props = defineProps<{ entry: SkillInstallationSummary; index: number; sha256: string }>()
const emit = defineEmits<{ changed: []; unavailable: [] }>()
const { t } = useI18n()
const auth = useAuthStore()
const { target, installationId, activeVersionId, activatedAt, activeDigest } = props.entry
const projectId = target.kind === 'project' ? target.projectId : undefined
const personal = usePermission('skill:manage-personal')
const workspace = usePermission('skill:manage-workspace')
const project = usePermission('project:manage-skills', () => projectId)
const manager = computed(() => {
  if (target.kind === 'personal') return personal.value && auth.me?.userId === target.ownerId
  if (target.kind === 'project') return project.value
  return target.kind === 'workspace' && workspace.value
})

const path = { installationId }
const stamp = { workspaceId: getWorkspaceId(), projectId, activeVersionId: activeVersionId!, activatedAt, activeDigest: activeDigest! }
const inspection = ref<SkillScriptInspection>()
const status = ref<SkillScriptConsentStatus>()
const recipient = ref('')
const destination = ref('private')
const failed = ref(false)
const busy = ref(false)
const changed = ref(false)
const controller = new AbortController()
onUnmounted(() => controller.abort())
const { signal } = controller
const { pages, loading, failed: pagesFailed } = useWorkspacePages(() => !!projectId && !!inspection.value?.entryEnabled)
const documents = computed(() => projectId ? pages.value.filter(p => p.projectId === projectId) : [])
const selectedPage = computed(() => documents.value.find(d => d.documentId === destination.value))
const grantee = computed<SkillScriptRecipient | undefined>(() => {
  const id = recipient.value
  if (inspection.value?.agents.some(a => a.id === id)) return { kind: 'agent', agentId: id }
  if (inspection.value?.connections.some(c => c.id === id)) return { kind: 'mcp', connectionId: id }
})
const audience = computed<SkillScriptAudience | undefined>(() => {
  const id = destination.value
  if (id === 'private' || id === 'workspace') return { kind: id }
  if (selectedPage.value) return { kind: 'document', documentId: id }
})
const consent = computed(() => {
  if (inspection.value?.entryEnabled && grantee.value && audience.value) {
    return { ...stamp, path: inspection.value.path, grantee: grantee.value, audience: audience.value }
  }
})

async function inspect() {
  inspection.value = undefined
  failed.value = false
  if (!manager.value) return
  if (!activeVersionId || !activatedAt || !activeDigest) return emit('changed')
  try {
    const data = await api.post('/v1/skills/installations/{installationId}/scripts/inspect/{index}', {
      path: { ...path, index: props.index }, body: stamp, signal,
    })
    if (signal.aborted || !manager.value) return
    if (data.sha256 !== props.sha256) return emit('changed')
    inspection.value = data
  } catch (error) {
    if (signal.aborted) return
    if (isApiRequestError(error) && error.status === 409) return emit('changed')
    if (accessLost(error)) return emit('unavailable')
    failed.value = true
  }
}
watch(manager, (allowed, before) => {
  if (!allowed && before) return emit('unavailable')
  void inspect()
}, { immediate: true })

watch(consent, async (body, _, cleanup) => {
  status.value = undefined
  if (!body) return
  const read = new AbortController()
  cleanup(() => read.abort())
  try {
    const result = await api.post('/v1/skills/installations/{installationId}/scripts/status', { path, body, signal: read.signal })
    if (read.signal.aborted) return
    if (result.denial === 'stale-selection') return emit('changed')
    if (result.revision !== inspection.value?.revision) {
      changed.value = true
      return inspect()
    }
    status.value = result
  } catch (error) {
    if (read.signal.aborted) return
    if (accessLost(error)) return emit('unavailable')
    failed.value = true
  }
}, { flush: 'sync' })

async function edit(kind: 'entry' | 'grant') {
  const data = inspection.value
  if (!data || busy.value || !manager.value) return
  busy.value = true
  changed.value = false
  try {
    if (kind === 'entry') {
      const body = { ...stamp, path: data.path, enabled: !data.entryEnabled, expectedRevision: data.revision }
      await api.put('/v1/skills/installations/{installationId}/scripts/entry', { path, body, signal })
    } else {
      if (!consent.value || !status.value) return
      const body = { ...consent.value, enabled: !status.value.granted, expectedRevision: status.value.revision }
      await api.put('/v1/skills/installations/{installationId}/scripts/grant', { path, body, signal })
    }
  } catch (error) {
    if (signal.aborted) return
    if (accessLost(error)) return emit('unavailable')
    changed.value = true
  } finally {
    busy.value = false
  }
  if (!signal.aborted) await inspect()
}
const field = 'mt-1 h-10 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:ring-3 focus-visible:ring-ring'
</script>

<template>
  <section class="space-y-3 border-t pt-4">
    <h3 class="font-semibold">{{ t('scriptAccess.title') }}</h3>
    <p v-if="changed" role="alert">{{ t('scriptAccess.changed') }}</p>
    <p v-if="!manager">{{ t(target.kind === 'built-in' ? 'scriptAccess.release' : 'scriptAccess.denied') }}</p>
    <div v-else-if="failed" role="alert">
      {{ t('skillLibrary.failed') }}
      <Button variant="outline" @click="inspect">{{ t('common.retry') }}</Button>
    </div>
    <p v-else-if="!inspection" role="status">{{ t('common.loading') }}</p>
    <template v-else>
      <div>
        <p class="font-mono">{{ inspection.path }}</p>
        <p class="text-xs text-muted-foreground">{{ t('scriptAccess.digest') }} · <span class="font-mono">{{ inspection.sha256 }}</span></p>
      </div>
      <p v-if="!inspection.interpreter">{{ t('scriptAccess.unsupported') }}</p>
      <p v-else>{{ inspection.interpreter }} · {{ t(inspection.runnerConfigured ? 'scriptAccess.unknown' : 'scriptAccess.runnerOff') }}</p>
      <p v-if="!inspection.effective">{{ t(inspection.operatorEnabled ? 'scriptAccess.workspaceOff' : 'scriptAccess.operatorOff') }}</p>
      <p class="kn-measure">{{ t('scriptAccess.renew') }}</p>
      <p v-if="inspection.entryEnabled">{{ t('scriptAccess.clearEntry') }}</p>
      <Button v-if="inspection.entryEnabled || (inspection.effective && inspection.interpreter)" variant="outline"
        :disabled="busy" @click="edit('entry')">
        {{ t(inspection.entryEnabled ? 'scriptAccess.disable' : 'scriptAccess.enable') }}
      </Button>
      <template v-if="inspection.entryEnabled && inspection.effective">
        <p v-if="!inspection.agents.length && !inspection.connections.length">{{ t('scriptAccess.empty') }}</p>
        <fieldset v-else class="grid min-w-0 gap-3 sm:grid-cols-2" :disabled="busy">
          <label class="min-w-0">{{ t('scriptAccess.recipient') }}
            <select v-model="recipient" :class="field">
              <option value="">{{ t('scriptAccess.choose') }}</option>
              <option v-for="a in inspection.agents" :key="a.id" :value="a.id">{{ t('scriptAccess.agent') }} · {{ a.name }} · {{ a.id.slice(0, 8) }}</option>
              <option v-for="c in inspection.connections" :key="c.id" :value="c.id">{{ t('scriptAccess.mcp') }} · {{ c.name }} · {{ c.id.slice(0, 8) }}</option>
            </select>
            <span v-if="grantee" class="block pt-1 font-mono text-xs text-muted-foreground">{{ recipient }}</span>
          </label>
          <label v-if="target.kind !== 'personal'" class="min-w-0">{{ t('scriptAccess.audience') }}
            <select v-model="destination" :class="field">
              <option value="private">{{ t('scriptAccess.private') }}</option>
              <option value="workspace">{{ t('scriptAccess.workspace') }}</option>
              <option v-for="doc in documents" :key="doc.documentId" :value="doc.documentId">{{ doc.title }} · {{ doc.documentId }}</option>
            </select>
            <span v-if="selectedPage" class="block pt-1 text-xs text-muted-foreground">{{ selectedPage.title }} · {{ selectedPage.documentId }}</span>
            <span v-if="projectId && loading">{{ t('common.loading') }}</span>
            <span v-else-if="projectId && pagesFailed">{{ t('skillLibrary.failed') }}</span>
          </label>
          <p v-else class="pt-2 sm:pt-8">{{ t('scriptAccess.personal') }}</p>
        </fieldset>
        <template v-if="consent">
          <p v-if="!status" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="status.denial && status.denial !== 'grant-required'" role="alert">{{ t('scriptAccess.ineligible') }}</p>
          <template v-else>
            <p role="status">{{ t(status.granted ? 'scriptAccess.granted' : 'scriptAccess.required') }}</p>
            <Button v-if="status.granted || inspection.interpreter" :disabled="busy" @click="edit('grant')">
              {{ t(status.granted ? 'scriptAccess.revoke' : 'scriptAccess.grant') }}
            </Button>
          </template>
        </template>
      </template>
    </template>
  </section>
</template>
