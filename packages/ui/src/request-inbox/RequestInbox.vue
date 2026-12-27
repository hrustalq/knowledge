<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import RequestDetails from './RequestDetails.vue'
import { Button } from '../button'
import { Textarea } from '../textarea'

const titles = {
  personal: 'ui.requests.title.personal', platform: 'ui.requests.title.platform', workspace: 'ui.requests.title.workspace',
}
const kinds = {
  registration: 'ui.requests.kind.registration', 'workspace-creation': 'ui.requests.kind.creation',
  membership: 'ui.requests.kind.membership', elevation: 'ui.requests.kind.elevation',
}
const statuses = {
  pending: 'ui.requests.status.pending', approved: 'ui.requests.status.approved', rejected: 'ui.requests.status.rejected',
  withdrawn: 'ui.requests.status.withdrawn', expired: 'ui.requests.status.expired',
}
const roles = {
  viewer: 'ui.requests.roles.viewer', editor: 'ui.requests.roles.editor', admin: 'ui.requests.roles.admin',
}

interface Item {
  id: string
  kind: keyof typeof kinds
  workspaceId: string | null
  workspaceName: string | null
  requestedRole: keyof typeof roles | null
  applicant: string | null
  status: keyof typeof statuses
  createdAt: string
  expiresAt: string
  closedAt: string | null
  justification: string | null
  reason: string | null
  reviewerId: string | null
  canApprove: boolean
  notificationId: string | null
}

const props = defineProps<{
  scope: keyof typeof titles
  load: () => Promise<{ items: Item[] }>
  decide?: (id: string, approve: boolean, reason: string) => Promise<{ status: keyof typeof statuses }>
  withdraw?: (id: string, workspace: boolean) => Promise<{ status: keyof typeof statuses }>
  dismiss: (id: string) => Promise<unknown>
  date: (value: string) => string
  disabled?: boolean
}>()
const emit = defineEmits<{ changed: []; sending: [value: boolean] }>()
const { t } = useI18n()
const heading = useId()
const title = ref<HTMLElement>()
const feedback = ref<HTMLElement>()
const loading = ref(true)
const sending = ref(false)
const busy = computed(() => loading.value || sending.value || props.disabled)
const items = ref<Item[]>([])
const error = ref('')
const notice = ref('')
const history = ref(false)
const confirming = ref('')
const reasons = ref<Record<string, string>>({})
const pending = computed(() => items.value.filter(row => row.status === 'pending'))
const closed = computed(() => items.value.filter(row => row.status !== 'pending'))
const updates = computed(() => items.value.filter(row => row.notificationId))
const visible = computed(() => {
  if (history.value) return closed.value
  return [...pending.value, ...closed.value.filter(row => row.notificationId)]
})

async function focusFeedback() {
  await nextTick()
  const target = feedback.value ?? title.value
  target?.focus()
}

// A submission from the adjacent form can finish before the initial read.
let generation = 0
async function refresh(focus = true) {
  const current = ++generation
  loading.value = true
  error.value = ''
  notice.value = ''
  confirming.value = ''
  try {
    const result = await props.load()
    if (generation !== current) return false
    items.value = result.items
    if (focus) notice.value = t('ui.requests.updated')
  } catch {
    if (generation !== current) return false
    items.value = []
    error.value = t('ui.requests.loadFailed')
  } finally {
    if (generation === current) {
      loading.value = false
      if (focus) await focusFeedback()
    }
  }
  return !error.value
}
onMounted(() => refresh(false))
defineExpose({
  snapshot: () => loading.value || error.value ? undefined : items.value,
  refresh(focus = true) {
    history.value = false
    return refresh(focus)
  },
})

function toggleHistory() {
  history.value = !history.value
  confirming.value = ''
  notice.value = ''
}

function allowed(row: Item) {
  return props.scope !== 'platform' || !!reasons.value[row.id]?.trim()
}

async function act(row: Item, action: 'approve' | 'reject' | 'withdraw' | 'dismiss') {
  if (busy.value || error.value) return
  sending.value = true
  emit('sending', true)
  try {
    if (action === 'dismiss' && row.notificationId) {
      await props.dismiss(row.notificationId)
      row.notificationId = null
      notice.value = t('ui.requests.dismissed')
      return
    }
    const result = action === 'withdraw'
      ? await props.withdraw?.(row.id, !!row.workspaceId)
      : await props.decide?.(row.id, action === 'approve', reasons.value[row.id]?.trim() ?? '')
    if (!result) return
    delete reasons.value[row.id]
    emit('changed')
    await refresh(false)
    history.value = true
    notice.value = t(statuses[result.status])
  } catch {
    // A write may have committed. Never replay it on a stale snapshot.
    items.value = []
    error.value = t('ui.requests.unconfirmed')
  } finally {
    sending.value = false
    emit('sending', false)
    await focusFeedback()
  }
}

async function confirmWithdrawal(id: string) {
  confirming.value = id
  await nextTick()
  document.getElementById(heading + '-' + id)?.focus()
}
</script>

<template>
  <section
    v-if="scope !== 'personal' || items.length || error || notice"
    :aria-labelledby="heading" class="request-inbox min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 :id="heading" ref="title" tabindex="-1" class="font-semibold">{{ t(titles[scope]) }}</h2>
      <Button type="button" variant="outline" :disabled="busy" @click="refresh()">{{ t('ui.requests.refresh') }}</Button>
    </div>
    <p v-if="error" ref="feedback" role="alert" tabindex="-1" class="text-destructive">{{ error }}</p>
    <p v-else-if="notice" ref="feedback" role="status" tabindex="-1">{{ notice }}</p>
    <p v-if="loading" role="status">{{ t('ui.requests.loading') }}</p>
    <template v-else-if="!error">
      <div class="flex flex-wrap items-center gap-2">
        <Button type="button" variant="secondary" :aria-pressed="history" :disabled="busy" @click="toggleHistory">
          {{ t(history ? 'ui.requests.back' : 'ui.requests.history', { count: history ? pending.length : closed.length }) }}
        </Button>
        <p v-if="updates.length" role="status" class="font-medium">{{ t('ui.requests.unread', { count: updates.length }) }}</p>
      </div>
      <p v-if="!visible.length" class="text-muted-foreground">{{ t(history ? 'ui.requests.noHistory' : 'ui.requests.empty') }}</p>
      <article v-for="row in visible" :key="row.id" class="min-w-0 space-y-2 rounded-lg border p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="min-w-0 font-semibold">{{ t(kinds[row.kind]) }}</h3>
          <span class="rounded-md bg-muted px-2 py-1 text-xs font-medium">{{ t(statuses[row.status]) }}</span>
        </div>
        <p v-if="row.notificationId" class="flex flex-wrap items-center gap-2 text-primary">
          {{ t('ui.requests.new') }}
          <Button type="button" variant="link" class="px-0" :disabled="busy" @click="act(row, 'dismiss')">{{ t('ui.requests.dismiss') }}</Button>
        </p>
        <p v-if="row.applicant" class="font-medium">{{ row.applicant }}</p>
        <p v-if="row.workspaceName">{{ row.workspaceName }}</p>
        <p v-else-if="row.workspaceId && scope === 'personal'">{{ t('ui.requests.hidden', { id: row.workspaceId }) }}</p>
        <p v-if="row.requestedRole">{{ t('ui.requests.role', { role: t(roles[row.requestedRole]) }) }}</p>
        <RequestDetails :request="row" :date="date" :workspace="!!row.workspaceId" />
        <p v-if="row.reviewerId" class="text-xs text-muted-foreground">{{ t('ui.requests.reviewer', { id: row.reviewerId }) }}</p>
        <template v-if="row.status === 'pending'">
          <template v-if="withdraw">
            <Button v-if="confirming !== row.id" type="button" variant="outline" :disabled="busy" @click="confirmWithdrawal(row.id)">
              {{ t('ui.requests.withdraw') }}
            </Button>
            <div v-else class="space-y-2">
              <p :id="heading + '-' + row.id" tabindex="-1" role="alert">{{ t('ui.requests.confirm') }}</p>
              <div class="flex flex-wrap gap-2">
                <Button type="button" variant="destructive" :disabled="busy" @click="act(row, 'withdraw')">{{ t('ui.requests.withdraw') }}</Button>
                <Button type="button" variant="outline" :disabled="busy" @click="confirming = ''; focusFeedback()">{{ t('ui.common.cancel') }}</Button>
              </div>
            </div>
          </template>
          <template v-else-if="decide">
            <label class="block space-y-1">
              <span>{{ t(scope === 'platform' ? 'ui.requests.required' : 'ui.requests.optional') }}</span>
              <Textarea v-model="reasons[row.id]" rows="2" :maxlength="scope === 'platform' ? 2000 : 1000" :disabled="busy" />
            </label>
            <p v-if="!row.canApprove" class="text-muted-foreground">{{ t('ui.requests.blocked') }}</p>
            <div class="flex flex-wrap gap-2">
              <Button type="button" :disabled="busy || !allowed(row) || !row.canApprove" @click="act(row, 'approve')">{{ t('ui.requests.approve') }}</Button>
              <Button type="button" variant="outline" :disabled="busy || !allowed(row)" @click="act(row, 'reject')">{{ t('ui.requests.reject') }}</Button>
            </div>
          </template>
        </template>
      </article>
    </template>
  </section>
</template>

<style scoped>
.request-inbox :deep(:focus-visible) {
  outline: 2px solid var(--primary);
  outline-offset: 3px;
}
</style>
