/**
 * The Connect AI wizard's decisions (#1225, #1782), pure so a spec can pin them.
 *
 * The person answers in their own terms (who they are, what the agent will
 * do, which tools and machine, how far the connection reaches); this turns
 * that into what the server and the CLI understand: a key scope, the toolsets
 * worth limiting a key to, which steps of the wizard apply, which client
 * scopes the chosen harnesses support, and the `knowledge init` command.
 * Every derived value is a default, so the wizard keeps an explicit override
 * (`null` = follow the answers) and a later answer never undoes one.
 */
import type { ApiKeyScope, McpToolset } from '@knowledge/contracts'
import { harnessOf, type HarnessScope, type Os, type UnsupportedReason } from '@knowledge/setup/harness'
import { resolveScopeTarget } from '@knowledge/setup/plan'

export type { HarnessScope, Os }

export const CONNECT_ROLES = ['developer', 'writer', 'reviewer', 'qa', 'explorer'] as const
export type ConnectRole = (typeof CONNECT_ROLES)[number]

export const CONNECT_WORKFLOWS = ['ask', 'code', 'author', 'review', 'capture', 'qa'] as const
export type ConnectWorkflow = (typeof CONNECT_WORKFLOWS)[number]

export const CONNECT_STEPS = ['role', 'harness', 'workflow', 'knowledge', 'key', 'scopes', 'preferences', 'configure', 'skill', 'verify'] as const
export type ConnectStep = (typeof CONNECT_STEPS)[number]

const ROLE_WORKFLOWS: Record<ConnectRole, ConnectWorkflow[]> = {
  developer: ['ask', 'code', 'capture'],
  writer: ['ask', 'author'],
  reviewer: ['ask', 'review'],
  qa: ['ask', 'qa'],
  explorer: ['ask'],
}

/** Besides `core`, which the server always adds to a list. */
const WORKFLOW_TOOLSETS: Record<ConnectWorkflow, McpToolset[]> = {
  ask: ['graph'],
  code: ['code', 'api-reference', 'graph'],
  author: ['authoring', 'quality', 'drafts'],
  review: ['review', 'quality', 'conflicts'],
  capture: ['captures'],
  qa: ['qa', 'api-reference'],
}

/** Workflows that write: opening a merge request, running a suite from the platform. */
const WRITES: ConnectWorkflow[] = ['author', 'review', 'qa']

export function workflowsFor(role: ConnectRole): ConnectWorkflow[] {
  return [...ROLE_WORKFLOWS[role]]
}

/** The narrowest scope that can do every chosen workflow. */
export function scopeFor(workflows: readonly ConnectWorkflow[]): ApiKeyScope {
  if (workflows.some((w) => WRITES.includes(w))) return 'write'
  return workflows.includes('capture') ? 'capture' : 'read'
}

/** The toolsets the chosen workflows use, in catalogue order of first mention. */
export function toolsetsFor(workflows: readonly ConnectWorkflow[]): McpToolset[] {
  return [...new Set(workflows.flatMap((w) => WORKFLOW_TOOLSETS[w]))]
}

/**
 * The steps that apply, in order. Only the key step depends on the server, so
 * the count never moves under the person while they answer.
 */
export function stepsFor({ needsKey }: { needsKey: boolean }): ConnectStep[] {
  return CONNECT_STEPS.filter((step) => step !== 'key' || needsKey)
}

/* ------------------------------------------------------------- the machine */

export const CONNECT_OSES: readonly Os[] = ['macos', 'linux', 'windows']

export interface OsHints {
  /** `Navigator.userAgentData.platform` (or a `sec-ch-ua-platform` header: the same values, quoted). */
  userAgentDataPlatform?: string | null
  /** `Navigator.platform`. */
  platform?: string | null
  userAgent?: string | null
}

const stripQuotes = (value?: string | null): string => (value ?? '').replace(/^"+|"+$/g, '')

/**
 * macOS, Linux or Windows from what the browser or the SSR request exposes.
 * Coarse on purpose (WSL reports Linux, a tablet may report macOS): the wizard
 * shows it as an editable choice.
 */
export function detectOs(hints: OsHints): Os {
  const uad = stripQuotes(hints.userAgentDataPlatform).toLowerCase()
  if (uad.includes('mac')) return 'macos'
  if (uad.includes('win')) return 'windows'
  if (uad) return 'linux'
  const platform = (hints.platform ?? '').toLowerCase()
  if (platform.startsWith('mac')) return 'macos'
  if (platform.startsWith('win')) return 'windows'
  if (platform) return 'linux'
  const ua = (hints.userAgent ?? '').toLowerCase()
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('mac os x') || ua.includes('macintosh') || ua.includes('mac_powerpc')) return 'macos'
  return 'linux'
}

/** What this browser exposes; empty under SSR or a test. */
export function browserOsHints(): OsHints {
  if (typeof navigator === 'undefined') return {}
  const uad = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
  return {
    userAgentDataPlatform: uad?.platform ?? null,
    platform: navigator.platform ?? null,
    userAgent: navigator.userAgent ?? null,
  }
}

/* --------------------------------------------------------------- harnesses */

/** Listed first in the multi-select; the rest of the client table sits under "More clients". */
export const PRIMARY_HARNESSES = ['claude-code', 'codex', 'antigravity'] as const

/** The harnesses the CLI installs memory hooks for (#1783). */
export const MEMORY_HOOK_HARNESSES = ['claude-code', 'antigravity', 'codex'] as const

/** The generic entry is a manual snippet, not something the CLI installs. */
export function splitHarnesses(ids: readonly string[]): { primary: string[]; more: string[] } {
  const primary = PRIMARY_HARNESSES.filter((id) => ids.includes(id))
  const more = ids.filter((id) => id !== 'http' && !(PRIMARY_HARNESSES as readonly string[]).includes(id))
  return { primary, more }
}

export type ScopeCoverage = 'both' | 'global' | 'project' | 'none'

/** What one harness supports on this OS, for the capability notes under its tile. */
export interface HarnessFacts {
  projectConfig: boolean
  skills: ScopeCoverage
  hooks: ScopeCoverage
  memoryHooks: boolean
}

export function harnessFacts(id: string, os: Os): HarnessFacts {
  const harness = harnessOf(id)
  if (!harness) return { projectConfig: false, skills: 'none', hooks: 'none', memoryHooks: false }
  const coverage = (part: 'mcp' | 'hooks' | 'skills'): ScopeCoverage => {
    const global = resolveScopeTarget(harness[part].global, os).supported
    const project = resolveScopeTarget(harness[part].project, os).supported
    if (global && project) return 'both'
    if (global) return 'global'
    if (project) return 'project'
    return 'none'
  }
  return {
    projectConfig: resolveScopeTarget(harness.mcp.project, os).supported,
    skills: coverage('skills'),
    hooks: coverage('hooks'),
    memoryHooks: (MEMORY_HOOK_HARNESSES as readonly string[]).includes(id) && coverage('hooks') !== 'none',
  }
}

/* ------------------------------------------------------------- the scopes */

export const COMPONENT_PARTS = ['mcp', 'hooks', 'skills'] as const
export type ComponentPart = (typeof COMPONENT_PARTS)[number]
export type ComponentScopes = Record<ComponentPart, HarnessScope>

/** The CLI's own defaults: MCP and skills global, hooks project. */
export const DEFAULT_SCOPES: ComponentScopes = { mcp: 'global', hooks: 'project', skills: 'global' }

export type ScopeCheck =
  | { supported: true; paths: string[] }
  | { supported: false; reason: UnsupportedReason; harness: string }

/**
 * Whether every chosen harness accepts `part` at `scope` on `os`. A component
 * scope is offered only when all of them do: the command sets one value for
 * every harness. Refused names the first harness and the descriptor's reason.
 */
export function scopeCheck(part: ComponentPart, scope: HarnessScope, harnessIds: readonly string[], os: Os): ScopeCheck {
  const paths: string[] = []
  for (const id of harnessIds) {
    const harness = harnessOf(id)
    if (!harness) continue
    const target = harness[part][scope]
    const resolved = resolveScopeTarget(target, os)
    if (!resolved.supported) return { supported: false, reason: resolved.reason, harness: id }
    paths.push(target.supported ? target.path : resolved.path)
  }
  return { supported: true, paths }
}

/**
 * The scope actually emitted for a component: the pick while supported, else
 * the other scope while that one is, else null (the component is skipped).
 */
export function resolveComponentScope(
  part: ComponentPart,
  pick: HarnessScope | null | undefined,
  harnessIds: readonly string[],
  os: Os,
): HarnessScope | null {
  const wanted = pick ?? DEFAULT_SCOPES[part]
  if (scopeCheck(part, wanted, harnessIds, os).supported) return wanted
  const other: HarnessScope = wanted === 'global' ? 'project' : 'global'
  return scopeCheck(part, other, harnessIds, os).supported ? other : null
}

/* ---------------------------------------------------------- knowledge scope */

export const KNOWLEDGE_SCOPES = ['all', 'workspace', 'project'] as const
export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number]

/* ------------------------------------------------------------ memory hooks */

export const MEMORY_HOOK_MODES = ['nudge', 'auto', 'off'] as const
export type MemoryHookMode = (typeof MEMORY_HOOK_MODES)[number]

export type MemoryRefusal = 'no-harness' | 'unpinned' | 'not-offered' | 'key-scope' | 'key-limited' | 'unknown' | 'no-bank' | 'loading'

export interface MemoryInput {
  harnessIds: readonly string[]
  knowledge: KnowledgeScope
  key: { scope: ApiKeyScope; toolsets: readonly McpToolset[] | null } | null
  available: boolean | null
  canRetain: boolean
  hasBank: boolean
}

/** Nudge only suggests MCP calls. Auto also needs REST retain on an existing bank. */
export function memoryRefusal(input: MemoryInput, mode: MemoryHookMode): MemoryRefusal | null {
  if (mode === 'off') return null
  if (!input.harnessIds.some((id) => (MEMORY_HOOK_HARNESSES as readonly string[]).includes(id))) return 'no-harness'
  if (input.knowledge === 'all') return 'unpinned'
  if (!input.key) return 'unknown'
  if (input.available === null) return 'loading'
  if (!input.available || (input.key.toolsets && !input.key.toolsets.includes('memory'))) return 'not-offered'
  if (mode === 'nudge') return null
  if (input.key.toolsets) return 'key-limited'
  if (input.key.scope === 'read' || !input.canRetain) return 'key-scope'
  if (!input.hasBank) return 'no-bank'
  return null
}

/* ----------------------------------------------------------- the CLI command */

export const PACKAGE_MANAGERS = ['npx', 'pnpm', 'yarn', 'bun'] as const
export type PackageManager = (typeof PACKAGE_MANAGERS)[number]

const PACKAGE_RUNNER: Record<PackageManager, string> = {
  npx: 'npx @hrustalq/knowledge-cli@latest',
  pnpm: 'pnpm dlx @hrustalq/knowledge-cli@latest',
  yarn: 'yarn dlx @hrustalq/knowledge-cli@latest',
  bun: 'bunx @hrustalq/knowledge-cli@latest',
}

/** The CLI's `--url` is the deployment root; the wizard knows the MCP endpoint (`…/v1/mcp`). */
export function deploymentUrlOf(mcpUrl: string): string {
  return mcpUrl.replace(/\/+$/, '').replace(/\/v1\/mcp$/, '')
}

export interface CliCommandInput {
  /** The deployment root (`deploymentUrlOf(connection.url)`). */
  url: string
  harnesses: readonly string[]
  os: Os
  knowledge: KnowledgeScope
  workspaceId?: string | null
  projectId?: string | null
  mcp?: HarnessScope | null
  hooks?: HarnessScope | null
  skills?: HarnessScope | null
  skill?: 'stack' | 'single' | null
  /** null = no chosen harness has a capture kit. */
  kit?: boolean | null
  memory: MemoryHookMode
  bank?: string | null
  /** Get the key through the browser handshake instead of `KNOWLEDGE_API_KEY` (#1781). */
  browserAuth?: boolean
  /** How the installed clients authenticate, independently of the CLI. */
  signIn?: 'oauth' | 'key' | null
  packageManager?: PackageManager
}

function flag(name: string, value: string): string {
  const safe = /^[A-Za-z0-9._:/@+,=-]+$/.test(value)
  return safe ? `--${name} ${value}` : `--${name} "${value.replace(/(["`$\\])/g, '\\$1')}"`
}

/** The `knowledge init` command the wizard hands out. The key is never an argument. */
export function cliInitCommand(input: CliCommandInput): string {
  const args: string[] = [
    'init',
    flag('url', input.url),
    flag('harness', input.harnesses.join(',')),
    flag('os', input.os),
    flag('knowledge', input.knowledge),
  ]
  if (input.knowledge !== 'all' && input.workspaceId) args.push(flag('workspace', input.workspaceId))
  if (input.knowledge === 'project' && input.projectId) args.push(flag('project', input.projectId))
  for (const part of COMPONENT_PARTS) {
    const scope = input[part]
    if (scope) args.push(flag(part, scope))
  }
  if (input.skill) args.push(flag('skill', input.skill))
  if (input.kit === true || input.kit === false) args.push(flag('kit', input.kit ? 'yes' : 'no'))
  args.push(flag('memory', input.memory))
  if (input.memory !== 'off' && input.bank) args.push(flag('bank', input.bank))
  if (input.signIn) args.push(flag('sign-in', input.signIn))
  if (input.browserAuth) args.push(flag('auth', 'browser'))
  else args.push('--yes')
  return `${PACKAGE_RUNNER[input.packageManager ?? 'npx']} ${args.join(' ')}`
}

/** The shell line that puts the key in the environment — never in the command's arguments. */
export function cliEnvLine(os: Os, apiKey: string | null): string {
  const value = apiKey ?? '<your-api-key>'
  return os === 'windows' ? `$env:KNOWLEDGE_API_KEY = "${value}"` : `export KNOWLEDGE_API_KEY=${value}`
}
