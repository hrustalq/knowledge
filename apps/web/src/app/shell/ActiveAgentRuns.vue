<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useDebounceFn, useEventListener, useIntervalFn } from '@vueuse/core'
import { Activity, Clock, Play } from 'lucide-vue-next'
import { ACTIVE_RUNS_PAGE, type ActiveAgentRun, type ActiveAgentRunsResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { ResponsivePopover } from '@knowledge/ui/popover'
import { toolVocabulary } from '@/entities/assistant'
import { api } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { agentRunTitle } from '@/shared/utils/agent-run-title'
import { useAuthStore } from '@/stores/auth'
import { useEventsStore } from '@/stores/events'
import { usePermission, usePermissionsStore } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'

const { t, locale } = useI18n()
const auth = useAuthStore()
const permissions = usePermissionsStore()
const member = usePermission('workspace:view')
const projects = useProjectsStore()
const events = useEventsStore()
const open = ref(false)
const page = shallowRef<ActiveAgentRunsResponse>()
const total = ref(0)
const unavailable = ref(false)
const list = useTemplateRef<HTMLUListElement>('list')
let request = 0
let busy = false
let queued = false

// Keep sensitive rows out of shared caches. A late reply cannot restore
// a previous workspace, principal, grant, or page of results.
async function refresh(offset?: number) {
  // Coalesce background requests behind the current read, especially while
  // changing pages. An explicit navigation or access change supersedes it.
  if (busy && offset === undefined) {
    queued = true
    return
  }
  const current = ++request
  queued = false
  busy = member.value && !!auth.me
  if (!busy) return
  const navigate = page.value && offset !== undefined
  const query = { workspaceId: getWorkspaceId(), offset: open.value ? offset ?? page.value?.offset ?? 0 : undefined }
  try {
    const data = await api.get('/v1/ai/agents/runs/active', { query })
    if (current !== request) return
    total.value = data.total
    page.value = open.value ? data : undefined
    unavailable.value = false
    if (navigate) {
      await nextTick()
      list.value?.querySelector('a')?.focus()
    }
  } catch {
    if (current !== request) return
    total.value = 0
    page.value = undefined
    unavailable.value = true
  } finally {
    if (current === request) {
      busy = false
      if (queued) void refresh()
    }
  }
}

function reset() {
  total.value = 0
  page.value = undefined
  unavailable.value = false
  if (!member.value || !auth.me) open.value = false
  void refresh(0)
}

const poll = useIntervalFn(() => refresh(), 15_000, { immediate: false })
watch(open, (shown) => {
  if (shown) {
    poll.resume()
    void refresh(0)
  } else {
    poll.pause()
    page.value = undefined
  }
})

onMounted(() => refresh())
useEventListener('focus', () => refresh())
watch([getWorkspaceId, () => auth.me, () => permissions.grants], reset, { flush: 'sync' })
watch(() => projects.activeId, () => {
  void permissions.refresh()
  void refresh()
})
watch([() => events.reconnects, locale], () => refresh())
const schedule = useDebounceFn(() => refresh(), 250, { maxWait: 1000 })
watch(() => events.lastEvent, (event) => {
  if (event?.type === 'acl.changed' || event?.type === 'permissions.changed') reset()
  else if (event?.type.startsWith('agent.run.')) void schedule()
}, { flush: 'sync' })

function activity(run: ActiveAgentRun) {
  if (run.status === 'pending') {
    if (run.queuedBehind) return t('ai.runs.active.waiting', { agent: run.queuedBehind.agentName })
    return t('ai.runs.active.queued')
  }
  const action = run.action
  if (run.stage) return t(`ai.runs.stage.${run.stage}`)
  if (!action) return t('ai.runs.active.starting')
  if (action.kind === 'tool-start' || action.kind === 'tool') {
    const tool = toolVocabulary(action.name ?? '')
    if (action.ok === false) return t(tool.failed ?? 'tool.unknown.failed')
    return t(action.ok ? tool.done : tool.running)
  }
  if (action.kind === 'model-start') return t('ai.runs.stage.thinking')
  return t(`ai.runs.page.kind.${action.kind}`)
}
</script>

<template>
  <ResponsivePopover
    v-if="member"
    v-model:open="open"
    :title="t('ai.runs.active.title')"
    align="end"
    side="bottom"
    panel-class="w-[24rem] p-2"
    focus-panel
  >
    <template #trigger>
      <Button variant="ghost" size="icon-sm" class="relative max-sm:size-11" :title="t('ai.runs.active.title')">
        <Activity class="size-4" aria-hidden="true" />
        <span class="sr-only">{{ t('ai.runs.active.title') }}</span>
        <span v-if="total" class="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-micro font-medium tabular-nums text-primary-foreground">
          {{ total }}
        </span>
      </Button>
    </template>

    <template #default="{ compact, close }">
      <h2 v-if="!compact" class="px-2 py-1.5 text-sm font-medium">{{ t('ai.runs.active.title') }}</h2>
      <div v-if="unavailable" role="alert" class="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
        {{ t('ai.runs.active.unavailable') }}
        <Button variant="outline" size="sm" class="max-sm:min-h-11" @click="refresh()">{{ t('common.retry') }}</Button>
      </div>
      <p v-else-if="!page || !total" role="status" class="px-2 py-4 text-sm text-muted-foreground">
        {{ page ? t('ai.runs.active.empty') : t('common.loading') }}
      </p>
      <template v-else>
        <ul ref="list" :key="page.offset" class="sm:max-h-[min(24rem,55vh)] sm:overflow-y-auto">
          <li v-for="run in page.runs" :key="run.id">
            <RouterLink
              :to="`/agents/runs/${run.id}`"
              class="flex gap-2 rounded-md p-2 text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              @click="close"
            >
              <component :is="run.status === 'running' ? Play : Clock" class="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span class="min-w-0 wrap-anywhere">
                <span class="line-clamp-2 font-medium">{{ agentRunTitle(run, t('notifications.run.agent')) }}</span>
                <span class="block text-xs leading-5 text-muted-foreground">
                  <template v-if="run.status === 'running'">{{ t('ai.runs.status.running') }} · </template>
                  {{ activity(run) }} · {{ run.model || t('ai.runs.active.model') }}
                </span>
              </span>
            </RouterLink>
          </li>
        </ul>
        <div v-if="total > ACTIVE_RUNS_PAGE" class="flex flex-wrap items-center justify-between gap-1 py-1">
          <Button size="sm" variant="ghost" class="max-sm:min-h-11" :disabled="!page.offset" @click="refresh(page.offset - ACTIVE_RUNS_PAGE)">
            {{ t('ai.runs.active.previous') }}
          </Button>
          <span role="status" class="text-xs tabular-nums">
            {{ t('ai.runs.active.range', { from: page.offset + 1, to: page.offset + page.runs.length, total }) }}
          </span>
          <Button size="sm" variant="ghost" class="max-sm:min-h-11" :disabled="page.offset + page.runs.length >= total" @click="refresh(page.offset + ACTIVE_RUNS_PAGE)">
            {{ t('common.next') }}
          </Button>
        </div>
      </template>
      <div class="border-t pt-1.5">
        <Button as-child variant="ghost" size="sm" class="w-full justify-center text-xs max-sm:min-h-11">
          <RouterLink to="/settings/ai/runs" @click="close">{{ t('ai.tabRuns') }}</RouterLink>
        </Button>
      </div>
    </template>
  </ResponsivePopover>
</template>
