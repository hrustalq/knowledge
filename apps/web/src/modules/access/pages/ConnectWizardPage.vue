<script setup lang="ts">
/**
 * /setup/connect (#1225, #1782): connecting AI clients as questions, full screen.
 *
 * Three columns at lg: the steps (each answered one shows its answer), the
 * question, and the command that answer produces, re-rendered live — what is
 * being built is literally a command, so it is on screen from the first
 * answer. Below lg the rail becomes "Step n of m" and the command folds under
 * the question.
 *
 * The questions stay mounted (`v-show`), so going back keeps what was typed and
 * the key minted here stays in memory until the page goes; on reload it is
 * gone, by design. What the answers mean (scope, toolsets, which steps apply,
 * which scopes a harness supports, the CLI command) is `connect-plan.ts`, pure
 * and spec'd.
 *
 * While the server signs clients in with OAuth, the key step first asks how a
 * client that can sign in will (#1371); a browser sign-in mints no key for the
 * tools, so the CLI command uses its own browser handshake and the curl
 * fallback gets a setup key that lives an hour.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useSSRContext, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import { ArrowLeft, ArrowRight, Check, ChevronDown, X } from 'lucide-vue-next'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import type { ApiKeyInfo, ApiKeyScope, McpConnectionInfo } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { Label } from '@knowledge/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { Skeleton } from '@knowledge/ui/skeleton'
import { api, apiQueryOptions, fetchApi } from '@/shared/api/queries'
import { ownPath } from '@/shared/utils/own-path'
import {
  browserOsHints,
  cliCallbackOf,
  cliEnvLine,
  cliInitCommand,
  COMPONENT_PARTS,
  CONNECT_OSES,
  CONNECT_ROLES,
  CONNECT_WORKFLOWS,
  deploymentUrlOf,
  detectOs,
  KEY_ENV,
  mcpClients,
  MEMORY_HOOK_MODES,
  memoryRefusal,
  resolveComponentScope,
  scopeFor,
  sendKeyToCli,
  skillStackInstallCommand,
  stepsFor,
  toolsetsFor,
  workflowsFor,
  type CliCommandInput,
  type ComponentPart,
  type ConnectRole,
  type ConnectStep,
  type ConnectWorkflow,
  type HarnessScope,
  type KnowledgeScope,
  type MemoryHookMode,
  type MemoryRefusal,
  type Os,
} from '@/entities/access'
import { usePermission } from '@/stores/permissions'
import { useWorkspacesStore } from '@/stores/workspaces'
import ChoiceCards from '../components/connect/ChoiceCards.vue'
import ClientCards from '../components/connect/ClientCards.vue'
import CommandStep from '../components/connect/CommandStep.vue'
import ConfigPane from '../components/connect/ConfigPane.vue'
import KeyStep from '../components/connect/KeyStep.vue'
import KnowledgeStep from '../components/connect/KnowledgeStep.vue'
import ScopeStep from '../components/connect/ScopeStep.vue'
import SkillStep from '../components/connect/SkillStep.vue'
import StepHelp from '../components/connect/StepHelp.vue'
import VerifyPanel from '../components/connect/VerifyPanel.vue'

const { t, tm, rt } = useI18n()
const route = useRoute()
const router = useRouter()
const queryClient = useQueryClient()
const workspaces = useWorkspacesStore()

const since = Date.now()
const connection = ref<McpConnectionInfo | null>(null)
const loading = ref(true)
const auth = computed(() => connection.value?.authMode === 'api-key')
/** The server signs clients in with OAuth (#1352). */
const offersSignIn = computed(() => auth.value && !!connection.value?.oauth)

onMounted(async () => {
  workspaces.ensureLoaded()
  try {
    connection.value = await fetchApi(queryClient, '/v1/mcp/connection')
  } catch {
    toast.error(t('connect.loadFailed'))
  } finally {
    loading.value = false
  }
})

/* ------------------------------------------------------------------ answers */

const role = ref<ConnectRole | null>(null)
// `?client=` is an opening instruction (house rule), checked against the list once it exists.
const harnessPick = ref<string[]>(typeof route.query.client === 'string' && route.query.client ? [route.query.client] : [])
/** null = follow the role. */
const workflowPick = ref<ConnectWorkflow[] | null>(null)
const workflows = computed<ConnectWorkflow[]>({
  get: () => workflowPick.value ?? (role.value ? workflowsFor(role.value) : ['ask']),
  set: (v) => (workflowPick.value = v),
})
const keyMode = ref<'new' | 'existing'>('new')
/** How a client that can sign in will (#1371): the browser unless the person picks a key. */
const signIn = ref<'oauth' | 'key'>('oauth')
// A CLI callback is an opening instruction. Never retarget a key after the page opens.
const cliCallback = cliCallbackOf(route.query)
const cliWorkspace = cliCallback && typeof route.query.workspace === 'string' ? route.query.workspace : null
const invalidWorkspace = cliCallback && 'workspace' in route.query && !cliWorkspace
const cliHandoff = ref<'waiting' | 'sent' | 'failed'>('waiting')
const created = ref<{ key: ApiKeyInfo; apiKey: string } | null>(null)
async function onCreated(value: { key: ApiKeyInfo; apiKey: string }) {
  created.value = value
  if (!cliCallback) return
  const sent = value.key.workspaceId === cliWorkspace && (await sendKeyToCli(cliCallback, value.apiKey))
  cliHandoff.value = sent ? 'sent' : 'failed'
}
const skillFormat = ref<'single' | 'stack'>('single')
const kit = ref<'yes' | 'no'>('yes')

/* -------------------------------------------------------------- the machine */

const ssr = import.meta.env.SSR ? useSSRContext<{ platform?: string | null; userAgent?: string | null }>() : null
const osDetected = detectOs(
  ssr ? { userAgentDataPlatform: ssr?.platform ?? null, userAgent: ssr?.userAgent ?? null } : browserOsHints(),
)
const osPick = ref<Os | null>(null)
const os = computed<Os>({ get: () => osPick.value ?? osDetected, set: (v) => (osPick.value = v) })
const osOptions = computed(() =>
  CONNECT_OSES.map((v) => ({ value: v, label: t(`connect.wizard.harness.os.${v}`) })),
)

/* ---------------------------------------------------------------- the tools */

const clients = computed(() =>
  connection.value
    ? mcpClients({
        url: connection.value.url,
        serverName: connection.value.serverName,
        auth: auth.value,
        key: fresh.value?.apiKey ?? null,
        signIn: offersSignIn.value ? signIn.value : 'key',
        anyClientName: t('connect.wizard.client.anyName'),
      })
    : [],
)
/** The generic entry is a manual snippet, not a harness the CLI installs. */
const selectable = computed(() => clients.value.filter((c) => c.id !== 'http'))
const selectedIds = computed(() => harnessPick.value.filter((id) => selectable.value.some((c) => c.id === id)))
const selectedClients = computed(() => selectedIds.value.map((id) => selectable.value.find((c) => c.id === id)!).filter(Boolean))
const harnessModel = computed({ get: () => selectedIds.value, set: (v: string[]) => (harnessPick.value = v) })
const names = computed(() => selectedClients.value.map((c) => c.name).join(', '))

/** The key step asks how to sign in: the server offers it and one chosen tool's docs describe it. */
const canSignIn = computed(() => offersSignIn.value && selectedClients.value.some((c) => !!c.signIn))
/** A chosen tool that cannot sign in through the browser (or the key mode) needs a key. */
const needsKey = computed(() => auth.value && selectedClients.value.some((c) => !c.oauth))
/** No tool needs a key: the CLI gets its own through the browser handshake. */
const browserAuth = computed(() => auth.value && !needsKey.value)
/** The key step is "Sign-in" when it asks how to sign in. */
const stepLabel = (s: ConnectStep) => (s === 'key' && canSignIn.value ? t('connect.wizard.steps.signIn') : t(`connect.wizard.steps.${s}`))

/* --------------------------------------------------------------- the reach */

const knowledge = ref<KnowledgeScope>('all')
const workspaceId = ref<string | null>(cliWorkspace)
const projectId = ref<string | null>(null)
const pinnedWorkspaceId = computed(() => (knowledge.value === 'all' ? null : workspaceId.value))
const workspaceName = computed(() => workspaces.items.find((w) => w.workspaceId === workspaceId.value)?.name ?? null)

/* --------------------------------------------------------------- the scopes */

const scopePicks = ref<Partial<Record<ComponentPart, HarnessScope>>>({})
const scopes = computed(
  () =>
    Object.fromEntries(
      COMPONENT_PARTS.map((part) => [part, resolveComponentScope(part, scopePicks.value[part], selectedIds.value, os.value)]),
    ) as Record<ComponentPart, HarnessScope | null>,
)
function pickScope(part: ComponentPart, scope: HarnessScope) {
  scopePicks.value = { ...scopePicks.value, [part]: scope }
}

/* ----------------------------------------------------------------- the key */

// The CLI can suggest the scope required by its hooks. The user reviews it before minting.
const cliScope = cliCallback ? route.query.scope : null
const keyScopePick = ref<ApiKeyScope | null>(cliScope === 'capture' || cliScope === 'write' ? cliScope : null)
const keyScope = computed<ApiKeyScope>({
  get: () => keyScopePick.value ?? scopeFor(workflows.value),
  set: (v) => (keyScopePick.value = v),
})
const keyLimited = ref(false)
// Going back must never substitute a key with a different pin or scope.
const fresh = computed(() => {
  const value = created.value
  if (!value || keyMode.value !== 'new') return null
  return value.key.workspaceId === pinnedWorkspaceId.value && value.key.scope === keyScope.value ? value : null
})

/* -------------------------------------------------------------- the memory */

const memoryPick = ref<MemoryHookMode | null>(null)
const bankId = ref('default')
const memoryKey = computed(() => needsKey.value ? fresh.value?.key ?? null : null)
const canRetain = usePermission('workspace:contribute', pinnedWorkspaceId)
// Read the selected workspace as the signed-in person. Probing a newly minted key would mark it used.
const bankList = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/memory/banks', { query: { workspaceId: pinnedWorkspaceId.value ?? '' } }),
  enabled: !!pinnedWorkspaceId.value && !cliCallback,
  retry: false,
})))
const banks = computed(() => bankList.data.value?.banks ?? [])
function memoryBlock(mode: MemoryHookMode): MemoryRefusal | null {
  return memoryRefusal({
    harnessIds: selectedIds.value,
    knowledge: knowledge.value,
    key: auth.value ? memoryKey.value : { scope: 'write', toolsets: null },
    available: bankList.isPending.value ? null : bankList.isSuccess.value,
    canRetain: canRetain.value,
    hasBank: banks.value.some((b) => b.bankId === bankId.value),
  }, mode)
}
const memoryMode = computed<MemoryHookMode>({
  get: () => {
    const mode = memoryPick.value ?? 'nudge'
    return memoryBlock(mode) ? 'off' : mode
  },
  set: (v) => (memoryPick.value = v),
})
const memoryNote = computed(() => {
  const reason = memoryBlock('auto')
  return reason ? t(`connect.wizard.preferences.memory.reasons.${reason}`) : undefined
})
const memoryOptions = computed(() =>
  MEMORY_HOOK_MODES.map((m) => {
    const blocked = memoryBlock(m)
    return {
      value: m,
      label: t(`connect.wizard.preferences.memory.modes.${m}.label`),
      hint: blocked ? undefined : t(`connect.wizard.preferences.memory.modes.${m}.hint`),
      disabled: !!blocked,
    }
  }),
)

watch(pinnedWorkspaceId, () => {
  if (memoryPick.value === 'auto') memoryPick.value = null
  bankId.value = 'default'
})
const bankOptions = computed(() => {
  const list = [{ value: 'default', label: t('connect.wizard.preferences.memory.bankDefault') }]
  for (const b of banks.value) {
    if (b.bankId === 'default') continue
    list.push({ value: b.bankId, label: b.name && b.name !== b.bankId ? `${b.name} (${b.bankId})` : b.bankId })
  }
  return list
})
watch(bankOptions, (opts) => {
  if (!opts.some((o) => o.value === bankId.value)) {
    if (memoryPick.value === 'auto') memoryPick.value = null
    bankId.value = 'default'
  }
})

/* --------------------------------------------------------------- the setup */

/** A skill directory the server can install the stack into (the claude and agents dirs); others take one SKILL.md. */
const stackable = computed(
  () =>
    !!connection.value &&
    selectedClients.value.some((c) => !!c.skillDir && !!skillStackInstallCommand(connection.value!.url, c.skillDir, false)),
)
const hasKit = computed(() => selectedClients.value.some((c) => !!c.captureKit))
const offerKit = computed(() =>
  hasKit.value &&
  !!scopes.value.hooks &&
  workflows.value.includes('capture') &&
  !(needsKey.value && keyMode.value === 'new' && keyScope.value === 'read'),
)
const wantsKit = computed(() => offerKit.value && kit.value === 'yes')

/* ------------------------------------------------------------- the command */

const commandBase = computed<Omit<CliCommandInput, 'packageManager'>>(() => ({
  url: connection.value ? deploymentUrlOf(connection.value.url) : '',
  harnesses: selectedIds.value,
  os: os.value,
  knowledge: knowledge.value,
  workspaceId: knowledge.value === 'all' ? null : workspaceId.value,
  projectId: knowledge.value === 'project' ? projectId.value : null,
  mcp: scopes.value.mcp,
  hooks: scopes.value.hooks,
  skills: scopes.value.skills,
  skill: stackable.value ? skillFormat.value : null,
  kit: hasKit.value ? wantsKit.value : null,
  memory: memoryMode.value,
  bank: memoryMode.value === 'off' ? null : bankId.value,
  browserAuth: browserAuth.value,
  signIn: auth.value ? (canSignIn.value ? signIn.value : 'key') : null,
}))
const previewCommand = computed(() =>
  connection.value && selectedIds.value.length ? cliInitCommand({ ...commandBase.value, packageManager: 'npx' }) : null,
)
const envLine = computed(() => (auth.value && !browserAuth.value ? cliEnvLine(os.value, fresh.value?.apiKey ?? null) : null))

/* ---------------------------------------------------------------- setup key */

/**
 * With no key in the shell, the curl fallback still needs a credential, so
 * opening the fallback mints an hour-long installer key (#1371).
 */
const setupKey = ref<{ key: ApiKeyInfo; apiKey: string; for: string } | null>(null)
const setupFor = computed(() => browserAuth.value ? `${selectedIds.value.join(',')}:${scopeFor(workflows.value)}` : null)
const mintingFor = ref<string | null>(null)
async function mintSetupKey() {
  const forWhat = setupFor.value
  if (!forWhat || setupKey.value?.for === forWhat || mintingFor.value === forWhat) return
  mintingFor.value = forWhat
  const res = await api.post('/v1/me/api-keys', {
    body: { name: t('connect.wizard.signIn.installName', { client: names.value || 'AI' }), scope: scopeFor(workflows.value), install: true },
  }).catch(() => null)
  if (mintingFor.value === forWhat) mintingFor.value = null
  if (res && setupFor.value === forWhat) setupKey.value = { key: res.key, apiKey: res.apiKey, for: forWhat }
}
const installKey = computed(() => {
  if (needsKey.value) return fresh.value
  return setupKey.value?.for === setupFor.value ? setupKey.value : null
})

/* -------------------------------------------------------------------- steps */

// The key step stays whenever the server takes keys: it is where the sign-in choice is made.
const steps = computed(() => stepsFor({ needsKey: auth.value }))
const index = ref(0)
const step = computed<ConnectStep>(() => steps.value[Math.min(index.value, steps.value.length - 1)]!)

function ok(s: ConnectStep): boolean {
  if (s === 'role') return !!role.value
  if (s === 'harness') return selectedIds.value.length > 0
  if (s === 'workflow') return workflows.value.length > 0
  if (s === 'knowledge') return knowledge.value === 'all' || (!!workspaceId.value && (knowledge.value !== 'project' || !!projectId.value))
  if (s === 'key') return !needsKey.value || !!fresh.value || keyMode.value === 'existing'
  return true
}
// Defaults make a step valid before it has been seen. Only revisit steps already reached.
const furthest = ref(0)
const reachable = (i: number) => i <= furthest.value && steps.value.slice(0, i).every(ok)
const blocked = computed(() => {
  if (ok(step.value)) return null
  if (step.value === 'harness') return t('connect.wizard.harness.blocked')
  if (step.value === 'workflow') return t('connect.wizard.workflow.none')
  if (step.value === 'knowledge') return t(knowledge.value === 'project' && workspaceId.value ? 'connect.wizard.knowledge.needsProject' : 'connect.wizard.knowledge.needsWorkspace')
  if (step.value === 'key') return t('connect.wizard.key.createFirst')
  return null
})
const last = computed(() => index.value >= steps.value.length - 1)

function go(i: number) {
  if (i >= 0 && i < steps.value.length && reachable(i)) index.value = i
}
function next() {
  if (!ok(step.value)) return
  if (last.value) return close()
  furthest.value = Math.max(furthest.value, index.value + 1)
  go(index.value + 1)
}
/** Enter on a choice moves on, as it would submit a one-question form — except inside the key form, which submits itself. */
function onEnter(e: KeyboardEvent) {
  const el = e.target as HTMLInputElement
  if ((el.type === 'radio' || el.type === 'checkbox') && !el.closest('form')) {
    e.preventDefault()
    next()
  }
}

// Each step replaces the last: focus its heading so a screen reader hears where it is.
const heading = ref<HTMLElement | null>(null)
const paneOpen = ref(false)
watch(step, () => {
  void nextTick(() => heading.value?.focus({ preventScroll: true }))
  main.value?.scrollTo({ top: 0 })
})
const main = ref<HTMLElement | null>(null)

/**
 * The config pane is a live preview while the answers are being given. From
 * Configure on, the command is the step itself, in the question column, so
 * the pane steps aside rather than repeat it.
 */
const showPane = computed(() => steps.value.indexOf(step.value) < steps.value.indexOf('configure'))

// The tab names the step (WCAG 2.4.2); the shell, which normally does this, is not mounted here.
watch(
  [step, () => t('connect.wizard.title')],
  ([now, title]) => {
    if (typeof document !== 'undefined') document.title = `${cliCallback ? t('connect.wizard.cli.title') : stepLabel(now)} · ${title} · Knowledge`
  },
  { immediate: true },
)

/**
 * Leaving drops a key minted here (only its hash is stored), so ask first
 * unless the person already reached the end. Esc takes the same way out.
 */
async function close() {
  const ask = created.value && step.value !== 'verify' && cliHandoff.value !== 'sent'
  if (ask && !(await confirm({ title: t('connect.wizard.leave.title'), description: t('connect.wizard.leave.body'), action: t('connect.wizard.leave.action') })))
    return
  void router.push(ownPath(route.query.next, '/settings/ai/connect'))
}
function onEscape(e: KeyboardEvent) {
  if (e.key === 'Escape' && !e.defaultPrevented) void close()
}
onMounted(() => window.addEventListener('keydown', onEscape))
onBeforeUnmount(() => window.removeEventListener('keydown', onEscape))

/* ---------------------------------------------------------------- the words */

const titles = computed<Record<ConnectStep, string>>(() => ({
  role: t('connect.wizard.role.title'),
  harness: t('connect.wizard.harness.title'),
  workflow: t('connect.wizard.workflow.title'),
  knowledge: t('connect.wizard.knowledge.title'),
  key: canSignIn.value ? t('connect.wizard.signIn.title', { client: names.value }) : t('connect.wizard.key.title'),
  scopes: t('connect.wizard.scopes.title'),
  preferences: t('connect.wizard.preferences.title'),
  configure: t('connect.wizard.configure.title'),
  skill: t('connect.wizard.skill.title', { client: names.value }),
  verify: t('connect.wizard.verify.title'),
}))

const roleOptions = computed(() =>
  CONNECT_ROLES.map((r) => ({ value: r, label: t(`connect.wizard.role.options.${r}.label`), hint: t(`connect.wizard.role.options.${r}.hint`) })),
)
const workflowOptions = computed(() =>
  CONNECT_WORKFLOWS.map((w) => ({
    value: w,
    label: t(`connect.wizard.workflow.options.${w}.label`),
    hint: t(`connect.wizard.workflow.options.${w}.hint`),
  })),
)
const skillOptions = computed(() =>
  (['single', 'stack'] as const).map((v) => ({
    value: v,
    label: t(`connect.wizard.preferences.skill.${v}.label`),
    hint: t(`connect.wizard.preferences.skill.${v}.hint`),
  })),
)
const signInOptions = computed(() =>
  (['oauth', 'key'] as const).map((v) => ({
    value: v,
    label: t(`connect.wizard.signIn.${v}.label`),
    hint: t(`connect.wizard.signIn.${v}.hint`, { client: names.value }),
  })),
)
const kitOptions = computed(() =>
  (['yes', 'no'] as const).map((v) => ({
    value: v,
    label: t(`connect.wizard.preferences.kit.${v}.label`),
    hint: t(`connect.wizard.preferences.kit.${v}.hint`),
  })),
)

const scopeWord = (scope: HarnessScope | null) => t(scope ? `connect.wizard.scopes.scope.${scope}.label` : 'connect.wizard.scopes.scope.none')

/** What each answered step says in the rail. */
const answers = computed<Partial<Record<ConnectStep, string>>>(() => ({
  role: role.value ? t(`connect.wizard.role.options.${role.value}.label`) : undefined,
  harness: names.value || undefined,
  workflow: workflows.value.map((w) => t(`connect.wizard.workflow.options.${w}.label`)).join(', '),
  knowledge: [t(`connect.wizard.knowledge.options.${knowledge.value}.label`), knowledge.value === 'all' ? null : workspaceName.value]
    .filter(Boolean)
    .join(' · '),
  key: !needsKey.value
    ? t('connect.wizard.signIn.oauth.label')
    : (fresh.value?.key.name ?? (keyMode.value === 'existing' ? t('connect.wizard.key.have') : undefined)),
  scopes: t('connect.wizard.answers.scopes', {
    mcp: scopeWord(scopes.value.mcp),
    hooks: scopeWord(scopes.value.hooks),
    skills: scopeWord(scopes.value.skills),
  }),
  preferences: [
    stackable.value ? t(`connect.wizard.preferences.skill.${skillFormat.value}.label`) : null,
    t(`connect.wizard.preferences.memory.modes.${memoryMode.value}.label`),
  ]
    .filter(Boolean)
    .join(' · '),
}))

type HelpItem = { q: string; a: string }
function helpAt(key: string): HelpItem[] {
  const raw = tm(key) as unknown
  return Array.isArray(raw) ? (raw as { q: unknown; a: unknown }[]).map((i) => ({ q: rt(i.q as string), a: rt(i.a as string) })) : []
}
/** On a question, help is "not sure?"; once something is installed, it is "not working?". */
const helpTitle = computed(() =>
  ['role', 'harness', 'workflow', 'knowledge', 'scopes', 'preferences'].includes(step.value) ? t('connect.wizard.help.unsure') : t('connect.wizard.help.title'),
)
const help = computed(() => [
  ...helpAt(`connect.wizard.help.${step.value}`),
  ...(step.value === 'configure' || step.value === 'skill'
    ? selectedClients.value.flatMap((c) => helpAt(`connect.wizard.clientHelp.${c.note}`))
    : []),
])

const check = computed(() => {
  const http = clients.value.find((c) => c.id === 'http')?.config.code ?? ''
  const exported = needsKey.value ? `export ${KEY_ENV}=${fresh.value?.apiKey ?? '<your-api-key>'}\n` : ''
  return exported + http
})
const verifySignIn = computed(() => {
  if (needsKey.value) return null
  const oauth = selectedClients.value.find((c) => c.oauth)
  return oauth ? (oauth.signIn?.command ?? '') : null
})
</script>

<template>
  <header class="flex h-14 shrink-0 items-center gap-3 border-b px-4 lg:px-6">
    <h1 class="sr-only min-w-0 truncate font-display text-base font-semibold tracking-tight lg:not-sr-only">{{ t('connect.wizard.title') }}</h1>
    <!-- The rail's job below lg: where you are, and a way back to an answered step. -->
    <label v-if="!loading && connection && !cliCallback" class="relative ml-auto flex min-w-0 items-center lg:hidden">
      <span class="sr-only">{{ t('connect.wizard.stepsLabel') }}</span>
      <select
        class="h-9 max-w-[12rem] appearance-none rounded-md border bg-transparent pr-7 pl-2.5 text-base outline-none focus-visible:ring-3 focus-visible:ring-ring"
        :value="index"
        @change="go(Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="(s, i) in steps" :key="s" :value="i" :disabled="!reachable(i)">
          {{ i + 1 }}. {{ stepLabel(s) }}
        </option>
      </select>
      <ChevronDown class="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" aria-hidden="true" />
    </label>
    <Button variant="ghost" size="icon" class="shrink-0 lg:ml-auto" :class="{ 'ml-auto': cliCallback }" :aria-label="t('connect.wizard.close')" @click="close">
      <X class="size-4" />
    </Button>
  </header>

  <div v-if="loading" class="grid flex-1 gap-6 p-6 lg:grid-cols-[14rem_minmax(0,1fr)_minmax(19rem,26rem)]">
    <Skeleton class="hidden h-72 rounded-lg lg:block" />
    <Skeleton class="h-96 rounded-xl" />
    <Skeleton class="h-96 rounded-xl" />
  </div>

  <p v-else-if="!connection" class="m-auto px-4 text-sm text-muted-foreground">{{ t('connect.loadFailed') }}</p>

  <!-- The terminal already has the install answers. Only authorize the CLI here. -->
  <main v-else-if="cliCallback" class="min-h-0 flex-1 overflow-y-auto">
    <div class="mx-auto grid max-w-2xl gap-5 px-4 py-6 lg:py-10">
      <h2 class="font-display text-xl font-semibold">{{ t('connect.wizard.cli.title') }}</h2>
      <p v-if="!auth" class="text-sm" role="status">{{ t('connect.wizard.cli.noAuth') }}</p>
      <Skeleton v-else-if="cliWorkspace && !workspaces.loaded" class="h-48" />
      <p v-else-if="invalidWorkspace || (cliWorkspace && !workspaceName)" class="text-sm text-destructive" role="alert">{{ t('connect.wizard.cli.noWorkspace') }}</p>
      <template v-else>
        <p role="status" class="kn-measure text-sm text-muted-foreground">{{ t(`connect.wizard.cli.${cliHandoff}`) }}</p>
        <KeyStep
          v-if="cliHandoff !== 'sent'"
          v-model:mode="keyMode"
          v-model:scope="keyScope"
          v-model:limit="keyLimited"
          cli
          :scope-suggested="false"
          :default-name="t('connect.wizard.key.defaultName', { client: 'Knowledge CLI' })"
          :suggested-toolsets="[]"
          :fresh="created"
          :workspace-id="cliWorkspace"
          :workspace-name="workspaceName"
          @created="onCreated"
        />
      </template>
    </div>
  </main>

  <div
    v-else
    class="min-h-0 flex-1 overflow-y-auto lg:grid lg:overflow-hidden"
    :class="showPane ? 'lg:grid-cols-[14rem_minmax(0,1fr)_minmax(19rem,26rem)]' : 'lg:grid-cols-[14rem_minmax(0,1fr)]'"
  >
    <!-- The steps ---------------------------------------------------------- -->
    <nav :aria-label="t('connect.wizard.stepsLabel')" class="hidden overflow-y-auto border-r bg-sidebar px-3 py-6 lg:block">
      <ol class="grid gap-0.5">
        <li v-for="(s, i) in steps" :key="s" class="min-w-0">
          <button
            type="button"
            class="flex w-full min-w-0 items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-default"
            :class="i === index ? 'bg-primary/10 text-primary' : reachable(i) ? 'hover:bg-sidebar-accent' : 'text-muted-foreground/60'"
            :aria-current="i === index ? 'step' : undefined"
            :disabled="!reachable(i)"
            @click="go(i)"
          >
            <span class="kn-step mt-px" :class="{ 'kn-step-done': i < index && ok(s) }">
              <Check v-if="i < index && ok(s)" class="size-3" aria-hidden="true" />
              <template v-else>{{ i + 1 }}</template>
            </span>
            <span class="min-w-0">
              <span class="block text-ui font-medium">{{ stepLabel(s) }}</span>
              <span v-if="i < index && answers[s]" class="block truncate text-caption text-muted-foreground">{{ answers[s] }}</span>
            </span>
          </button>
        </li>
      </ol>
    </nav>

    <!-- The question ------------------------------------------------------- -->
    <main ref="main" class="min-w-0 px-4 pt-6 lg:overflow-y-auto lg:px-10 lg:pt-10" @keydown.enter="onEnter">
      <div class="grid gap-6">
        <header class="grid gap-1.5">
          <p class="text-caption text-muted-foreground lg:hidden">{{ t('connect.wizard.stepOf', { n: index + 1, m: steps.length }) }}</p>
          <h2 ref="heading" tabindex="-1" class="font-display text-xl font-semibold tracking-tight outline-none">{{ titles[step] }}</h2>
          <p v-if="step === 'role'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.role.hint') }}</p>
          <p v-else-if="step === 'harness'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.harness.hint') }}</p>
          <p v-else-if="step === 'workflow'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.workflow.hint') }}</p>
          <p v-else-if="step === 'knowledge'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.knowledge.hint') }}</p>
          <p v-else-if="step === 'key'" class="kn-measure text-sm text-muted-foreground">
            {{ canSignIn ? t('connect.wizard.signIn.hint', { client: names }) : t('connect.wizard.key.hint') }}
          </p>
          <p v-else-if="step === 'scopes'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.scopes.hint') }}</p>
          <p v-else-if="step === 'configure'" class="kn-measure text-sm text-muted-foreground">{{ t('connect.wizard.configure.hint') }}</p>
        </header>

        <div v-show="step === 'role'">
          <ChoiceCards v-model="role" name="kn-wiz-role" quiet-legend :legend="t('connect.wizard.steps.role')" :options="roleOptions" />
        </div>
        <div v-show="step === 'harness'" class="grid gap-6">
          <ClientCards v-model="harnessModel" :clients="selectable" :os="os" :legend="t('connect.wizard.harness.legend')" />
          <ChoiceCards
            v-model="os"
            name="kn-wiz-os"
            compact
            :legend="t('connect.wizard.harness.osLegend')"
            :note="os === osDetected ? t('connect.wizard.harness.osDetected') : undefined"
            :options="osOptions"
          />
        </div>
        <div v-show="step === 'workflow'">
          <ChoiceCards
            v-model="workflows"
            name="kn-wiz-workflow"
            quiet-legend
            multiple
            :legend="t('connect.wizard.steps.workflow')"
            :note="needsKey && workflows.length ? t('connect.wizard.workflow.needs', { scope: t(`connect.keys.scopes.${scopeFor(workflows)}`) }) : undefined"
            :options="workflowOptions"
          />
        </div>
        <div v-show="step === 'knowledge'">
          <KnowledgeStep
            v-model:knowledge="knowledge"
            v-model:workspace="workspaceId"
            v-model:project="projectId"
            :legend="t('connect.wizard.knowledge.legend')"
          />
        </div>
        <div v-if="canSignIn" v-show="step === 'key'">
          <ChoiceCards v-model="signIn" name="kn-wiz-sign-in" quiet-legend :legend="stepLabel('key')" :options="signInOptions" />
          <p v-if="!needsKey" class="kn-measure mt-4 text-xs text-muted-foreground">{{ t('connect.wizard.signIn.browserNote') }}</p>
        </div>
        <div v-if="needsKey" v-show="step === 'key'">
          <KeyStep
            v-model:mode="keyMode"
            v-model:scope="keyScope"
            v-model:limit="keyLimited"
            :scope-suggested="keyScopePick === null"
            :default-name="t('connect.wizard.key.defaultName', { client: names || 'AI' })"
            :suggested-toolsets="toolsetsFor(workflows)"
            :fresh="fresh"
            :workspace-id="pinnedWorkspaceId"
            :workspace-name="pinnedWorkspaceId ? workspaceName : null"
            @created="onCreated"
          />
        </div>
        <div v-show="step === 'scopes'">
          <ScopeStep :clients="selectedClients" :os="os" :scopes="scopes" @pick="pickScope" />
        </div>
        <div v-show="step === 'preferences'" class="grid gap-6">
          <ChoiceCards v-if="stackable" v-model="skillFormat" name="kn-wiz-skill" :legend="t('connect.wizard.preferences.skill.legend')" :options="skillOptions" />
          <ChoiceCards v-if="offerKit" v-model="kit" name="kn-wiz-kit" :legend="t('connect.wizard.preferences.kit.legend')" :options="kitOptions" />
          <div class="grid gap-2">
            <ChoiceCards
              v-model="memoryMode"
              name="kn-wiz-memory"
              :legend="t('connect.wizard.preferences.memory.legend')"
              :note="memoryNote"
              :options="memoryOptions"
            />
            <div v-if="!memoryBlock('nudge') && pinnedWorkspaceId" class="flex min-w-0 flex-col gap-1.5">
              <Label for="kn-wiz-bank" class="text-xs">{{ t('connect.wizard.preferences.memory.bankLegend') }}</Label>
              <Select v-model="bankId">
                <SelectTrigger id="kn-wiz-bank" class="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="b in bankOptions" :key="b.value" :value="b.value">{{ b.label }}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <div v-if="step === 'configure'">
          <CommandStep
            :input="commandBase"
            :url="connection.url"
            :clients="selectedClients"
            :api-key="needsKey ? fresh?.apiKey ?? null : null"
            :auth="auth"
            :install-key="installKey?.apiKey ?? null"
            :minting="!!mintingFor"
            :needs-key="needsKey"
            @fallback="mintSetupKey"
          />
        </div>
        <div v-if="selectedClients.length && step === 'skill'">
          <SkillStep
            :url="connection.url"
            :clients="selectedClients"
            :auth="auth"
            :api-key="installKey?.apiKey ?? null"
            :key-scope="installKey?.key.scope ?? null"
            :format="skillFormat"
            :kit="wantsKit"
            :ticket="workflows.includes('code')"
          />
        </div>
        <div v-if="step === 'verify'">
          <VerifyPanel
            :needs-key="needsKey"
            :sign-in="verifySignIn"
            :client-name="names"
            :key-id="needsKey ? fresh?.key.id ?? null : null"
            :api-key="needsKey ? fresh?.apiKey ?? null : null"
            :since="since"
            :check="check"
            :session-tools="connection.tools.length"
          />
        </div>

        <StepHelp :key="step" :title="helpTitle" :items="help" />

        <!-- Pinned to the bottom of whatever scrolls, so a long step never hides its way on. -->
        <footer
          class="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center gap-3 border-t bg-background/90 px-4 py-3 backdrop-blur lg:-mx-10 lg:px-10 lg:py-4"
        >
          <Button v-if="index > 0" variant="ghost" class="gap-1.5" @click="go(index - 1)">
            <ArrowLeft class="size-4" />{{ t('connect.wizard.back') }}
          </Button>
          <Button class="ml-auto gap-1.5" :disabled="!ok(step)" @click="next">
            {{ last ? t('connect.wizard.done') : t('connect.wizard.continue') }}
            <ArrowRight v-if="!last" class="size-4" />
          </Button>
          <p v-if="blocked" class="w-full text-right text-caption text-muted-foreground">{{ blocked }}</p>
        </footer>
      </div>
    </main>

    <!-- The command -------------------------------------------------------- -->
    <aside v-if="showPane" class="min-w-0 border-t bg-sidebar px-4 py-6 lg:overflow-y-auto lg:border-t-0 lg:border-l lg:px-8 lg:py-10" :aria-label="t('connect.wizard.pane.title')">
      <h2 class="hidden font-display text-sm font-semibold tracking-tight lg:block">{{ t('connect.wizard.pane.title') }}</h2>
      <button
        type="button"
        class="flex w-full items-center justify-between gap-2 rounded-md text-left text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring lg:hidden"
        :aria-expanded="paneOpen"
        @click="paneOpen = !paneOpen"
      >
        <span class="font-display font-semibold tracking-tight">{{ t('connect.wizard.pane.title') }}</span>
        <ChevronDown class="size-4 text-muted-foreground transition-transform motion-reduce:transition-none" :class="paneOpen ? 'rotate-180' : ''" aria-hidden="true" />
      </button>
      <div class="mt-4" :class="paneOpen ? 'block' : 'hidden lg:block'">
        <ConfigPane :url="connection.url" :command="previewCommand" :env="envLine" :secret="!!fresh?.apiKey && !browserAuth" />
      </div>
    </aside>
  </div>
</template>

<style scoped>
.kn-step {
  display: inline-grid;
  flex-shrink: 0;
  place-items: center;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 9999px;
  border: 1px solid var(--border);
  font-size: var(--kn-text-micro);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
[aria-current='step'] .kn-step {
  border-color: transparent;
  background: var(--primary);
  color: var(--primary-foreground);
}
.kn-step-done {
  border-color: transparent;
  background: color-mix(in oklab, var(--primary) 12%, transparent);
  color: var(--primary);
}
</style>
