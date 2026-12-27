<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Textarea } from '@knowledge/ui/textarea'
import { RequestInbox } from '@knowledge/ui/request-inbox'
import { api } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'
import { useAuthStore } from '@/stores/auth'

const props = defineProps<{ disabled?: boolean }>()
const emit = defineEmits<{ sending: [value: boolean]; changed: []; admitted: [] }>()
const { t } = useI18n()
const auth = useAuthStore()
const inbox = ref<InstanceType<typeof RequestInbox>>()
const form = ref<HTMLDetailsElement>()
const name = ref('')
const justification = ref('')
const sending = ref(false)
const failed = ref('')
const alert = ref<HTMLElement>()
const busy = computed(() => sending.value || props.disabled)
const load = () => api.get('/v1/me/requests')
const dismiss = (id: string) => api.post('/v1/me/request-notifications/{id}/read', { path: { id } })

function withdraw(id: string, workspace: boolean) {
  if (workspace) return api.post('/v1/me/workspace-discovery/requests/{id}/withdraw', { path: { id } })
  return api.post('/v1/platform-requests/{id}/withdraw', { path: { id } })
}

function setBusy(value: boolean) {
  sending.value = value
  emit('sending', value)
}

function refresh() {
  return inbox.value?.refresh(false)
}
defineExpose({ refresh })

// Keep the original precondition through a lost reply, even if a later
// refresh sees the commit before the user retries.
const attempts = new Map<string, number>()
const applications = computed(() => inbox.value?.snapshot()?.filter(item =>
  item.kind === 'workspace-creation' && item.workspaceName === name.value.trim()))

const pending = computed(() => applications.value?.some(item => item.status === 'pending'))

function clearForm() {
  attempts.clear()
  name.value = ''
  justification.value = ''
  if (form.value) form.value.open = false
}

async function submit() {
  const target = name.value.trim()
  if (busy.value || !target || failed.value || pending.value || !applications.value) return
  const expectedCount = attempts.get(target) ?? applications.value.length
  attempts.set(target, expectedCount)
  setBusy(true)
  try {
    await api.post('/v1/platform-requests/workspace-creation', {
      body: { name: target, expectedCount, justification: justification.value.trim() || undefined },
    })
    clearForm()
    await inbox.value?.refresh()
  } catch {
    failed.value = t('auth.applications.requestFailed')
    await nextTick()
    alert.value?.focus()
  } finally {
    setBusy(false)
  }
}

async function check() {
  setBusy(true)
  try {
    const waiting = auth.needsWorkspace
    auth.adopt(await api.get('/v1/me'))
    if (waiting && (!auth.needsWorkspace || auth.verificationPending)) emit('admitted')
    if (!await inbox.value?.refresh()) return
    const rows = applications.value
    const previous = attempts.get(name.value.trim())
    if (!rows || previous === undefined) return
    if (rows.length > previous) clearForm()
    failed.value = ''
  } catch {
    failed.value = t('workspaceSetup.checkFailed')
    await nextTick()
    alert.value?.focus()
  } finally {
    setBusy(false)
  }
}
</script>

<template>
  <div v-if="auth.me?.mode === 'session'" class="min-w-0 space-y-3 text-sm empty:hidden">
    <details v-if="auth.me.canRequestWorkspace" ref="form">
      <summary class="cursor-pointer py-2 font-medium focus-visible:outline-2">{{ t('auth.applications.create') }}</summary>
      <form class="space-y-3" @submit.prevent="submit">
        <p>{{ t('auth.applications.creation') }}</p>
        <p>{{ t('auth.applications.visibility') }}</p>
        <label class="block space-y-1">
          <span>{{ t('workspaceSetup.name') }}</span>
          <Input v-model="name" maxlength="120" required :disabled="busy || !!failed" />
        </label>
        <label class="block space-y-1">
          <span>{{ t('auth.registration.justification') }}</span>
          <Textarea v-model="justification" maxlength="2000" rows="2" :disabled="busy || !!failed" />
        </label>
        <template v-if="failed">
          <p ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2">{{ failed }}</p>
          <Button type="button" :disabled="busy" @click="check">{{ t('auth.applications.check') }}</Button>
        </template>
        <p v-else-if="pending" role="status">{{ t('auth.applications.alreadyPending') }}</p>
        <Button v-if="!failed" type="submit" :disabled="!name.trim() || !applications || pending || busy">{{ t('auth.applications.submit') }}</Button>
      </form>
    </details>
    <RequestInbox
      ref="inbox" scope="personal" :disabled="busy" :load="load" :date="formatDateTime" :dismiss="dismiss"
      :withdraw="withdraw" @sending="setBusy" @changed="emit('changed')"
    />
  </div>
</template>
