<script setup lang="ts">
/**
 * The wizard's command step (#1782): the primary output is the `knowledge
 * init` command, one package manager at a time (npx, pnpm dlx, yarn dlx,
 * bunx) with the OS's own environment line. The key is never an argument. The
 * existing curl script stays as the no-Node fallback, and each chosen tool's
 * config file is shown so nothing is a surprise.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, ExternalLink } from 'lucide-vue-next'
import { Collapse } from '@knowledge/ui/collapse'
import { codeSpans } from '../../model/code-spans'
import {
  CopyBlock,
  KEY_ENV,
  PACKAGE_MANAGERS,
  cliEnvLine,
  cliInitCommand,
  hasProjectConfig,
  setupInstallCommand,
  type CliCommandInput,
  type McpClientGuide,
  type PackageManager,
} from '@/entities/access'

const props = defineProps<{
  /** The answers the command is built from (the page builds it live for the pane too). */
  input: Omit<CliCommandInput, 'packageManager'>
  /** The MCP endpoint (`…/v1/mcp`), for the curl fallback. */
  url: string
  clients: McpClientGuide[]
  /** The key minted in this wizard, when there is one. */
  apiKey: string | null
  /** The server takes API keys. */
  auth: boolean
  /** The credential the curl fallback carries: the fresh key, else the setup key. */
  installKey: string | null
  minting: boolean
  needsKey: boolean
}>()
const emit = defineEmits<{ fallback: [] }>()
const { t, te } = useI18n()

const PM_LABEL: Record<PackageManager, string> = { npx: 'npx', pnpm: 'pnpm dlx', yarn: 'yarn dlx', bun: 'bunx' }

const pm = ref<PackageManager>('npx')
const commands = computed(() => PACKAGE_MANAGERS.map((id) => ({ id, command: cliInitCommand({ ...props.input, packageManager: id }) })))
const env = computed(() => (props.input.browserAuth || !props.auth ? null : cliEnvLine(props.input.os, props.apiKey)))
const snippet = computed(() => {
  const command = commands.value.find((c) => c.id === pm.value)?.command ?? ''
  return env.value ? `${env.value}\n${command}` : command
})

/* ---------------------------------------------------------------- fallback */

const fallbackOpen = ref(false)
function toggleFallback() {
  fallbackOpen.value = !fallbackOpen.value
  if (fallbackOpen.value) emit('fallback')
}
const fallbackEnv = computed(() => `export ${KEY_ENV}=${props.installKey ?? '<your-api-key>'}`)
function fallbackFor(client: McpClientGuide): string {
  const opts: { single?: boolean; kit?: boolean; project?: boolean; oauth?: boolean } = {
    single: props.input.skill === 'single',
    project: props.input.mcp === 'project' && hasProjectConfig(client),
    oauth: !!client.oauth,
  }
  if (props.input.kit === false && client.captureKit) opts.kit = false
  const command = setupInstallCommand(props.url, client.id, props.auth, opts)
  return props.auth ? `${fallbackEnv.value}\n${command}` : command
}

/* ------------------------------------------------------- the client's files */

interface ClientBlock {
  id: string
  label: string
  code: string
  secret?: boolean
}
function blocks(client: McpClientGuide): ClientBlock[] {
  const out: ClientBlock[] = []
  if (client.command) out.push({ id: 'command', label: t('connect.clients.step.command'), code: client.command })
  out.push({ id: 'file', label: client.config.path, code: client.config.code, secret: !client.usesEnv && !!props.apiKey })
  // Browser sign-in (#1371): the tool's own step, after the config it reads.
  if (client.oauth && client.signIn?.command) {
    out.push({ id: 'sign-in', label: t('connect.wizard.signIn.command', { client: client.name }), code: client.signIn.command })
  }
  return out
}
function noteOf(client: McpClientGuide): string {
  if (client.oauth && te(`connect.clients.oauthNotes.${client.note}`)) return t(`connect.clients.oauthNotes.${client.note}`)
  return t(`connect.clients.notes.${client.note}`)
}
function placeholder(client: McpClientGuide): boolean {
  return props.needsKey && !client.usesEnv && client.id !== 'vscode' && !props.apiKey
}
</script>

<template>
  <div class="grid min-w-0 gap-5">
    <div class="grid min-w-0 gap-2">
      <div role="tablist" :aria-label="t('connect.wizard.command.packageManager')" class="flex flex-wrap gap-1 border-b pb-1">
        <button
          v-for="c in commands"
          :key="c.id"
          type="button"
          role="tab"
          :aria-selected="pm === c.id"
          class="-mb-px rounded-t-md border-b-2 px-2.5 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring"
          :class="pm === c.id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
          @click="pm = c.id"
        >
          {{ PM_LABEL[c.id] }}
        </button>
      </div>
      <CopyBlock :code="snippet" :label="t('connect.wizard.command.label')" :secret="!input.browserAuth && !!apiKey" wrap />
      <p v-if="input.browserAuth" class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t('connect.wizard.command.browserAuth') }}</p>
      <p v-else-if="auth" class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t('connect.wizard.command.note') }}</p>
    </div>

    <div class="min-w-0">
      <button
        type="button"
        class="-mx-1 inline-flex min-h-6 items-center gap-1 rounded-md px-1 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring"
        :aria-expanded="fallbackOpen"
        @click="toggleFallback"
      >
        <ChevronRight class="size-3.5 transition-transform motion-reduce:transition-none" :class="fallbackOpen ? 'rotate-90' : ''" aria-hidden="true" />
        {{ t('connect.wizard.command.fallback.toggle') }}
      </button>
      <Collapse :open="fallbackOpen">
        <div class="grid min-w-0 gap-2 pt-2">
          <p class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t('connect.wizard.command.fallback.hint') }}</p>
          <p v-if="input.browserAuth && !installKey" role="status" class="text-xs text-muted-foreground">
            {{ t(minting ? 'connect.keys.creating' : 'connect.wizard.signIn.installFailed') }}
          </p>
          <template v-else>
            <CopyBlock
              v-for="c in clients"
              :key="c.id"
              :code="fallbackFor(c)"
              :label="t('connect.wizard.command.fallback.label', { client: c.name })"
              :secret="!!installKey"
              wrap
            />
          </template>
        </div>
      </Collapse>
    </div>

    <section class="grid min-w-0 gap-3 border-t pt-4">
      <h3 class="text-sm font-medium">{{ t('connect.wizard.command.configs') }}</h3>
      <template v-for="c in clients" :key="c.id">
        <div class="grid min-w-0 gap-2">
          <h4 class="text-xs font-medium text-muted-foreground">{{ c.name }}</h4>
          <div v-for="b in blocks(c)" :key="b.id" class="min-w-0">
            <CopyBlock :code="b.code" :label="b.label" :secret="b.secret" />
          </div>
          <p v-if="placeholder(c)" class="text-caption text-panel-warning-ink">{{ t('connect.clients.placeholder') }}</p>
          <p v-if="c.oauth && !c.signIn?.command" class="text-caption text-muted-foreground">{{ t('connect.wizard.signIn.auto', { client: c.name }) }}</p>
          <p class="text-caption text-muted-foreground">
            <template v-for="(span, i) in codeSpans(noteOf(c))" :key="i">
              <code v-if="span.code" class="font-mono">{{ span.text }}</code>
              <template v-else>{{ span.text }}</template>
            </template>
            <a :href="c.docs" target="_blank" rel="noopener noreferrer" class="ml-1 inline-flex items-center gap-0.5 text-primary underline underline-offset-2">
              {{ t('connect.clients.docs') }}<ExternalLink class="size-3" aria-hidden="true" />
            </a>
          </p>
        </div>
      </template>
    </section>
  </div>
</template>
