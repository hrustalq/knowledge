<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillInstallationDetail, SkillTargetInput, SkillTaskRole } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { accessLost, type SkillVersion } from '../lib/skill-management'
import SkillPurposes from './SkillPurposes.vue'

type Action = 'confirm' | 'rollback' | 'enable' | 'disable' | 'roles' | 'remove'
const props = defineProps<{
  entry: SkillInstallationDetail; target: SkillTargetInput; version?: SkillVersion
  decision?: 'confirm' | 'rollback' | 'enable'
}>()
const emit = defineEmits<{ refresh: [message: string]; removed: []; unavailable: [] }>()
const { t } = useI18n()
// This component is remounted on every detail read. Keep both guards and roles
// from the snapshot the person saw when opening the decision.
const { installationId, activeVersionId, activatedAt, taskRoles } = props.entry
const guard = { workspaceId: getWorkspaceId(), target: props.target, expectedActiveVersionId: activeVersionId, expectedActivatedAt: activatedAt }
const action = ref<Action>()
const roles = ref([...taskRoles])
const changed = computed(() => roles.value.length && (roles.value.length !== taskRoles.length || roles.value.some(r => !taskRoles.includes(r))))
const busy = ref(false)
const controller = new AbortController()
const { signal } = controller
onUnmounted(() => controller.abort())
const heading = useTemplateRef('heading')
const controls = useTemplateRef('controls')
async function open(choice: Action) {
  if (choice === 'roles') roles.value = [...taskRoles]
  action.value = choice
  await nextTick()
  heading.value?.focus()
}
async function cancel() {
  const previous = action.value
  action.value = undefined
  await nextTick()
  controls.value?.querySelector<HTMLButtonElement>(`[data-action="${previous}"]`)?.focus()
}

function labels(values: SkillTaskRole[]) {
  return values.map(role => t(`skillLibrary.role.${role}`)).join(' · ')
}

function submit(choice: Action) {
  const options = { path: { installationId }, signal }
  if (choice === 'disable') return api.post('/v1/skills/installations/{installationId}/disable', { ...options, body: guard })
  if (choice === 'remove') return api.post('/v1/skills/installations/{installationId}/remove', { ...options, body: guard })
  if (choice === 'roles') return api.post('/v1/skills/installations/{installationId}/roles', {
    ...options, body: { ...guard, confirmed: true, taskRoles: roles.value },
  })
  if (choice !== props.decision || !props.version) throw new Error()
  const { versionId, digest } = props.version
  const body = { ...guard, versionId, digest }
  if (choice === 'enable') return api.post('/v1/skills/installations/{installationId}/enable', { ...options, body })
  if (choice === 'rollback') return api.post('/v1/skills/installations/{installationId}/rollback', { ...options, body })
  return api.post('/v1/skills/installations/{installationId}/confirm', { ...options, body: { ...body, taskRoles } })
}

async function apply() {
  const choice = action.value
  if (busy.value || !choice || (choice === 'roles' && !changed.value)) return
  busy.value = true
  try {
    await submit(choice)
    if (signal.aborted) return
    if (choice === 'remove') emit('removed')
    else emit('refresh', 'saved')
  } catch (e) {
    if (signal.aborted) return
    if (accessLost(e)) emit('unavailable')
    else if (isApiRequestError(e) && e.status === 409) emit('refresh', e.details?.reason === 'review-not-passed' ? 'policy' : 'stale')
    else emit('refresh', 'uncertain')
  } finally {
    action.value = undefined
    busy.value = false
  }
}
</script>

<template>
  <div v-if="action" class="space-y-3 border-y py-4">
    <h3 ref="heading" tabindex="-1" class="w-fit rounded-sm font-semibold focus-visible:ring-3 focus-visible:ring-ring">{{ t(`skillManage.actions.${action}`) }} · {{ entry.name }}</h3>
    <p v-if="version && action === decision"><code>{{ version.digest }}</code></p>
    <p>{{ t('skillManage.assigned') }} · {{ labels(taskRoles) }}</p>
    <fieldset v-if="action === 'roles'" :disabled="busy" class="space-y-2">
      <SkillPurposes v-model="roles" />
      <p>{{ t('skillManage.proposed') }} · {{ labels(roles) || t('skillInstall.purposes') }}</p>
    </fieldset>
    <p class="kn-measure">{{ t(`skillManage.effects.${action}`) }}</p>
    <p v-if="activeVersionId && !entry.enabled && (action === 'confirm' || action === 'rollback')">{{ t('skillManage.staysDisabled') }}</p>
    <div class="flex flex-wrap gap-2">
      <Button :variant="action === 'remove' ? 'destructive' : 'default'" :disabled="busy || (action === 'roles' && !changed)" @click="apply">
        {{ t('skillManage.confirm') }}
      </Button>
      <Button variant="outline" :disabled="busy" @click="cancel">{{ t('common.cancel') }}</Button>
    </div>
  </div>
  <div v-else ref="controls" class="flex flex-wrap gap-2 border-t pt-4">
    <Button v-if="decision" :data-action="decision" @click="open(decision)">{{ t(`skillManage.actions.${decision}`) }}</Button>
    <Button v-if="activeVersionId" variant="outline" data-action="roles" @click="open('roles')">{{ t('skillManage.actions.roles') }}</Button>
    <Button v-if="activeVersionId && entry.enabled" variant="outline" data-action="disable" @click="open('disable')">{{ t('skillManage.actions.disable') }}</Button>
    <Button variant="outline" data-action="remove" @click="open('remove')">{{ t('skillManage.actions.remove') }}</Button>
  </div>
</template>
