<script setup lang="ts">
import { EffortPicker, SkillChoices, useSkillChoices } from '@/entities/assistant'
import { AgentIcon } from '@/entities/person'
// Agents (docs/features/20): the named actors behind every AI call site. The
// built-in roster always exists, so this panel never has an empty state — what
// it has instead is the distinction between a shipped default and an override.
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { BookOpen, Play, Plus, RotateCcw, Trash2 } from 'lucide-vue-next'
import {
  AGENT_SCHEDULE_KINDS,
  AGENT_SCHEDULE_TICK_MINUTES,
  ASSISTANT_TOOL_NAMES,
  BACKGROUND_RUN_AGENTS,
  isMaintenanceAgent, type MaintenanceAction,
  isConnectorScopedAgent,
  isTicketScopedAgent,
  nextScheduledRun,
  type AgentScheduleKind,
  type AiAgentSummary,
  type ReasoningEffort,
  type AiModelSummary,
  type ListAiAgentsResponse,
  type ListAiModelsResponse,
  type ListConnectorsResponse,
} from '@knowledge/contracts'
import { useProjectsStore } from '@/stores/projects'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { useStartAgentRun } from '@/shared/api/agent-runs'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId, relativeTime } from '@/shared/api/api'
import { formatCalendarPart, formatDateTime, formatList } from '@/shared/utils/format'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import { Textarea } from '@knowledge/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@knowledge/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@knowledge/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@knowledge/ui/table'
import AgentTriggersEditor from './AgentTriggersEditor.vue'
import AiModelOptions from './AiModelOptions.vue'
import { modelOffKey } from '@/modules/assistant/model/provider-rows'
import AgentRecipesDialog from './AgentRecipesDialog.vue'

const { t } = useI18n()
const router = useRouter()

const props = defineProps<{ canManage: boolean }>()

const workspaceId = getWorkspaceId()
const projects = useProjectsStore()
const availableProjects = computed(() => projects.items.filter(p => p.workspaceId === workspaceId && !p.restricted))
const query = useQuery(apiQueryOptions('/v1/ai/agents', { query: { workspaceId } }))
const agents = computed(() => (query.data.value as ListAiAgentsResponse | undefined)?.agents ?? [])

const modelsQuery = useQuery(apiQueryOptions('/v1/ai/models', { query: { workspaceId } }))
const models = computed<AiModelSummary[]>(() => (modelsQuery.data.value as ListAiModelsResponse | undefined)?.models ?? [])

const invalidates = () => [['/v1/ai/agents'], ['/v1/ai/agents/choices'], ['/v1/ai/agents/runnable']]
const createAgent = useApiMutation('post', '/v1/ai/agents', { invalidates })
const updateAgent = useApiMutation('patch', '/v1/ai/agents/{key}', { invalidates })
const resetAgent = useApiMutation('delete', '/v1/ai/agents/{key}/override', { invalidates })
const deleteAgent = useApiMutation('delete', '/v1/ai/agents/{key}', { invalidates })
const runAgent = useStartAgentRun()

/**
 * The repositories a connector-scoped agent can read (docs/features/31). The
 * archaeologist runs against one; with exactly one connected it is implied,
 * with several the person picks, with none the button says what to connect.
 * `isConnectorScopedAgent` is the same predicate the API refuses with, so the
 * dialog and the 400 cannot disagree about which agents need a pick.
 */
const connectorsQuery = useQuery(apiQueryOptions('/v1/connectors', { query: { workspaceId } }))
const repositories = computed(() =>
  ((connectorsQuery.data.value as ListConnectorsResponse | undefined)?.connectors ?? []).filter(
    (c) => c.enabled && (c.kind === 'codebase' || c.kind === 'markdown-git'),
  ),
)
const runOpen = ref(false)
const runTarget = ref<AiAgentSummary | null>(null)
const runConnectorId = ref('')
const runEffort = ref<ReasoningEffort | null>(null)

/**
 * reka-ui reserves the empty string for "nothing selected", so "follow the
 * workspace route" needs a sentinel of its own (the AiProvidersSection gotcha).
 */
const ROUTED = '__routed__'

const open = ref(false)
const editing = ref<AiAgentSummary | null>(null)
const blank = {
  key: '',
  name: '',
  description: '',
  instructions: '',
  tools: [] as string[],
  skillIds: [] as string[],
  modelId: ROUTED,
  effort: null as ReasoningEffort | null,
  scheduleEnabled: false,
  scheduleKind: 'interval' as AgentScheduleKind,
  scheduleMinutes: null as number | null,
  scheduleTime: '09:00',
  scheduleWeekdays: [1] as number[],
  scheduleTimezone: '',
  scheduleNote: '',
  scheduleProjectId: '',
  scheduleAction: 'report' as MaintenanceAction,
}
const form = ref({ ...blank })
/** What the agent looked like when the dialog opened, so submit can send only what changed. */
const snapshot = ref({ ...blank })
const editEffortLevels = computed(() => {
  if (form.value.modelId === snapshot.value.modelId) return editing.value?.effortLevels ?? []
  return models.value.find(model => model.id === form.value.modelId)?.effortLevels ?? []
})

/** Built-in tools plus anything already set (an MCP tool assigned through the API). */
const toolChoices = computed(() => [
  ...new Set<string>([...(editing.value?.availableTools ?? ASSISTANT_TOOL_NAMES), ...(editing.value?.tools ?? [])]),
])

function openNew() {
  editing.value = null
  form.value = { ...blank }
  snapshot.value = { ...blank }
  open.value = true
}

function openEdit(agent: AiAgentSummary) {
  editing.value = agent
  const loaded = {
    key: agent.key,
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    tools: [...agent.tools],
    skillIds: [...new Set(agent.skillIds ?? [])],
    modelId: agent.modelId ?? ROUTED,
    effort: agent.effort ?? null,
    scheduleEnabled: agent.scheduleEnabled,
    scheduleKind: agent.scheduleKind,
    scheduleMinutes: agent.scheduleMinutes,
    scheduleTime: agent.scheduleTime ?? blank.scheduleTime,
    scheduleWeekdays: agent.scheduleWeekdays ?? [...blank.scheduleWeekdays],
    scheduleTimezone: agent.scheduleTimezone ?? '',
    scheduleNote: agent.scheduleNote ?? '',
    scheduleProjectId: agent.scheduleProjectId ?? '',
    scheduleAction: agent.scheduleAction ?? 'report',
  }
  form.value = { ...loaded, skillIds: [...loaded.skillIds], tools: [...loaded.tools], scheduleWeekdays: [...loaded.scheduleWeekdays] }
  snapshot.value = { ...loaded, tools: [...loaded.tools], scheduleWeekdays: [...loaded.scheduleWeekdays] }
  open.value = true
}

/**
 * Time-of-day schedules (#70). The browser's zone is the natural default for
 * the person setting one, so picking Daily or Weekly fills it in; the dialog
 * only opens on a click, so this never runs during SSR.
 */
function setScheduleKind(kind: AgentScheduleKind) {
  form.value.scheduleKind = kind
  if (kind !== 'interval' && !form.value.scheduleTimezone) {
    form.value.scheduleTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? UTC_ZONE
  }
}

function toggleWeekday(day: number) {
  const set = new Set(form.value.scheduleWeekdays)
  if (set.has(day)) set.delete(day)
  else set.add(day)
  form.value.scheduleWeekdays = [...set].sort((a, b) => a - b)
}

/** 0 = Sunday. 2026-10-11 is a Sunday, so day `i` of that week names weekday `i`. */
const weekdays = computed(() =>
  [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, label: formatCalendarPart(`2026-10-${11 + day}`, 'weekday') })),
)
/** What an empty timezone means — an IANA name, so not a translatable string. */
const UTC_ZONE = 'UTC'
const timezones = computed<string[]>(() =>
  typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [],
)

const SHAPE = ['scheduleEnabled', 'scheduleKind', 'scheduleMinutes', 'scheduleTime', 'scheduleTimezone'] as const
const reshaped = computed(
  () =>
    SHAPE.some((field) => form.value[field] !== snapshot.value[field]) ||
    form.value.scheduleWeekdays.join() !== snapshot.value.scheduleWeekdays.join(),
)

/**
 * "Next run" in the editor. Untouched, it is the API's own answer; edited, it
 * is the same contracts predicate the sweeper reads, applied to the form — and
 * an edit restarts the slot count there exactly as it does here.
 */
const nextRun = computed<string | null>(() => {
  const agent = editing.value
  if (!agent || !form.value.scheduleEnabled) return null
  if (!reshaped.value) return agent.nextRunAt
  const f = form.value
  const now = new Date()
  const next = nextScheduledRun(
    {
      kind: f.scheduleKind,
      minutes: f.scheduleMinutes,
      time: f.scheduleTime || null,
      weekdays: f.scheduleWeekdays,
      timezone: f.scheduleTimezone || null,
    },
    {
      lastRunAt: agent.lastRunAt ? new Date(agent.lastRunAt) : null,
      changedAt: f.scheduleKind === 'interval' ? null : now,
    },
    now,
  )
  return next ? next.toISOString() : null
})

/** The table badge: "every 60 min", "daily 09:00", "Mon, Wed 09:00". */
function scheduleLabel(agent: AiAgentSummary): string | null {
  if (!agent.scheduleEnabled) return null
  if (agent.scheduleKind === 'interval') {
    return agent.scheduleMinutes ? t('ai.agents.everyMinutes', { count: agent.scheduleMinutes }) : null
  }
  if (!agent.scheduleTime) return null
  if (agent.scheduleKind === 'daily') return t('ai.agents.dailyAt', { time: agent.scheduleTime })
  const days = (agent.scheduleWeekdays ?? []).map((day) => weekdays.value[day]?.label ?? String(day))
  return t('ai.agents.weeklyAt', { days: formatList(days), time: agent.scheduleTime })
}

function toggleTool(name: string, on: boolean) {
  const set = new Set(form.value.tools)
  if (on) set.add(name)
  else set.delete(name)
  form.value.tools = [...set]
}

const editable = computed(() => open.value && props.canManage && !editing.value?.blueprintId)
const { rows: pins, pending, failed, refresh } = useSkillChoices(
  () => editable.value ? { agent: editing.value?.key ?? '' } : undefined,
  () => { form.value.skillIds = [...snapshot.value.skillIds] },
)
watch(() => props.canManage, can => { if (!can) open.value = false })
const pinsChanged = computed(() => {
  const initial = snapshot.value.skillIds
  return initial.length !== form.value.skillIds.length || form.value.skillIds.some(id => !initial.includes(id))
})

// Preserve legacy IDs. A package that disappeared or changed while the
// editor was open needs another decision, including after a focus refresh.
watch(pins, (rows, previous) => {
  if (!editable.value || !pinsChanged.value || failed.value) return
  const stale = previous.filter(p => !snapshot.value.skillIds.includes(p.id) && form.value.skillIds.includes(p.id) &&
    !rows.some(row => row.id === p.id && row.stamp === p.stamp))
  if (!stale.length) return
  form.value.skillIds = form.value.skillIds.filter(id => !stale.some(p => p.id === id))
  toast.error(t('skillChoice.changed'))
}, { flush: 'sync' })

async function submit() {
  if (!props.canManage || pending.value) return
  const f = form.value
  const skillIds = f.skillIds
  if (editable.value && pinsChanged.value) {
    if (!await refresh() || !editable.value || form.value !== f || f.skillIds !== skillIds) return
  }
  await saveAgent(f, editable.value && pinsChanged.value)
}

function maintenancePatch(key: string, f: typeof blank, s: typeof blank) {
  if (!isMaintenanceAgent(key)) return {}
  return {
    ...(f.scheduleProjectId !== s.scheduleProjectId && { scheduleProjectId: f.scheduleProjectId || null }),
    ...(f.scheduleAction !== s.scheduleAction && { scheduleAction: f.scheduleAction }),
  }
}

async function saveAgent(f: typeof blank, writePins: boolean) {
  const modelId = f.modelId === ROUTED ? null : f.modelId
  try {
    if (!editing.value) {
      await createAgent.mutateAsync({
        body: {
          workspaceId,
          key: f.key.trim(),
          name: f.name.trim(),
          description: f.description.trim(),
          instructions: f.instructions,
          tools: f.tools,
          skillIds: f.skillIds,
          modelId,
        },
      })
      toast.success(t('ai.agents.created'))
    } else {
      // Only what actually changed: sending an untouched field would turn a
      // shipped default into an override and freeze it against future releases.
      const s = snapshot.value
      const body: {
        workspaceId: string
        name?: string
        description?: string
        instructions?: string
        tools?: string[]
        skillIds?: string[]
        modelId?: string | null
        effort?: ReasoningEffort | null
        scheduleEnabled?: boolean
        scheduleKind?: AgentScheduleKind | null
        scheduleMinutes?: number | null
        scheduleTime?: string | null
        scheduleWeekdays?: number[] | null
        scheduleTimezone?: string | null
        scheduleNote?: string | null
        scheduleProjectId?: string | null
        scheduleAction?: MaintenanceAction
      } = { workspaceId }
      if (writePins) body.skillIds = f.skillIds
      if (f.name !== s.name) body.name = f.name.trim()
      if (f.description !== s.description) body.description = f.description.trim()
      if (f.instructions !== s.instructions) body.instructions = f.instructions
      if (JSON.stringify([...f.tools].sort()) !== JSON.stringify([...s.tools].sort())) body.tools = f.tools
      if (f.modelId !== s.modelId) body.modelId = modelId
      if (f.effort !== s.effort) body.effort = f.effort
      Object.assign(body, maintenancePatch(editing.value.key, f, s))
      if (f.scheduleEnabled !== s.scheduleEnabled) body.scheduleEnabled = f.scheduleEnabled
      if (f.scheduleKind !== s.scheduleKind) body.scheduleKind = f.scheduleKind
      if (f.scheduleMinutes !== s.scheduleMinutes) body.scheduleMinutes = f.scheduleMinutes
      // A time-of-day schedule sends its whole shape, so the defaults the form
      // filled in (09:00, Monday) are saved rather than shown and then lost.
      if (f.scheduleKind !== 'interval' && reshaped.value) {
        body.scheduleTime = f.scheduleTime
        body.scheduleTimezone = f.scheduleTimezone || null
        if (f.scheduleKind === 'weekly') body.scheduleWeekdays = f.scheduleWeekdays
      }
      if (f.scheduleNote !== s.scheduleNote) body.scheduleNote = blankToNull(f.scheduleNote)
      if (Object.keys(body).length === 1) {
        open.value = false
        return
      }
      await updateAgent.mutateAsync({ path: { key: editing.value.key }, body })
      toast.success(t('ai.agents.saved'))
    }
    open.value = false
  } catch (e) {
    toast.error((e as Error).message)
  }
}

async function toggle(agent: AiAgentSummary, enabled: boolean) {
  try {
    await updateAgent.mutateAsync({ path: { key: agent.key }, body: { workspaceId, enabled } })
  } catch (e) {
    toast.error((e as Error).message)
  }
}

async function runNow(agent: AiAgentSummary) {
  if (isMaintenanceAgent(agent.key) && !agent.scheduleProjectId) {
    openEdit(agent)
    return
  }
  const scoped = isConnectorScopedAgent(agent.key)
  if (scoped && !repositories.value.length) {
    toast.error(t('ai.agents.noRepositories'))
    return
  }
  runConnectorId.value = scoped ? repositories.value[0]!.id : ''
  runEffort.value = null
  if (agent.effortLevels?.length || (scoped && repositories.value.length > 1)) {
    runTarget.value = agent
    runOpen.value = true
    return
  }
  return start(agent)
}

async function start(agent: AiAgentSummary) {
  const connectorId = runConnectorId.value
  try {
    const run = await runAgent.mutateAsync({
      path: { key: agent.key },
      body: { workspaceId, effort: runEffort.value ?? undefined, ...(connectorId ? { connectorId } : {}) },
    })
    toast.success(t('ai.agents.runStarted', { name: agent.name }), {
      action: { label: t('ai.runs.openRun'), onClick: () => router.push(`/agents/runs/${run.id}`) },
    })
    runOpen.value = false
  } catch (e) {
    // The server owns the refusals a client cannot check for itself — a run
    // already in flight, a spent budget, a disabled provider.
    toast.error((e as Error).message)
  }
}

async function reset(agent: AiAgentSummary) {
  try {
    await resetAgent.mutateAsync({ path: { key: agent.key }, query: { workspaceId } })
    toast.success(t('ai.agents.resetDone', { name: agent.name }))
    if (open.value && editing.value?.key === agent.key) open.value = false
  } catch (e) {
    toast.error((e as Error).message)
  }
}

/** Recipes (#70): applied disabled, so the agent's editor opens next to turn them on. */
const recipesOpen = ref(false)
async function afterRecipe(key: string) {
  await query.refetch()
  const agent = agents.value.find((a) => a.key === key)
  if (agent) openEdit(agent)
}

/** A custom agent is gone for good once deleted, so the bin asks first. */
const removing = ref<AiAgentSummary | null>(null)

async function remove(agent: AiAgentSummary) {
  removing.value = null
  try {
    await deleteAgent.mutateAsync({ path: { key: agent.key }, query: { workspaceId } })
    toast.success(t('ai.agents.deleted', { name: agent.name }))
  } catch (e) {
    toast.error((e as Error).message)
  }
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
      <p class="text-muted-foreground text-sm">{{ t('ai.agents.subtitle') }}</p>
      <div v-if="canManage" class="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" @click="recipesOpen = true">
          <BookOpen class="size-3.5" /> {{ t('ai.recipes.open') }}
        </Button>
        <Button size="sm" @click="openNew">
          <Plus class="size-3.5" /> {{ t('ai.agents.new') }}
        </Button>
      </div>
    </div>

    <AgentRecipesDialog v-if="canManage" v-model:open="recipesOpen" :agents="agents" @applied="afterRecipe" />

    <div v-if="query.isPending.value" class="space-y-2">
      <Skeleton v-for="i in 6" :key="i" class="h-10 w-full" />
    </div>

    <Table v-else>
      <TableHeader>
        <TableRow>
          <TableHead>{{ t('ai.agents.colAgent') }}</TableHead>
          <TableHead>{{ t('ai.agents.colModel') }}</TableHead>
          <TableHead class="w-24">{{ t('ai.enabled') }}</TableHead>
          <TableHead class="w-20"></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="agent in agents" :key="agent.key">
          <!-- Wraps: a description is a sentence, and the table's nowrap
               default pushed Model, Enabled and Run off the right edge. -->
          <TableCell class="whitespace-normal">
            <button class="text-left" :disabled="!canManage" @click="openEdit(agent)">
              <span class="flex flex-wrap items-center gap-1.5">
                <AgentIcon :agent-key="agent.key" class="size-5" />
                <span class="font-medium" :class="canManage && 'hover:text-primary'">{{ agent.name }}</span>
                <Badge v-if="agent.blueprintId" variant="secondary" class="font-normal">
                  {{ t('ai.agents.methodology') }}
                </Badge>
                <Badge v-else-if="!agent.builtIn" variant="secondary" class="font-normal">
                  {{ t('ai.agents.custom') }}
                </Badge>
                <Badge v-if="agent.minTier" variant="outline" class="font-normal">
                  {{ t('ai.agents.minTier', { tier: t(`ai.models.tier.${agent.minTier}`) }) }}
                </Badge>
                <Badge v-if="agent.overridden.length && !agent.blueprintId" variant="outline" class="font-normal">
                  {{ t('ai.agents.overridden', { count: agent.overridden.length }) }}
                </Badge>
                <!-- The routed model cannot do what this agent needs, so it will
                     refuse to run. Said here, where the routing was chosen. -->
                <Badge v-if="agent.missing.length" variant="destructive" class="font-normal">
                  {{ t('ai.agents.missing', { caps: agent.missing.join(', ') }) }}
                </Badge>
                <Badge v-if="scheduleLabel(agent)" variant="outline" class="font-normal">
                  {{ scheduleLabel(agent) }}
                </Badge>
              </span>
              <span class="text-muted-foreground block text-xs">{{ agent.description }}</span>
            </button>
          </TableCell>
          <TableCell>
            <span class="break-all font-mono text-xs">{{ agent.model }}</span>
            <span v-if="!agent.modelId" class="text-muted-foreground block text-caption">{{ t('ai.agents.routed', { purpose: agent.purpose }) }}</span>
            <span class="text-muted-foreground block font-mono text-caption">{{ t('count.tools', { n: agent.tools.length }, agent.tools.length) }}</span>
          </TableCell>
          <TableCell>
            <Checkbox
              :model-value="agent.enabled"
              :disabled="!canManage"
              :aria-label="t('common.enableNamed', { name: agent.name })"
              @update:model-value="toggle(agent, $event === true)"
            />
          </TableCell>
          <TableCell class="text-right">
            <Button
              v-if="canManage && agent.runnable"
              variant="ghost"
              size="sm"
              :disabled="!agent.enabled || runAgent.isPending.value"
              :aria-label="t('ai.agents.runNow')"
              :title="t('ai.agents.runNow')"
              @click="runNow(agent)"
            >
              <Play class="size-3.5" />
            </Button>
            <Button
              v-if="canManage && agent.builtIn && agent.overridden.length"
              variant="ghost"
              size="sm"
              :aria-label="t('ai.agents.reset')"
              :title="t('ai.agents.reset')"
              @click="reset(agent)"
            >
              <RotateCcw class="size-3.5" />
            </Button>
            <Button
              v-else-if="canManage && !agent.builtIn && !agent.blueprintId"
              variant="ghost"
              size="sm"
              :aria-label="t('ai.agents.delete', { name: agent.name })"
              :title="t('ai.agents.delete', { name: agent.name })"
              @click="removing = agent"
            >
              <Trash2 class="size-3.5" />
            </Button>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>

    <AlertDialog :open="removing !== null" @update:open="(v: boolean) => { if (!v) removing = null }">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{{ t('ai.agents.deleteTitle', { name: removing?.name ?? '' }) }}</AlertDialogTitle>
          <AlertDialogDescription>{{ t('ai.agents.deleteBody') }}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{{ t('common.cancel') }}</AlertDialogCancel>
          <AlertDialogAction @click="removing && remove(removing)">{{ t('common.delete') }}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <!-- Manual choices apply to this run only. -->
    <Dialog v-model:open="runOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{{ runConnectorId ? t('ai.agents.pickConnector', { name: runTarget?.name ?? '' }) : runTarget?.name }}</DialogTitle>
          <DialogDescription>{{ runConnectorId ? t('ai.agents.pickConnectorHint') : t('chat.effort.runHint') }}</DialogDescription>
        </DialogHeader>
        <Select v-if="runConnectorId" v-model="runConnectorId">
          <SelectTrigger :aria-label="t('connectors.pickConnector')"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="r in repositories" :key="r.id" :value="r.id">
              {{ r.name }} <span class="text-muted-foreground">· {{ r.config.repoUrl }}</span>
            </SelectItem>
          </SelectContent>
        </Select>
        <EffortPicker
          v-if="runTarget"
          v-model="runEffort"
          scope="run"
          :levels="runTarget.effortLevels ?? []"
          :inherited="runTarget.effort"
          :disabled="runAgent.isPending.value"
        />
        <DialogFooter>
          <Button variant="outline" @click="runOpen = false">{{ t('common.cancel') }}</Button>
          <Button
            :disabled="runAgent.isPending.value"
            @click="runTarget && start(runTarget)"
          >
            <Play class="size-3.5" /> {{ t('ai.agents.runNow') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="open">
      <DialogContent class="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{{ editing ? editing.name : t('ai.agents.newTitle') }}</DialogTitle>
          <!-- A methodology's agent (#1127): its text is the methodology's; here only the model pin and the switch. -->
          <DialogDescription>{{ editing?.blueprintId ? t('ai.agents.fromMethodology') : t('ai.agents.dialogHint') }}</DialogDescription>
        </DialogHeader>

        <form id="agent-form" class="max-h-[60vh] space-y-4 overflow-y-auto" @submit.prevent="submit">
          <label v-if="!editing" class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.key') }}</span>
            <Input v-model="form.key" required placeholder="release-notes" pattern="[a-z0-9][a-z0-9-]*" />
          </label>
          <fieldset :disabled="!!editing?.blueprintId" class="space-y-4 disabled:opacity-70">
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.name') }}</span>
            <Input v-model="form.name" required />
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.description') }}</span>
            <Input v-model="form.description" />
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.instructions') }}</span>
            <Textarea v-model="form.instructions" rows="10" class="font-mono text-xs" />
          </label>

          <div v-if="toolChoices.length" class="space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.tools') }}</span>
            <div class="grid gap-1.5 sm:grid-cols-2">
              <label v-for="name in toolChoices" :key="name" class="flex items-center gap-2">
                <Checkbox
                  :model-value="form.tools.includes(name)"
                  @update:model-value="toggleTool(name, $event === true)"
                />
                <span class="font-mono text-xs">{{ name }}</span>
              </label>
            </div>
          </div>
          <fieldset v-if="editable" class="min-w-0 space-y-1">
            <legend class="text-sm font-medium">{{ t('skillChoice.pins') }}</legend>
            <p class="text-xs text-muted-foreground">{{ t('skillChoice.hint') }}</p>
            <SkillChoices v-model="form.skillIds" :skills="pins" :pending="pending" :failed="failed" :limit="10" @retry="refresh" />
          </fieldset>
          </fieldset>

          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.model') }}</span>
            <Select
              :key="modelOffKey(models, form.modelId)"
              :model-value="form.modelId"
              @update:model-value="form.modelId = String($event ?? ROUTED)"
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem :value="ROUTED">{{ t('ai.agents.followRoute') }}</SelectItem>
                <AiModelOptions :models="models" :selected="form.modelId" />
              </SelectContent>
            </Select>
          </label>

          <EffortPicker
            v-if="editing && BACKGROUND_RUN_AGENTS.has(editing.key)"
            v-model="form.effort"
            scope="background"
            :levels="editEffortLevels"
          />

          <!--
            Only for an agent that can actually run unattended. Gating on
            `runnable` rather than on the `background` surface is deliberate: the
            surface is a declaration, and a schedule set against a declaration
            with no executor behind it is a failed job every interval.
          -->
          <div v-if="editing?.runnable" class="space-y-3 border-t pt-4">
            <div v-if="isMaintenanceAgent(editing.key)" class="space-y-2">
              <label class="block space-y-1">
                <span class="text-sm font-medium">{{ t('ai.agents.maintenanceProject') }}</span>
                <Select v-model="form.scheduleProjectId" required @update:model-value="form.scheduleAction = 'report'">
                  <SelectTrigger class="w-full min-w-0"><SelectValue :placeholder="t('ai.agents.selectProject')" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="project in availableProjects" :key="project.projectId" :value="project.projectId">
                      {{ project.name }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <p class="text-muted-foreground text-xs">{{ t('ai.agents.manualReport') }}</p>
              <label v-if="form.scheduleEnabled" class="flex items-start gap-2.5 text-sm">
                <Checkbox
                  class="mt-0.5"
                  :model-value="form.scheduleAction !== 'report'"
                  @update:model-value="form.scheduleAction = $event === true ? (editing.key === 'board-groomer' ? 'apply' : 'propose') : 'report'"
                />
                {{ editing.key === 'board-groomer' ? t('ai.agents.applyEdits') : t('ai.agents.proposeFixes') }}
              </label>
            </div>
            <label class="flex items-start gap-2.5">
              <Checkbox
                class="mt-0.5"
                :model-value="form.scheduleEnabled"
                @update:model-value="form.scheduleEnabled = $event === true"
              />
              <span class="text-sm leading-snug">
                {{ t('ai.agents.scheduleEnabled') }}
                <span class="text-muted-foreground mt-0.5 block text-xs">
                  {{ t('ai.agents.scheduleHint') }}
                </span>
              </span>
            </label>

            <!-- Indented under the checkbox only where there is room for it. -->
            <div v-if="form.scheduleEnabled" class="space-y-3 sm:pl-7">
              <!-- One segmented control: the kind is one choice of three, and
                   ghost buttons beside a filled one read as three unrelated
                   actions. Toggle buttons rather than role=radio, which would
                   promise arrow-key movement these do not implement. -->
              <div
                class="bg-muted/60 flex max-w-full flex-wrap gap-0.5 rounded-md border p-0.5 sm:inline-flex"
                role="group"
                :aria-label="t('ai.agents.scheduleKind')"
              >
                <button
                  v-for="kind in AGENT_SCHEDULE_KINDS"
                  :key="kind"
                  type="button"
                  :aria-pressed="form.scheduleKind === kind"
                  class="focus-visible:ring-ring flex-1 rounded-[5px] px-2 py-1 text-sm transition-colors outline-none focus-visible:ring-3 sm:flex-none sm:px-3"
                  :class="
                    form.scheduleKind === kind
                      ? 'bg-background text-foreground ring-border font-medium ring-1'
                      : 'text-muted-foreground hover:text-foreground'
                  "
                  @click="setScheduleKind(kind)"
                >
                  {{ t(`ai.agents.scheduleKinds.${kind}`) }}
                </button>
              </div>
              <div v-if="form.scheduleKind !== 'interval'" class="flex flex-wrap items-start gap-3">
                <label class="block w-32 space-y-1">
                  <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.scheduleTime') }}</span>
                  <Input v-model="form.scheduleTime" type="time" step="300" required />
                </label>
                <label class="block w-full space-y-1 sm:w-64">
                  <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.scheduleTimezone') }}</span>
                  <Input v-model="form.scheduleTimezone" list="agent-timezones" :placeholder="UTC_ZONE" />
                  <datalist id="agent-timezones">
                    <option v-for="zone in timezones" :key="zone" :value="zone" />
                  </datalist>
                </label>
              </div>
              <div
                v-if="form.scheduleKind === 'weekly'"
                class="flex flex-wrap gap-1"
                role="group"
                :aria-label="t('ai.agents.scheduleWeekdays')"
              >
                <Button
                  v-for="w in weekdays"
                  :key="w.day"
                  type="button"
                  size="sm"
                  class="min-w-12"
                  :aria-pressed="form.scheduleWeekdays.includes(w.day)"
                  :variant="form.scheduleWeekdays.includes(w.day) ? 'default' : 'outline'"
                  @click="toggleWeekday(w.day)"
                >
                  {{ w.label }}
                </Button>
              </div>
              <label v-if="form.scheduleKind === 'interval'" class="block max-w-48 space-y-1">
                <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.scheduleMinutes') }}</span>
                <Input
                  :model-value="form.scheduleMinutes ?? ''"
                  type="number"
                  min="15"
                  max="20160"
                  required
                  @update:model-value="form.scheduleMinutes = $event === '' ? null : Number($event)"
                />
              </label>
              <label class="block space-y-1">
                <span class="text-muted-foreground text-xs font-medium">{{ t('ai.agents.scheduleNote') }}</span>
                <Textarea v-model="form.scheduleNote" rows="2" :placeholder="t('ai.agents.scheduleNotePlaceholder')" />
              </label>
              <p class="text-muted-foreground text-xs">
                {{
                  editing.lastRunAt
                    ? t('ai.agents.lastRunAt', { when: relativeTime(editing.lastRunAt) })
                    : t('ai.agents.neverRun')
                }}
                <span v-if="editing.scheduleOwner"> · {{ t('ai.agents.scheduleOwned') }}</span>
              </p>
              <p v-if="form.scheduleKind !== 'interval' || nextRun" class="text-muted-foreground text-xs">
                <template v-if="nextRun">{{ t('ai.agents.nextRunAt', { when: formatDateTime(nextRun) }) }} · </template>
                {{ t('ai.agents.schedulePrecision', { minutes: AGENT_SCHEDULE_TICK_MINUTES }) }}
              </p>
            </div>
          </div>

          <!-- A ticket-scoped agent (#433) has no Run button and no schedule: a
               trigger is the only way it starts. -->
          <AgentTriggersEditor
            v-if="editing && !isMaintenanceAgent(editing.key) && (editing.runnable || isTicketScopedAgent(editing.key))"
            :agent="editing"
          />
        </form>

        <DialogFooter class="gap-2">
          <Button
            v-if="editing?.builtIn && editing.overridden.length"
            type="button"
            variant="outline"
            size="sm"
            class="mr-auto"
            @click="reset(editing)"
          >
            <RotateCcw class="size-3.5" /> {{ t('ai.agents.reset') }}
          </Button>
          <Button type="button" variant="outline" size="sm" @click="open = false">{{ t('common.cancel') }}</Button>
          <Button
            type="submit"
            form="agent-form"
            size="sm"
            :disabled="pending || createAgent.isPending.value || updateAgent.isPending.value"
          >
            {{ editing ? t('common.save') : t('common.create') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
