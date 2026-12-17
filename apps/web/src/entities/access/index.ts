export { default as CopyBlock } from './components/CopyBlock.vue'
export { LazyPageAccessDialog } from './components/lazy'
export { default as PageAccessDialog } from './components/PageAccessDialog.vue'
export { default as RequestAccessCard } from './components/RequestAccessCard.vue'
export {
  captureKitInstallCommand,
  hasProjectConfig,
  KEY_ENV,
  mcpClients,
  setupInstallCommand,
  SKILL_NAME,
  skillDirGuides,
  skillInstallCommand,
  skillStackInstallCommand,
  type McpClientGuide,
} from '@knowledge/contracts'
export { cliCallbackOf, CLI_CALLBACK_QUERY, sendKeyToCli } from './model/cli-handshake'
export { clientMark } from './model/client-logos'
export {
  browserOsHints,
  cliEnvLine,
  cliInitCommand,
  COMPONENT_PARTS,
  CONNECT_OSES,
  CONNECT_ROLES,
  CONNECT_WORKFLOWS,
  deploymentUrlOf,
  detectOs,
  harnessFacts,
  KNOWLEDGE_SCOPES,
  MEMORY_HOOK_MODES,
  memoryRefusal,
  PACKAGE_MANAGERS,
  resolveComponentScope,
  scopeCheck,
  scopeFor,
  splitHarnesses,
  stepsFor,
  toolsetsFor,
  workflowsFor,
  type CliCommandInput,
  type ComponentPart,
  type ComponentScopes,
  type ConnectRole,
  type ConnectStep,
  type ConnectWorkflow,
  type HarnessFacts,
  type HarnessScope,
  type KnowledgeScope,
  type MemoryHookMode,
  type MemoryRefusal,
  type Os,
  type OsHints,
  type PackageManager,
} from './model/connect-plan'
export { warnMentionedWithoutAccess } from './model/mention-access'
