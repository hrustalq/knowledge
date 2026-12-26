<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DiscoverableWorkspace, RequestedWorkspaceRole } from '@knowledge/contracts/identity'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Textarea } from '@knowledge/ui/textarea'
import { api, isApiRequestError } from '@/shared/api/queries'

const props = defineProps<{ disabled?: boolean }>()
const emit = defineEmits<{ sending: [value: boolean] }>()
const { t } = useI18n()
const items = ref<DiscoverableWorkspace[]>([])
const loading = ref(true)
const failed = ref(false)
const search = ref('')

function nameKey(name: string) {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

// Compare the full eligible list before filtering, including pending requests.
const duplicateNames = computed(() => {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of items.value) {
    const key = nameKey(item.name)
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  return duplicates
})

function workspaceLabel(item: DiscoverableWorkspace) {
  if (duplicateNames.value.has(nameKey(item.name))) return `${item.name} (/${item.slug})`
  return item.name
}

const results = computed(() => {
  const query = search.value.trim().toLowerCase()
  return items.value.filter(item => item.name.toLowerCase().includes(query))
})
const selected = ref('')
const role = ref<RequestedWorkspaceRole>()
const justification = ref('')
const sending = ref(false)
const error = ref('')
const stale = ref(false)
const busy = computed(() => props.disabled || loading.value || sending.value)
const sendLabel = computed(() => t(sending.value ? 'discovery.sending' : 'discovery.send'))

async function load() {
  if (sending.value) return
  failed.value = false
  loading.value = true
  selected.value = ''
  try {
    items.value = (await api.get('/v1/me/workspace-discovery')).workspaces
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}

onMounted(load)
defineExpose({ refresh: () => { if (!loading.value) return load() } })
watch(search, () => { selected.value = '' })

function actionLabel(item: DiscoverableWorkspace) {
  return t(selected.value === item.workspaceId ? 'common.cancel' : `discovery.${item.kind}`)
}

function select(item: DiscoverableWorkspace) {
  selected.value = selected.value === item.workspaceId ? '' : item.workspaceId
  role.value = item.roles[0]
  justification.value = ''
  error.value = ''
  stale.value = false
}

async function submit(item: DiscoverableWorkspace) {
  const requestedRole = role.value
  if (!requestedRole || busy.value || stale.value || item.workspaceId !== selected.value) return
  sending.value = true
  emit('sending', true)
  error.value = ''
  try {
    item.request = await api.post('/v1/me/workspace-discovery/{id}/requests', {
      path: { id: item.workspaceId },
      body: { requestedRole, justification: justification.value.trim() || undefined, previousRequestId: item.request?.id },
    })
    selected.value = ''
    // A replay can return an already decided request. Refresh before offering another grant.
    if (item.request.status === 'approved') item.roles = []
    await nextTick()
    document.getElementById(`request-${item.workspaceId}`)?.focus()
  } catch (e) {
    stale.value = isApiRequestError(e) && [403, 404, 409].includes(e.status)
    if (stale.value) item.roles = []
    error.value = t(stale.value ? 'discovery.changed' : 'discovery.failed')
  } finally {
    sending.value = false
    emit('sending', false)
  }
}
</script>

<template>
  <section aria-labelledby="discovery-heading" class="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 id="discovery-heading" class="font-semibold">{{ t('discovery.title') }}</h2>
      <Button v-if="!failed && !loading" type="button" size="sm" variant="ghost" :disabled="busy" @click="load">
        {{ t('discovery.refresh') }}
      </Button>
    </div>
    <p v-if="loading" aria-live="polite" class="text-muted-foreground">{{ t('common.loading') }}</p>
    <template v-else-if="failed">
      <p role="alert" class="text-destructive">{{ t('discovery.loadFailed') }}</p>
      <Button type="button" variant="outline" :disabled="busy" @click="load">{{ t('common.retry') }}</Button>
    </template>
    <p v-else-if="!items.length" aria-live="polite" class="text-muted-foreground">{{ t('discovery.empty') }}</p>
    <template v-else>
      <Input v-model="search" type="search" :disabled="busy" :aria-label="t('discovery.search')" :placeholder="t('discovery.search')" />
      <p v-if="!results.length" role="status" class="text-muted-foreground">{{ t('discovery.noResults') }}</p>
      <ul class="divide-y">
        <li v-for="item in results" :key="item.workspaceId" class="space-y-2 py-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="min-w-0 font-medium">{{ workspaceLabel(item) }}</h3>
            <Button
              v-if="item.roles.length && item.request?.status !== 'pending'"
              type="button" variant="outline" :disabled="busy" :aria-expanded="selected === item.workspaceId"
              :aria-label="t('discovery.for', { name: workspaceLabel(item), action: actionLabel(item) })"
              @click="select(item)"
            >{{ actionLabel(item) }}</Button>
          </div>
          <div
            v-if="item.request" :id="`request-${item.workspaceId}`" tabindex="-1" role="status"
            class="rounded-sm text-sm focus-visible:ring-2 focus-visible:ring-ring"
          >
            {{ t(`discovery.status.${item.request.status}`, { role: t(`role.${item.request.requestedRole}`) }) }}
            <p v-if="item.request.reason" class="mt-1 text-muted-foreground">{{ item.request.reason }}</p>
          </div>
          <form v-if="selected === item.workspaceId" class="space-y-3" @submit.prevent="submit(item)">
            <fieldset :disabled="busy || stale">
              <legend class="font-medium">{{ t('discovery.role') }}</legend>
              <div class="flex flex-wrap gap-x-4">
                <label v-for="option in item.roles" :key="option" class="flex min-h-10 items-center gap-2">
                  <input v-model="role" type="radio" name="requestedRole" :value="option" class="size-4 accent-primary focus-visible:ring-2 focus-visible:ring-ring" />
                  {{ t(`role.${option}`) }}
                </label>
              </div>
            </fieldset>
            <label class="block space-y-1.5">
              <span class="block">{{ t('discovery.justification') }}</span>
              <Textarea v-model="justification" maxlength="1000" rows="2" :disabled="busy || stale" />
            </label>
            <p class="text-xs text-muted-foreground">{{ t('discovery.review') }}</p>
            <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
            <Button v-if="stale" type="button" variant="outline" :disabled="busy" @click="load">{{ t('discovery.refresh') }}</Button>
            <Button
              v-else type="submit" class="w-full" :disabled="busy || !role"
              :aria-label="t('discovery.for', { name: workspaceLabel(item), action: sendLabel })"
            >
              {{ sendLabel }}
            </Button>
          </form>
        </li>
      </ul>
    </template>
  </section>
</template>
