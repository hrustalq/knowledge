import { STACK_MARKER } from '@knowledge/setup/skill-installer';

/**
 * Harness capability descriptors (#1780): the one table the CLI, the web
 * wizard and the API installers read to decide what a client supports at what
 * scope, on which OS.
 *
 * The prose snippets, config code and CLI commands stay in
 * `@knowledge/contracts/clients` (the Connect AI table); a spec keeps the two
 * aligned (ids, names, skills directories, project-config refusals, OAuth).
 * This table holds what a plan needs: where each artifact goes for a global or
 * project scope, the format, how the client reads a key from the environment,
 * and which combinations it refuses, with a named reason.
 *
 * Checked against each vendor's documentation in November 2026. Antigravity is
 * Antigravity 2.0 (App / CLI / IDE share `~/.gemini/config/` and `.agents/`):
 * MCP `~/.gemini/config/mcp_config.json` or `.agents/mcp_config.json`
 * (`mcpServers`, remote `serverUrl` + `headers`), skills
 * `~/.gemini/config/skills/` (wins) and `~/.agents/skills/`, project
 * `.agents/skills/`, hooks `~/.gemini/config/hooks.json` and
 * `.agents/hooks.json` (blocked in Restricted Mode until the workspace is
 * trusted), and MCP OAuth (`/mcp` → Authenticate). Whether Antigravity expands
 * environment variables in `headers` is undocumented, so it is treated as
 * key-inline and its project config is refused until that changes.
 */
export type Os = 'macos' | 'linux' | 'windows';
export type HarnessScope = 'global' | 'project';
export type ConfigFormat = 'json' | 'toml' | 'yaml' | 'manual';

/**
 * How a client's config reads the key from the environment.
 * - `braced`: `${VAR}` (Claude Code, pi, omp, Hermes — directly in the header).
 * - `bracedEnv`: `${env:VAR}` (Cursor, Windsurf).
 * - `bareEnv`: `{env:VAR}` (opencode).
 * - `dollar`: `$VAR` (Gemini CLI, Qwen Code).
 * - `field`: a named field — `bearer_token_env_var` (Codex) or
 *   `bearerTokenEnvVar` (Kimi Code) — not header interpolation.
 * - `yamlJs`: the DeepSeek Harness Cordis `!!js` expression.
 * - `input`: a prompted input (VS Code), not the environment.
 * - `none`: no environment expansion; the key is inline or prompted.
 */
export type EnvSyntax = 'braced' | 'bracedEnv' | 'bareEnv' | 'dollar' | 'field' | 'yamlJs' | 'input' | 'none';

export type UnsupportedReason =
  | 'manual-client'
  | 'no-global-config'
  | 'no-project-config'
  | 'no-env-in-headers'
  | 'no-skills'
  | 'no-project-skills'
  | 'no-hooks'
  | 'no-global-hooks'
  | 'no-project-hooks'
  | 'os-unsupported';

export type ScopeTarget = { supported: true; path: string; onlyOs?: readonly Os[] } | { supported: false; reason: UnsupportedReason };

export interface HarnessDescriptor {
  id: string;
  name: string;
  /** Key under `connect.clients.notes` in the web app. */
  note: string;
  docs: string;
  mcp: {
    global: ScopeTarget;
    project: ScopeTarget;
    format: ConfigFormat;
    envSyntax: EnvSyntax;
    /** The client's docs describe MCP OAuth sign-in (needs the server's MCP_OAUTH_ENABLED). */
    oauth: boolean;
    /** The config holds or prompts a key rather than reading it from the environment. */
    keyInline: boolean;
  };
  skills: {
    global: ScopeTarget;
    project: ScopeTarget;
    /** The marker line an installer-managed skill folder carries. */
    marker: string;
  };
  hooks: {
    global: ScopeTarget;
    project: ScopeTarget;
    events: readonly string[];
    /** Something the person must do for hooks to run, e.g. trust a project. */
    note?: string;
  };
  /** Whether the client has a CLI command of its own for these (literal commands live in the client table). */
  cli: { register: boolean; signIn: boolean };
}

const ok = (path: string, onlyOs?: readonly Os[]): ScopeTarget => ({ supported: true, path, ...(onlyOs ? { onlyOs } : {}) });
const no = (reason: UnsupportedReason): ScopeTarget => ({ supported: false, reason });

export const HARNESSES: readonly HarnessDescriptor[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    note: 'claudeCode',
    docs: 'https://code.claude.com/docs/en/mcp',
    mcp: {
      global: ok('~/.claude.json'),
      project: ok('.mcp.json'),
      format: 'json',
      envSyntax: 'braced',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.claude/skills'), project: ok('.claude/skills'), marker: STACK_MARKER },
    hooks: {
      global: ok('~/.claude/settings.json'),
      project: ok('.claude/settings.json'),
      events: ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'PreCompact', 'SessionStart', 'SessionEnd'],
    },
    cli: { register: true, signIn: true },
  },
  {
    id: 'codex',
    name: 'Codex',
    note: 'codex',
    docs: 'https://developers.openai.com/codex/mcp',
    mcp: {
      global: ok('~/.codex/config.toml'),
      project: no('no-project-config'),
      format: 'toml',
      envSyntax: 'field',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: ok('.agents/skills'), marker: STACK_MARKER },
    hooks: {
      // Codex loads `.codex/hooks.json` only in a trusted project, and each entry must be trusted in /hooks.
      global: no('no-global-hooks'),
      project: ok('.codex/hooks.json'),
      events: ['SessionStart', 'PostToolUse', 'UserPromptSubmit', 'Stop'],
      note: 'Codex runs a new hook only once you trust it, and loads project hooks only in a trusted project.',
    },
    cli: { register: true, signIn: true },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    note: 'antigravity',
    docs: 'https://antigravity.google/docs/mcp/',
    mcp: {
      global: ok('~/.gemini/config/mcp_config.json'),
      // `.agents/mcp_config.json` exists, but header env expansion is undocumented: keep project configs key-free.
      project: no('no-env-in-headers'),
      format: 'json',
      envSyntax: 'none',
      oauth: true,
      keyInline: true,
    },
    skills: {
      global: ok('~/.agents/skills'),
      project: ok('.agents/skills'),
      marker: STACK_MARKER,
    },
    hooks: {
      global: ok('~/.gemini/config/hooks.json'),
      project: ok('.agents/hooks.json'),
      events: ['SessionStart', 'Stop', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse'],
      note: 'Workspace hooks are blocked in Restricted Mode until you trust every folder in the project.',
    },
    cli: { register: false, signIn: true },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    note: 'gemini',
    docs: 'https://geminicli.com/docs/tools/mcp-server/',
    mcp: {
      global: ok('~/.gemini/settings.json'),
      project: ok('.gemini/settings.json'),
      format: 'json',
      envSyntax: 'dollar',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: true, signIn: true },
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    note: 'qwen',
    docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/',
    mcp: {
      global: ok('~/.qwen/settings.json'),
      project: ok('.qwen/settings.json'),
      format: 'json',
      envSyntax: 'dollar',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.qwen/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: true, signIn: true },
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    note: 'kimi',
    docs: 'https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html',
    mcp: {
      global: ok('~/.kimi-code/mcp.json'),
      project: ok('.kimi-code/mcp.json'),
      format: 'json',
      envSyntax: 'field',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: true },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek Harness',
    note: 'deepseek',
    docs: 'https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md',
    mcp: {
      // DSH_HOME overrides ~/.dsh when set.
      global: ok('~/.dsh/cordis.patch.yml'),
      project: no('no-project-config'),
      format: 'yaml',
      envSyntax: 'yamlJs',
      oauth: false,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
  {
    id: 'pi',
    name: 'pi',
    note: 'pi',
    docs: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md',
    mcp: {
      global: ok('~/.pi/agent/mcp.json'),
      project: ok('.pi/mcp.json'),
      format: 'json',
      envSyntax: 'braced',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: true, signIn: true },
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    note: 'omp',
    docs: 'https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md',
    mcp: {
      global: ok('~/.omp/agent/mcp.json'),
      project: ok('.omp/mcp.json'),
      format: 'json',
      envSyntax: 'braced',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: true },
  },
  {
    id: 'hermes',
    name: 'Hermes Agent',
    note: 'hermes',
    docs: 'https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp',
    mcp: {
      global: ok('~/.hermes/config.yaml'),
      project: no('no-project-config'),
      format: 'yaml',
      envSyntax: 'braced',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.hermes/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: true },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    note: 'cursor',
    docs: 'https://cursor.com/docs/context/mcp',
    mcp: {
      global: ok('~/.cursor/mcp.json'),
      project: ok('.cursor/mcp.json'),
      format: 'json',
      envSyntax: 'bracedEnv',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: {
      global: no('no-global-hooks'),
      project: ok('.cursor/hooks.json'),
      events: ['beforeSubmitPrompt', 'afterFileEdit', 'postToolUse', 'stop'],
    },
    cli: { register: false, signIn: false },
  },
  {
    id: 'vscode',
    name: 'VS Code · Copilot',
    note: 'vscode',
    docs: 'https://code.visualstudio.com/docs/copilot/customization/mcp-servers',
    mcp: {
      global: no('no-global-config'),
      // `.vscode/mcp.json` asks for the key through an input, so there is no key-free committable file.
      project: no('no-env-in-headers'),
      format: 'json',
      envSyntax: 'input',
      oauth: true,
      keyInline: true,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    note: 'claudeDesktop',
    docs: 'https://github.com/geelen/mcp-remote',
    mcp: {
      global: ok('~/Library/Application Support/Claude/claude_desktop_config.json', ['macos']),
      project: no('no-project-config'),
      format: 'json',
      envSyntax: 'none',
      oauth: true,
      keyInline: true,
    },
    skills: { global: no('no-skills'), project: no('no-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
  {
    id: 'windsurf',
    name: 'Windsurf · Devin',
    note: 'windsurf',
    docs: 'https://docs.devin.ai/desktop/cascade/mcp',
    mcp: {
      // Older Windsurf builds read ~/.codeium/windsurf/mcp_config.json.
      global: ok('~/.config/devin/mcp_config.json'),
      project: no('no-env-in-headers'),
      format: 'json',
      envSyntax: 'bracedEnv',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
  {
    id: 'opencode',
    name: 'opencode',
    note: 'opencode',
    docs: 'https://opencode.ai/docs/mcp-servers/',
    mcp: {
      global: ok('~/.config/opencode/opencode.json'),
      project: ok('opencode.json'),
      format: 'json',
      envSyntax: 'bareEnv',
      oauth: true,
      keyInline: false,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: true },
  },
  {
    id: 'zed',
    name: 'Zed',
    note: 'zed',
    docs: 'https://zed.dev/docs/ai/mcp',
    mcp: {
      global: ok('~/.config/zed/settings.json'),
      project: no('no-env-in-headers'),
      format: 'json',
      envSyntax: 'none',
      oauth: true,
      keyInline: true,
    },
    skills: { global: ok('~/.agents/skills'), project: no('no-project-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
  {
    id: 'http',
    name: 'Any MCP client',
    note: 'http',
    docs: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/transports',
    mcp: {
      global: no('manual-client'),
      project: no('manual-client'),
      format: 'manual',
      envSyntax: 'dollar',
      oauth: false,
      keyInline: false,
    },
    skills: { global: no('no-skills'), project: no('no-skills'), marker: STACK_MARKER },
    hooks: { global: no('no-hooks'), project: no('no-hooks'), events: [] },
    cli: { register: false, signIn: false },
  },
];

export const HARNESS_IDS = HARNESSES.map((h) => h.id);

export function harnessOf(id: string): HarnessDescriptor | undefined {
  return HARNESSES.find((h) => h.id === id);
}

/** Every client id the client table has must have a descriptor, and the other way round (pinned by a spec). */
export type HarnessId = (typeof HARNESS_IDS)[number];
