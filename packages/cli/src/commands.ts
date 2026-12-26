import { UUID_RE } from '@knowledge/contracts/ids';
import { projectsCommand, resolveNamedFlags, resolveSelection, selectors, splitDeployment } from './project-lookup.js';
import { relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { McpConnectionInfo } from '@knowledge/contracts';
import { harnessOf, HARNESSES, HARNESS_IDS, type HarnessScope } from '@knowledge/setup/harness';
import { scopeTarget } from '@knowledge/setup/plan';
import { ApiClient, ApiError, normalizeUrl } from './api.js';
import { oneOf, parseArgs, parseBoolFlag, type Flags, type Parsed } from './args.js';
import { AUTH_MODES, openBrowser, resolveAuth, type AuthMode, type AuthSource } from './auth.js';
import { canonicalDirectory, detectOs, parseOs, configPath, expandHome, homeDir, safeFile } from './paths.js';
import {
  configMode,
  DEFAULT_PROFILE,
  MEMORY_HOOK_MODES,
  getProfileValue,
  isStaleBinding,
  matchDirectoryBinding,
  memoryModeOf,
  putProfile,
  readConfig,
  resolveProfile,
  setProfileValue,
  storedProfile,
  writeConfig,
  type ClientScopes,
  type DirectoryBinding,
  type InstallDefaults,
  type KnowledgeScope,
  type Profile,
} from './config.js';
import { CliError } from './errors.js';
import { learnedSkillsCheck, runDoctor } from './doctor.js';
import { findRepoRoot } from './git.js';
import { memoryDestination } from './hook-install.js';
import { runHook } from './hooks.js';
import { connectionOf, runInstall, type InstallReport } from './install.js';
import { inventory } from './inventory.js';
import { mcpCommand, reviewConfig } from './mcp-command.js';
import { memoryCommand } from './memory-commands.js';
import { detectedHarnesses, isKitClient } from './plan.js';
import * as prompts from './prompts.js';
import { Reporter } from './report.js';
import { lockedStack, lockSource, readSkillLock } from './skill-lock.js';
import { readStdin } from './stdin.js';
import { describeChange, summarizeInstall } from './summary.js';
import { resolveSetupTarget, resolveTarget, validateTarget } from './target.js';
import { uninstall } from './uninstall.js';
import { CLI_VERSION } from './version.js';

export interface CommandContext {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof globalThis.fetch;
  reporter?: Reporter;
  /** Overrides the TTY check: tests run `init` without prompts. */
  interactive?: boolean;
  /** What a `hook` call reads as its stdin (tests; the real command reads `process.stdin`). */
  stdin?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export async function main(argv: readonly string[], ctx: CommandContext = {}): Promise<number> {
  let lookupJson: Reporter | undefined;
  try {
    const parsed = parseArgs(argv);
    const reporter = ctx.reporter ?? new Reporter(Boolean(parsed.flags.json), ctx.stdout, ctx.stderr);
    if (parsed.flags.version || parsed.command === 'version') return await versionCommand(parsed, reporter, ctx);
    if (parsed.flags.help || parsed.command === null || parsed.command === 'help') {
      reporter.info(HELP);
      return 0;
    }
    if (parsed.positionals.length && ['init', 'install', 'doctor', 'uninstall'].includes(parsed.command)) {
      throw new CliError(`${parsed.command} takes flags only. See knowledge --help`, 2);
    }
    if ((parsed.flags.repo || parsed.flags.root || parsed.flags.adopt || parsed.flags.entry || parsed.flags.allManaged)
        && !['migrate', 'mcp'].includes(parsed.command)) throw new CliError('Use discovery and entry selectors with mcp or migrate.', 2);
    if (parsed.flags.path && !['init', 'install', 'memory', 'doctor', 'bind', 'resolve', 'search', 'projects'].includes(parsed.command))
      throw new CliError('This command does not accept --path.', 2);
    if (parsed.flags.lock && parsed.command !== 'install') throw new CliError('--lock requires knowledge install', 2);
    if (parsed.command === 'skills' || parsed.flags.lock) return await skillLockFlow(parsed, reporter, ctx);
    switch (parsed.command) {
      case 'search':
      case 'projects':
      case 'resolve':
        if (parsed.flags.json) lookupJson = reporter;
        return await projectsCommand(parsed, reporter, ctx);
      case 'mcp':
      case 'migrate':
        return await mcpCommand(parsed, reporter, ctx, isInteractive(ctx, parsed.flags));
      case 'init':
        if (isInteractive(ctx, parsed.flags) && !Object.keys(parsed.flags).length) return await wizard(parsed, reporter, ctx);
        return await installFlow(parsed, reporter, ctx, 'init');
      case 'install':
        return await installFlow(parsed, reporter, ctx, 'install');
      case 'bind':
        if (parsed.positionals[0] === 'set' && (parsed.flags.path || parsed.flags.project)) {
          await resolveNamedFlags(parsed.flags, { ...ctx, cwd: resolve(ctx.cwd ?? process.cwd(), expandHome(parsed.positionals[1] ?? '.', ctx.env)) });
        }
        return await bindCommand(parsed, reporter, ctx);
      case 'doctor':
        await resolveNamedFlags(parsed.flags, ctx);
        return await doctorCommand(parsed, reporter, ctx);
      case 'uninstall':
        return uninstallCommand(parsed, reporter, ctx);
      case 'config':
      case 'profile':
        return configCommand(parsed, reporter, ctx);
      case 'hook':
        return await hookCommand(parsed, ctx);
      case 'memory':
        if (parsed.flags.path || (parsed.flags.project && !['none', 'null'].includes(parsed.flags.project))) {
          await resolveNamedFlags(parsed.flags, ctx);
        }
        return await memoryCommand(parsed, reporter, ctx);
      default:
        reporter.error(`unknown command: ${parsed.command}\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    if (!(err instanceof CliError || err instanceof ApiError)) throw err;
    if (lookupJson) {
      lookupJson.document({ error: err instanceof CliError ? err.message : 'Request failed. Check the connection with knowledge doctor.' });
      return err instanceof CliError ? err.exitCode : 1;
    }
    const reporter = ctx.reporter ?? new Reporter(false, ctx.stdout, ctx.stderr);
    if (err instanceof CliError) {
      reporter.error(err.message);
      return err.exitCode;
    }
    reporter.error('Request failed. Check the selected connection with knowledge doctor.');
    return 1;
  }
}

export const HELP = `knowledge — connect AI clients to a Knowledge platform deployment

Usage: knowledge <command> [flags]

Commands
  init         interactive setup: server, key, knowledge scope, harnesses, scopes — then install
  search <query>             search pages by workspace, project name, ID or --path
  projects [search] [text]   find accessible projects by name, slug, ID or path
  resolve <name or URL>      show the workspace, project and local route
  mcp list     offline inventory of configured servers across clients and projects
  mcp check    check npm release and verified Knowledge configurations
  mcp update   refresh managed entries (--entry <id>, --repo <path> or --all-managed)
  migrate      review legacy entries (--adopt <id> to take ownership)
  migrate restore <run-id>  restore the original files unless edited since
  install      re-apply the profile's harnesses (idempotent; prints add / replace / unchanged / skipped)
  skills lock  print a generated skill lock as JSON for one --harness
  bind set <path> --profile <name> [--workspace <name or ID>] --project <name, ID or URL>
                    verify and save a binding (preview with --dry-run, confirm replacement with --yes)
  bind remove <path>  remove only this root, even if stale, offline
  bind show [path]  inspect the effective directory target and overrides offline (default: cwd)
  bind list         list bindings, stale roots and missing profiles offline
  doctor       check the selected target, access and installed files (--json for CI)
  uninstall    remove what the CLI installed (--harness <id>, --keep-config)
  config       profiles: list | use <name> | get <key> | set <key> <value> | path   (alias: profile)
  memory       memory banks over the REST API: retain, recall, reflect, import, revoke, … (memory help)
  hook <event> runtime a harness hook entry calls; reads the hook JSON on stdin
  version      CLI and server product version

Flags
  --root <path>            scan this parent folder recursively (repeatable)
  --repo <path>            restrict to these exact local project roots (repeatable)
  --profile-only           init a profile without installing client files
  --url <url>              deployment root or full member URL for setup and search
  --profile <name>         override $KNOWLEDGE_PROFILE and directory selection
  --harness <id|id,id>     harness(es) to install for (repeatable)
  --os <macos|linux|windows>  override the detected OS
  --knowledge <all|workspace|project>  what this connection reaches
  --workspace <id|name>    workspace ID, name or slug
  --path <path or URL>     member path such as /personal/network/documents
  --project <id|name>      project ID, name, slug, path or full member URL
  --mcp <global|project>   where the MCP config goes
  --skills <global|project>  where the generated platform playbook goes
  --lock <file>            install only pinned skills (requires --skills global|project, online)
  --hooks <global|project>   where the harness hooks (capture kit) go
  --skill <stack|single>   playbook stack (default) or one SKILL.md. Learned skills load live over MCP.
  --kit <yes|no>           install the capture kit (Claude Code, Cursor, Codex) in the repository
  --memory <auto|nudge|off>  memory hooks: act, nudge the agent (default), or none
  --bank <id>              explicit named bank for knowledge memory commands
  --sign-in <key|oauth>    how installed MCP clients sign in (OAuth where supported)
  --auth <env|flag|prompt|browser>  how the API key is obtained
  --api-key <key>          the API key (or use $KNOWLEDGE_API_KEY)
  --yes                    never prompt; take the defaults
  --dry-run                plan and print the diff, write nothing (not even the config)
  --force                  replace files that exist and were not written by this CLI
  --json                   print one JSON document on stdout
`;

const SCOPES: readonly HarnessScope[] = ['global', 'project'];
const KNOWLEDGE_SCOPES: readonly KnowledgeScope[] = ['all', 'workspace', 'project'];
const SKILL_FORMS: readonly ('stack' | 'single')[] = ['stack', 'single'];

function isInteractive(ctx: CommandContext, flags: Flags): boolean {
  if (flags.yes || flags.json) return false;
  return ctx.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function apiOf(ctx: CommandContext, url: string, apiKey: string | null, redirect: RequestRedirect = 'follow'): ApiClient {
  return new ApiClient({ url, apiKey, redirect, ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
}

/* ------------------------------------------------------------------ install */

async function skillLockFlow({ command, positionals, flags }: Parsed, reporter: Reporter, ctx: CommandContext): Promise<number> {
  if (command === 'skills' && (positionals.length !== 1 || positionals[0] !== 'lock')) {
    throw new CliError('usage: knowledge skills lock --harness <id>', 2);
  }
  if (flags.force || flags.path || flags.mcp || flags.hooks || flags.kit || flags.memory || flags.skill || flags.workspace ||
      flags.project || flags.knowledge || flags.auth || flags.signIn || flags.bank) {
    throw new CliError('skill locks use the configured connection and only install generated skills', 2);
  }
  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  if (!safeFile(homeDir(env), configPath(env))) throw new CliError('unsafe profile or ledger path');
  const cfg = readConfig(configPath(env));
  const bound = resolveSetupTarget(cfg, cwd, flags, env);
  const { name, profile } = bound ?? resolveProfile(cfg, env, flags.profile);
  const stored = cfg.profiles[name];
  const source = lockSource(flags.url ?? profile.url, stored?.url);
  const key = flags.apiKey ?? env.KNOWLEDGE_API_KEY ?? (stored?.url ? stored.apiKey : null);
  const lock = flags.lock ? readSkillLock(resolve(cwd, flags.lock), source) : undefined;
  const harness = harnessOf(lock?.harness ?? flags.harness?.[0] ?? '');
  if (!harness?.skills.global.supported || (flags.harness && (flags.harness.length !== 1 || flags.harness[0] !== harness.id))) {
    throw new CliError('choose one supported --harness matching the skill lock', 2);
  }
  const scope = oneOf(flags.skills, 'skills', SCOPES);
  if (lock && (!scope || !harness.skills[scope].supported)) throw new CliError('choose a supported --skills global|project scope', 2);
  const os = flags.os ? parseOs(flags.os) : profile.defaults?.os ?? detectOs();
  const verified = bound && await validateTarget(bound, 'read', ctx);
  if (verified && !verified.ok) throw verified.error;
  const api = verified?.api ?? apiOf(ctx, source, key ?? null, 'error');
  const connection = verified?.connection ?? await connectionOf(api);
  const stack = await lockedStack(api, harness, connection?.skill?.stamp, lock);
  if (!Array.isArray(stack)) {
    reporter.document(stack);
    return 0;
  }
  const report = await runInstall({
    cfg, profileName: name, profile: { ...profile, url: source }, env, cliVersion: CLI_VERSION, os,
    harnesses: [harness.id], mcpScope: null, skillsScope: scope!, hooksScope: null, skillForm: 'stack',
    kit: false, memory: 'off', repoRoot: findRepoRoot(cwd), force: false, dryRun: Boolean(flags.dryRun),
    api, connection, lockedFiles: stack,
  });
  if (flags.json) reporter.document(summarizeInstall(report));
  else printInstallReport(reporter, report);
  return report.counts.skipped ? 1 : 0;
}

async function wizard(parsed: Parsed, reporter: Reporter, ctx: CommandContext): Promise<number> {
  const env = ctx.env ?? process.env;
  const { cfg } = reviewConfig(env);
  const roots = new Set([...cfg.bindings.map(b => b.root), ...cfg.installs.flatMap(e => e.repoRoot ? [e.repoRoot] : [])]);
  prompts.intro('Knowledge CLI ' + CLI_VERSION);
  const action = await prompts.askSelect('What would you like to do?', [
    { value: 'setup', label: 'Set up this project' },
    { value: 'review', label: 'Review all projects', hint: roots.size + ' known locations' },
    { value: 'migrate', label: 'Migrate an older setup' },
    { value: 'restore', label: 'Restore a previous run' },
  ]);
  if (action === 'restore') {
    const id = await prompts.askText('Recovery ID');
    return mcpCommand({ ...parsed, command: 'migrate', positionals: ['restore', id] }, reporter, ctx, true);
  }
  if (action === 'setup') {
    const match = matchDirectoryBinding(cfg.bindings, ctx.cwd ?? process.cwd());
    if (match.kind === 'unmatched') {
      parsed.flags.profile = await prompts.askText('Profile name', { defaultValue: cfg.activeProfile });
    }
    return installFlow(parsed, reporter, ctx, 'init');
  }
  const flags: Flags = {};
  while (await prompts.askConfirm('Add a parent folder to scan for more projects?', false)) {
    const root = await prompts.askText('Folder to scan');
    if (root) (flags.root ??= []).push(root);
  }
  if (flags.root && await prompts.askConfirm('Remember these scan folders for future reviews?', false)) {
    const dirs = flags.root.map(dir => canonicalDirectory(resolve(ctx.cwd ?? process.cwd(), expandHome(dir, env))));
    if (dirs.some(dir => !dir)) throw new CliError('Choose existing, readable folders.');
    if (!isDeepStrictEqual(cfg, readConfig(configPath(env)))) throw new CliError('Config changed. Please retry.');
    cfg.scanRoots = [...new Set([...(cfg.scanRoots ?? []), ...dirs.filter((dir): dir is string => dir !== null)])];
    writeConfig(cfg, configPath(env));
    delete flags.root;
  }
  const list = await mcpCommand({ command: 'mcp', positionals: ['list'], flags }, reporter, ctx, true);
  if (action === 'review' && !await prompts.askConfirm('Check Knowledge connections and the latest CLI release?', true)) return list;
  if (!Object.keys(cfg.profiles).length || (action === 'migrate' && await prompts.askConfirm('Create a separate profile?', false))) {
    const profile = await prompts.askText('New profile name', { defaultValue: 'default' });
    if (Object.hasOwn(cfg.profiles, profile)) throw new CliError('Choose a new profile name.');
    const setup = await installFlow({ ...parsed, flags: { profile, profileOnly: true } }, reporter, ctx, 'init');
    if (setup) return setup;
    flags.profile = profile;
  } else if (action === 'migrate') {
    flags.profile = await prompts.askSelect('Which profile should own adopted entries?',
      Object.keys(cfg.profiles).map(value => ({ value, label: value })), cfg.activeProfile);
  }
  return mcpCommand({ command: action === 'migrate' ? 'migrate' : 'mcp',
    positionals: action === 'migrate' ? [] : ['update'], flags }, reporter, ctx, true);
}

async function installFlow(parsed: Parsed, reporter: Reporter, ctx: CommandContext, mode: 'init' | 'install'): Promise<number> {
  const flags = parsed.flags;
  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  const interactive = mode === 'init' && isInteractive(ctx, flags);
  const { cfg, before } = reviewConfig(env);
  function checkConfig() {
    if (reviewConfig(env).before !== before) throw new CliError('Config changed during setup. Please retry.');
  }
  let authMode = oneOf(flags.auth, 'auth', AUTH_MODES);
  if (flags.dryRun && authMode === 'browser') throw new CliError('Use an existing credential for dry runs.', 2);
  if (flags.profileOnly && mode !== 'init') throw new CliError('--profile-only needs init', 2);
  const initialProfile = cfg.profiles[flags.profile ?? env.KNOWLEDGE_PROFILE ?? cfg.activeProfile];
  if (!flags.url && !env.KNOWLEDGE_URL && !initialProfile?.url) {
    const origin = selectors(flags).path?.origin;
    if (origin && (flags.apiKey || !env.KNOWLEDGE_API_KEY)) flags.url = origin;
  }
  if (interactive && !flags.url && !env.KNOWLEDGE_URL && !initialProfile?.url &&
      matchDirectoryBinding(cfg.bindings, cwd).kind === 'unmatched') {
    flags.url = await resolveUrl(flags, env, {}, true);
  }
  splitDeployment(flags);
  const query = selectors(flags);
  if (query.path && (authMode === 'env' || !flags.apiKey) && env.KNOWLEDGE_API_KEY && flags.url &&
      normalizeUrl(env.KNOWLEDGE_URL ?? initialProfile?.url ?? '') !== flags.url) {
    throw new CliError('Confirm the deployment with KNOWLEDGE_URL before using an environment key with a member URL.');
  }
  const match = matchDirectoryBinding(cfg.bindings, cwd);
  const symbolic = Boolean(query.path || (flags.project && !UUID_RE.test(flags.project)) ||
    (flags.workspace && !UUID_RE.test(flags.workspace)) ||
    (match.kind === 'unmatched' && flags.project && !flags.workspace && !initialProfile?.workspaceId));
  if (match.kind === 'matched' && symbolic && (flags.path || flags.project || query.path)) {
    await resolveNamedFlags(flags, ctx);
  }
  const bound = resolveSetupTarget(cfg, cwd, authMode === 'env' ? { ...flags, apiKey: undefined } : flags, env);
  const profileName = bound?.name ?? (flags.profile || env.KNOWLEDGE_PROFILE || cfg.activeProfile || DEFAULT_PROFILE);
  if (!profileName || ['__proto__', 'constructor', 'prototype'].includes(profileName)) throw new CliError('Invalid profile name.');
  const selected = bound?.profile ?? storedProfile(cfg, profileName);
  const defaults = selected.defaults ?? {};
  const signIn = oneOf(flags.signIn, 'sign-in', ['key', 'oauth'] as const) ?? defaults.signIn ??
    (interactive && !flags.dryRun && !flags.profileOnly ? await prompts.askSelect('How should supported clients sign in?', [
      { value: 'key' as const, label: 'API key' }, { value: 'oauth' as const, label: 'Browser OAuth' },
    ]) : 'key');
  const pin = bound && (selected.projectId ? 'project' : 'workspace');
  const reach = oneOf(flags.knowledge, 'knowledge', KNOWLEDGE_SCOPES) ?? pin ??
    (flags.project || query.path?.project ? 'project' : flags.workspace || query.path ? 'workspace' : defaults.knowledge);
  if (pin && reach !== pin) throw new CliError(`This directory requires --knowledge ${pin}. Omit --knowledge to keep the selected target.`, 2);
  if (bound && authMode === 'browser') throw new CliError('Bound setup needs an existing pinned key. Configure the profile outside the binding first.');
  if (reach === 'all' && (flags.workspace || query.path)) throw new CliError('--workspace conflicts with --knowledge all', 2);
  if (reach !== 'project' && (flags.project || query.path?.project)) throw new CliError('--project needs --knowledge project', 2);
  let workspace = reach && reach !== 'all' ? flags.workspace ?? selected.workspaceId : undefined;
  let project = flags.project ?? (workspace && workspace === selected.workspaceId ? selected.projectId : undefined);
  if (!interactive && !symbolic && reach && reach !== 'all' && !workspace) throw new CliError(`--knowledge ${reach} needs --workspace <id>`, 2);
  if (!interactive && !symbolic && reach === 'project' && !project) throw new CliError('--knowledge project needs --project <id>', 2);
  const mcp = oneOf(flags.mcp, 'mcp', SCOPES);
  const skills = oneOf(flags.skills, 'skills', SCOPES);
  const hooks = oneOf(flags.hooks, 'hooks', SCOPES);
  const skill = oneOf(flags.skill, 'skill', SKILL_FORMS);
  const kitFlag = parseBoolFlag(flags.kit, 'kit');
  const memoryFlag = oneOf(flags.memory, 'memory', MEMORY_HOOK_MODES);
  const osFlag = flags.os ? parseOs(flags.os) : defaults.os;
  const explicitHarnesses = flags.harness && validateHarnesses(flags.harness);
  if (interactive) prompts.intro(`Knowledge CLI ${CLI_VERSION}`);

  const url = bound?.profile.url ?? await resolveUrl(flags, env, selected, interactive);
  if (query.path?.origin && query.path.origin !== url) throw new CliError('Member URL belongs to another deployment.');
  if (query.path && selected.url && normalizeUrl(selected.url) !== url)
    throw new CliError('Member URL belongs to another deployment. Choose a separate profile.');
  if (selected.url && normalizeUrl(selected.url) !== url) delete selected.apiKey;
  if (interactive && !flags.dryRun && !authMode && !flags.apiKey && !env.KNOWLEDGE_API_KEY && !selected.apiKey) {
    authMode = await prompts.askSelect<AuthMode | 'none'>('Connect the CLI', [
      { value: 'prompt', label: 'Paste a key privately' },
      ...(!bound ? [{ value: 'browser' as const, label: 'Sign in through the browser' }] : []),
      { value: 'none', label: 'Local server without authentication' },
    ]).then(value => value === 'none' ? undefined : value);
  }
  let { apiKey, source } = await resolveAuth({
    auth: authMode,
    workspaceId: symbolic ? undefined : workspace,
    keyScope: memoryFlag === 'auto' || kitFlag ? 'capture' : 'read',
    apiKeyFlag: flags.apiKey,
    profile: selected,
    env,
    url,
    interactive,
    promptKey: async (hint) => prompts.askSecret(hint),
    log: (line) => reporter.info(line),
    open: ctx.interactive === false ? () => undefined : openBrowser,
  });
  if (bound && source === 'prompt') selected.apiKey = apiKey ?? undefined;
  const boundMode = bound && await chooseMemory();
  const required = boundMode === 'auto' ? 'capture' : 'read';
  const verified = bound && await validateTarget(bound, required, ctx);
  if (verified && !verified.ok) throw verified.error;
  let api = verified?.api ?? apiOf(ctx, url, apiKey, 'error');
  let connection = verified?.connection ?? await connectionOf(api);

  if (symbolic && connection.url !== api.base + '/v1/mcp') throw new CliError('Cannot verify the configured server.');
  const resolved = symbolic && !bound
    ? await resolveSelection(api, query, connection.memory?.workspaceId ?? selected.workspaceId) : undefined;
  if (resolved) {
    workspace = resolved.workspaceId;
    project = resolved.projectId ?? undefined;
    reporter.line('Resolved ' + resolved.memberPath + '  ' + resolved.path);
  }
  if (!interactive && reach === 'project' && !project) throw new CliError('Select a project with --project or --path.', 2);
  const knowledge = reach ?? (interactive ? await pickKnowledge(api) : 'all');
  const workspaceId = knowledge === 'all' ? null : (workspace ?? await pickWorkspace(api));
  const projectId = knowledge === 'project' && workspaceId ? (project ?? await pickProject(api, workspaceId)) : null;
  if (!bound && workspaceId && apiKey && connection.authMode !== 'none') {
    if (interactive && !flags.dryRun && connection.memory?.workspaceId === null &&
        !await prompts.askConfirm('Create a new key pinned to this workspace on the server?', false)) return 130;
    const pinned = await ensurePinnedKey({ api, apiKey, source, workspaceId, current: connection.memory, dryRun: flags.dryRun ?? false });
    if (pinned.apiKey !== apiKey) {
      apiKey = pinned.apiKey;
      source = pinned.source;
      api = apiOf(ctx, url, apiKey, 'error');
      connection = await connectionOf(api);
    }
  }

  if (flags.profileOnly) {
    if (bound) throw new CliError('Configure a profile from outside a bound directory.');
    const next = { ...selected, url, workspaceId: workspaceId ?? undefined, projectId: projectId ?? undefined,
      defaults: { ...defaults, knowledge, signIn } };
    if (apiKey && source !== 'env') next.apiKey = apiKey;
    if (!flags.dryRun) {
      if (interactive && !await prompts.askConfirm('Save profile ' + profileName + ' for ' + url + '?', false)) return 130;
      checkConfig();
      if (!Object.keys(cfg.profiles).length) cfg.activeProfile = profileName;
      putProfile(cfg, profileName, next);
      writeConfig(cfg, configPath(env));
    }
    if (flags.json) reporter.document({ profile: profileName, dryRun: Boolean(flags.dryRun), resolved });
    else reporter.line((flags.dryRun ? 'Would save ' : 'Saved ') + profileName);
    return 0;
  }
  const existing = interactive && !explicitHarnesses ? inventory(cfg, {}, env, cwd, detectOs()).entries
    .filter(entry => entry.server && (!entry.repoRoot || entry.repoRoot === findRepoRoot(cwd))).map(e => e.harness) : [];
  const harnesses = explicitHarnesses ?? await resolveHarnesses(selected, interactive, env, existing);
  const os = osFlag ?? await resolveOs(interactive);
  const mcpScope = mcp ?? await resolveScope(defaults.mcp ?? 'global', 'Where should the MCP config go?', interactive);
  const skillsScope = skills ?? await resolveScope(defaults.skills ?? 'global', 'Where should the skill go?', interactive);
  const hooksScope = hooks ?? await resolveScope(
    defaults.hooks ?? 'project',
    'Where should the harness hooks go?',
    interactive,
    ['project', 'global'],
  );
  const skillForm =
    skill ??
    defaults.skill ??
    (interactive
      ? await prompts.askSelect('Skill format?', [
          { value: 'stack' as const, label: 'Stack — one skill per toolset (recommended)' },
          { value: 'single' as const, label: 'Single SKILL.md' },
        ])
      : 'stack');
  const harnessHasKit = harnesses.some((id) => isKitClient(id));
  const repoRoot = findRepoRoot(cwd);
  const kit =
    kitFlag ??
    defaults.kit ??
    (interactive && harnessHasKit
      ? await prompts.askConfirm('Install the capture kit in this repository (or globally for Claude Code)?', Boolean(repoRoot))
      : true);

  const memoryMode = boundMode ?? await chooseMemory();

  async function chooseMemory() {
    if (memoryFlag) return memoryFlag;
    if (!interactive) return defaults.memory ?? 'nudge';
    return prompts.askSelect(
      'Memory hooks?',
      [
        { value: 'nudge' as const, label: 'Nudge — remind the agent to check available memory tools (recommended)' },
        { value: 'auto' as const, label: 'Auto — recall at SessionStart and save a conversation digest on Stop' },
        { value: 'off' as const, label: 'Off — install no memory hooks' },
      ],
      defaults.memory ?? 'nudge',
    );
  }

  const clients: Record<string, ClientScopes> = structuredClone(defaults.clients ?? {});
  if (interactive && !flags.dryRun && !mcp && !skills &&
      await prompts.askConfirm('Customize MCP and skill locations for individual clients?', false)) {
    for (const id of harnesses) {
      const h = harnessOf(id)!;
      const choices: ClientScopes = {};
      for (const part of ['mcp', 'skills'] as const) {
        const allowed = SCOPES.filter(scope => (repoRoot || scope === 'global') && scopeTarget(h, part, scope, os).supported);
        const common = part === 'mcp' ? mcpScope : skillsScope;
        const selectedScope = clients[id]?.[part] === undefined ? common : clients[id]?.[part];
        const answer = allowed.length ? await prompts.askSelect<HarnessScope | 'skip'>(h.name + ' · ' + part, [
          ...allowed.map(value => ({ value, label: value === 'global' ? 'Global' : 'This project' })),
          { value: 'skip', label: 'Skip' },
        ], selectedScope && allowed.includes(selectedScope) ? selectedScope : 'skip') : 'skip';
        choices[part] = answer === 'skip' ? null : answer;
      }
      clients[id] = choices;
    }
  }
  for (const id of harnesses) {
    if (mcp && clients[id]) delete clients[id]!.mcp;
    if (skills && clients[id]) delete clients[id]!.skills;
  }
  const nextDefaults: InstallDefaults = {
    ...defaults,
    ...(Object.keys(clients).length && { clients }),
    signIn,
    os,
    knowledge,
    mcp: mcpScope,
    skills: skillsScope,
    hooks: hooksScope,
    skill: skillForm,
    kit,
    memory: memoryMode,
  };
  const effective: Profile = { ...selected, url, harnesses, defaults: nextDefaults };
  if (!bound) {
    effective.workspaceId = workspaceId ?? undefined;
    effective.projectId = projectId ?? undefined;
    if (workspaceId !== (selected.workspaceId ?? null)) delete effective.bankId;
    if (flags.bank) effective.bankId = flags.bank;
    if (apiKey && source !== 'env' && source !== 'stored' && source !== 'none') effective.apiKey = apiKey;
    delete effective.hookBankId;
    if (memoryMode === 'auto' && !effective.workspaceId && connection.memory?.workspaceId) effective.workspaceId = connection.memory.workspaceId;
  }
  if (memoryMode === 'auto' && flags.bank) throw new CliError('memory-bank-unavailable: --bank is for manual commands. Automatic saves are owner only.');
  const destination = await memoryDestination(api, connection.memory, effective, cwd, verified?.session);
  if (destination.reason) throw new CliError(destination.reason);
  if (!bound) {
    putProfile(cfg, profileName, effective);
    cfg.activeProfile = profileName;
  } else {
    for (const id of harnesses) {
      const scope = clients[id]?.mcp === undefined ? mcpScope : clients[id]?.mcp;
      if (scope !== 'global') continue;
      const harness = harnessOf(id)!;
      if (!harness.mcp.keyInline || !scopeTarget(harness, 'mcp', 'global', os).supported) continue;
      if (!(harness.mcp.oauth && connection.oauth && signIn === 'oauth')) {
        throw new CliError(`Bound setup cannot put a key in the global ${id} config. Use --mcp project or configure the client separately.`);
      }
    }
  }

  const report = await runInstall({
    cfg,
    profileName,
    // Only the verified HTTP client needs the bound credential.
    profile: { ...effective, apiKey: bound ? undefined : apiKey ?? undefined },
    env,
    cliVersion: CLI_VERSION,
    os,
    harnesses,
    clients,
    mcpScope,
    skillsScope,
    hooksScope,
    skillForm,
    kit,
    memory: memoryMode,
    repoRoot,
    confirm: async preview => {
      if (interactive) {
        if (bound) reporter.line('Bound to ' + bound.matchedRoot + ' · ' + workspaceId + ' / ' + projectId);
        printInstallReport(reporter, preview);
        if (!await prompts.askConfirm('Apply these changes and save setup?', false)) return false;
      }
      checkConfig();
      return true;
    },
    force: Boolean(flags.force),
    dryRun: Boolean(flags.dryRun),
    api,
    connection,
  });
  if (flags.json) reporter.document({ ...summarizeInstall(report), memoryDestination: destination, resolved });
  else {
    printInstallReport(reporter, report);
    reporter.line(destination.message!);
  }
  if (memoryMode === 'auto' && report.harnesses.every((h) => h.refused.some((r) => r.part === 'memory-hooks'))) return 1;
  if (interactive && !flags.dryRun) {
    if (!bound && repoRoot && workspaceId && projectId &&
        await prompts.askConfirm('Bind ' + repoRoot + ' to ' + profileName + ' / ' + workspaceId + ' / ' + projectId + '?', false)) {
      await editBinding('set', repoRoot, { profile: profileName, workspace: workspaceId, project: projectId }, reporter, ctx);
    }
    prompts.outro('Restart the client. Approve project settings and hooks if prompted.');
  }
  return 0;
}

async function resolveUrl(flags: Flags, env: NodeJS.ProcessEnv, stored: Profile, interactive: boolean): Promise<string> {
  const given = flags.url ?? env.KNOWLEDGE_URL ?? stored.url;
  if (given) return normalizeUrl(given);
  if (!interactive) throw new CliError('no server URL: pass --url <url> or set KNOWLEDGE_URL');
  const answer = await prompts.askText('Server URL or full workspace/project link', {
    placeholder: 'https://knowledge.example.com',
    validate: (value) => (value.trim() ? undefined : 'a server URL is required'),
  });
  if (!answer) throw new CliError('a server URL is required');
  return normalizeUrl(answer);
}

async function pickKnowledge(api: ApiClient): Promise<KnowledgeScope> {
  const hasMembership = await api
    .workspaces()
    .then((r) => r.workspaces.length > 0)
    .catch(() => false);
  if (!hasMembership) return 'all';
  return prompts.askSelect<KnowledgeScope>(
    'What should this connection reach?',
    [
      { value: 'workspace', label: 'One workspace — pin the key to it and file captures there' },
      { value: 'project', label: 'One workspace and a default project' },
      { value: 'all', label: 'All workspaces — leave the key unpinned' },
    ],
    'workspace',
  );
}

async function pickWorkspace(api: ApiClient): Promise<string> {
  const listed = await api.workspaces().then(
    (r) => r.workspaces,
    () => [],
  );
  if (listed.length === 0) {
    const fallback = await api.whoami().then((me) => me.memberships.map((w) => w.workspaceId), () => []);
    if (fallback.length === 1) return fallback[0]!;
    throw new CliError('no workspace to pick from: pass --workspace <id>');
  }
  return prompts.askSearch(
    'Which workspace? Type a name or slug to filter.',
    listed.map(w => ({ value: w.workspaceId, label: w.name + ' (/' + (w.slug ?? w.workspaceId) + ')' })),
  );
}

async function pickProject(api: ApiClient, workspaceId: string): Promise<string> {
  const { projects } = await api.projects(workspaceId);
  if (projects.length === 0) throw new CliError(`no projects in workspace ${workspaceId}: pass --project <id>`);
  return prompts.askSearch(
    'Default project for capture and memory filing? Type a name or slug to filter.',
    projects.map(p => ({ value: p.projectId, label: p.name + ' (/' + (p.slug ?? p.projectId) + ')' })),
  );
}

/**
 * Pin the key to the workspace the person chose. A key minted for the CLI
 * (browser sign-in, or a fresh one from the key given) is preferred; an
 * unpinned key handed over through the environment is refused with the fix
 * rather than silently minting something the env would keep overriding.
 */
async function ensurePinnedKey(input: {
  api: ApiClient;
  current: McpConnectionInfo['memory'];
  apiKey: string;
  source: AuthSource;
  workspaceId: string;
  dryRun: boolean;
}): Promise<{ apiKey: string; source: AuthSource }> {
  const { api, apiKey, source, workspaceId, current } = input;
  if (!current) return { apiKey, source };
  if (current.workspaceId === workspaceId) return { apiKey, source };
  if (current.workspaceId) {
    throw new CliError(
      `the API key in use is pinned to workspace ${current.workspaceId}, not ${workspaceId}. Use a key pinned to the right workspace, or drop workspaceId from the profile.`,
    );
  }
  if (current.scope !== 'write') {
    throw new CliError(
      `the API key in use is a ${current.scope} key and cannot mint a workspace-pinned one. Create a key pinned to ${workspaceId} in Settings → AI → Connect and pass it with --api-key.`,
    );
  }
  if (source === 'env') {
    throw new CliError(
      'KNOWLEDGE_API_KEY is not pinned to a workspace, and a workspace scope needs a workspace-pinned key. ' +
        'Unset it and run `knowledge init --auth browser`, or pass a pinned key with --api-key.',
    );
  }
  if (input.dryRun) return { apiKey, source };
  try {
    const created = await api.createApiKey({ name: 'Knowledge CLI', workspaceId });
    return { apiKey: created.apiKey, source: 'minted' };
  } catch (err) {
    throw new CliError(
      `could not mint a workspace-pinned key with the key you gave (${err instanceof Error ? err.message : String(err)}). ` +
        `Create a key pinned to ${workspaceId} in Settings → AI → Connect and pass it with --api-key.`,
    );
  }
}

function validateHarnesses(ids: string[]): string[] {
  for (const id of ids) {
    if (!HARNESS_IDS.some((known) => known === id)) throw new CliError(`unknown harness: ${id} (known: ${HARNESS_IDS.join(', ')})`, 2);
  }
  return [...new Set(ids)];
}

async function resolveHarnesses(stored: Profile, interactive: boolean, env: NodeJS.ProcessEnv, existing: string[]): Promise<string[]> {
  const detected = [...new Set([...existing, ...detectedHarnesses(env)])];
  if (interactive) {
    const choices = HARNESSES.filter((h) => h.id !== 'http').map((h) => ({
      value: h.id,
      label: h.name,
      ...(detected.includes(h.id) ? { hint: existing.includes(h.id) ? 'MCP configured' : 'detected on this machine' } : {}),
    }));
    const initial = stored.harnesses?.length ? stored.harnesses : detected.length ? detected : ['claude-code'];
    return validateHarnesses(await prompts.askMulti('Which AI clients should this connection configure?', choices, initial));
  }
  if (stored.harnesses?.length) return validateHarnesses(stored.harnesses);
  if (detected.length > 0) return validateHarnesses(detected);
  throw new CliError(`no harness chosen: pass --harness <id> (known: ${HARNESS_IDS.join(', ')})`);
}

async function resolveOs(interactive: boolean): Promise<ReturnType<typeof detectOs>> {
  const detected = detectOs();
  if (!interactive) return detected;
  return prompts.askSelect(
    'Operating system (paths in the written configs follow it)',
    [
      { value: 'macos' as const, label: 'macOS' },
      { value: 'linux' as const, label: 'Linux' },
      { value: 'windows' as const, label: 'Windows' },
    ],
    detected,
  );
}

async function resolveScope(
  chosen: HarnessScope,
  question: string,
  interactive: boolean,
  order: readonly HarnessScope[] = SCOPES,
): Promise<HarnessScope> {
  if (!interactive) return chosen;
  return prompts.askSelect(
    question,
    order.map((scope) => ({
      value: scope,
      label: scope === 'global' ? 'Global — for every repository' : 'Project — this repository only',
    })),
    chosen,
  );
}

function printInstallReport(reporter: Reporter, report: InstallReport): void {
  const server = report.server;
  reporter.line(
    `Installing for profile "${report.profile}" → ${report.url}${server ? ` (server ${server.serverName}, v${server.version})` : ''}`,
  );
  if (server) reporter.line(learnedSkillsCheck(server).message);
  for (const harness of report.harnesses) {
    reporter.line('');
    reporter.line(harness.harness);
    for (const change of harness.changes) reporter.line(`  ${describeChange(change)}`);
    for (const refusal of harness.refused) reporter.line(`  skipped   ${refusal.part} (${refusal.scope}): ${refusal.reason}`);
    for (const note of harness.notes) reporter.line(`  note      ${note}`);
  }
  reporter.line('');
  const c = report.counts;
  reporter.line(
    `${c.add} add, ${c.replace} replace, ${c.unchanged} unchanged, ${c.skipped} skipped${report.dryRun ? ' (dry run: nothing written)' : ''}`,
  );
}

/* ------------------------------------------------------- directory targets */

function inspectTarget(ctx: CommandContext, flags: Flags, path?: string) {
  const env = ctx.env ?? process.env;
  const cfg = readConfig(configPath(env));
  const cwd = ctx.cwd ?? process.cwd();
  const directory = path === undefined ? cwd : resolve(cwd, expandHome(path, env));
  // Before init, version and doctor also work with just --url and --api-key.
  if (!cfg.bindings.length && !Object.keys(cfg.profiles).length && cfg.activeProfile === DEFAULT_PROFILE &&
      !flags.profile && !env.KNOWLEDGE_PROFILE) cfg.profiles[DEFAULT_PROFILE] = {};
  return { env, cfg, target: resolveTarget(cfg, directory, flags, env) };
}

function describeBinding(b: DirectoryBinding) {
  return `${b.root}  profile ${b.profile}  workspace ${b.workspaceId}  project ${b.projectId}`;
}

async function editBinding(action: 'set' | 'remove', path: string, flags: Flags, reporter: Reporter, ctx: CommandContext) {
  const env = ctx.env ?? process.env;
  const file = configPath(env);
  if (!safeFile(homeDir(env), file)) throw new CliError('unsafe profile or ledger path');
  const cfg = readConfig(file);
  const directory = resolve(ctx.cwd ?? process.cwd(), expandHome(path, env));
  // Remove a stale root by its stored spelling, even when it now links to another binding.
  const stale = action === 'remove' && matchDirectoryBinding(cfg.bindings, directory).kind === 'stale';
  const root = stale ? directory : canonicalDirectory(directory);
  if (!root) throw new CliError('Use an existing, readable directory or a stale root from knowledge bind list.');
  const index = cfg.bindings.findIndex(b => relative(b.root, root) === '');
  const previous = cfg.bindings[index] ?? null;
  let next: DirectoryBinding | null = null;
  if (action === 'set') {
    const { profile, workspace, project } = flags;
    if (!profile || !workspace || !project) throw new CliError('bind set requires --profile, --workspace and --project', 2);
    const target = resolveTarget(cfg, directory, flags, env);
    // An explicit profile overrides the old binding. Its stored server must still match the new one.
    const server = cfg.profiles[profile]?.url;
    if (!server || target.profile.url !== normalizeUrl(server)) throw new CliError('Use the server configured for the selected profile.');
    const verified = await validateTarget(target, memoryModeOf(target.profile) === 'auto' ? 'capture' : 'read', ctx);
    if (!verified.ok) throw verified.error;
    next = { root, profile, workspaceId: workspace, projectId: project };
  } else if (!previous) throw new CliError('No binding at this exact root. Check knowledge bind list.');

  let change = next ? 'add' : 'remove';
  if (previous && next) change = isDeepStrictEqual(previous, next) ? 'unchanged' : 'replace';
  const dryRun = Boolean(flags.dryRun);
  const needsConfirmation = change === 'replace' && !dryRun && !flags.yes;
  if (flags.json) reporter.document({ change, previous, next, dryRun, needsConfirmation });
  else {
    reporter.line(`${change}${dryRun ? ' (dry run)' : ''}`);
    if (previous) reporter.line(`  old  ${describeBinding(previous)}`);
    if (next) reporter.line(`  new  ${describeBinding(next)}`);
  }
  if (dryRun || change === 'unchanged') return 0;
  if (needsConfirmation) {
    if (!isInteractive(ctx, flags)) throw new CliError('Pass --yes to confirm this replacement.');
    if (!await prompts.askConfirm('Replace this directory binding?', false)) throw new CliError('cancelled', 130);
  }
  if (!safeFile(homeDir(env), file) || !isDeepStrictEqual(cfg, readConfig(file))) {
    throw new CliError('Config changed during preview. Review the binding and retry.');
  }
  if (!next) cfg.bindings.splice(index, 1);
  else if (previous) cfg.bindings[index] = next;
  else cfg.bindings.push(next);
  writeConfig(cfg, file);
  return 0;
}

async function bindCommand({ flags, positionals }: Parsed, reporter: Reporter, ctx: CommandContext): Promise<number> {
  const [action, path] = positionals;
  if ((action === 'set' || action === 'remove') && path && positionals.length === 2) {
    return editBinding(action, path, flags, reporter, ctx);
  }
  if (action === 'list' && positionals.length === 1) {
    const cfg = readConfig(configPath(ctx.env));
    const bindings = cfg.bindings.map(binding => ({
      ...binding,
      stale: isStaleBinding(binding),
      missingProfile: !Object.hasOwn(cfg.profiles, binding.profile) || !cfg.profiles[binding.profile],
    }));
    if (flags.json) reporter.document({ bindings });
    else if (!bindings.length) reporter.line('No directory bindings.');
    else for (const b of bindings) {
      const issues = [b.stale && 'stale root', b.missingProfile && 'missing profile'].filter(Boolean);
      reporter.line(`${describeBinding(b)}${issues.length ? '  ' + issues.join(', ') : ''}`);
    }
    return 0;
  }
  if (action !== 'show' || positionals.length > 2) throw new CliError('usage: knowledge bind set <path> --profile <name> --workspace <id> --project <id> | remove <path> | show [path] | list', 2);
  const { target } = inspectTarget(ctx, flags, path);
  const { directory, matchedRoot, name, sources, profile: { url, workspaceId, projectId } } = target;
  if (flags.json) {
    reporter.document({ directory, matchedRoot, profile: name, url: url ?? null, workspaceId: workspaceId ?? null, projectId: projectId ?? null, sources });
  } else {
    reporter.line(`Directory: ${directory}`);
    reporter.line(`Matched root: ${matchedRoot ?? 'none'}`);
    reporter.line(`Profile: ${name} (${sources.profile})`);
    reporter.line(`Server: ${url ?? 'unset'} (${sources.url})`);
    reporter.line(`Workspace: ${workspaceId ?? 'unset'} (${sources.workspace})`);
    reporter.line(`Project: ${projectId ?? 'unset'} (${sources.project})`);
    reporter.line(`API key source: ${sources.apiKey}`);
  }
  return 0;
}

/* ------------------------------------------------------------------- doctor */

async function doctorCommand(parsed: Parsed, reporter: Reporter, ctx: CommandContext): Promise<number> {
  const report = await runDoctor({
    ...inspectTarget(ctx, parsed.flags),
    harnessFilter: parsed.flags.harness,
    fetch: ctx.fetch,
  });
  if (parsed.flags.json) {
    reporter.document(report);
  } else {
    reporter.line(`knowledge doctor — profile "${report.profile}"${report.url ? ` → ${report.url}` : ''}`);
    for (const check of report.checks) {
      reporter.line(`  ${check.status.padEnd(4)}  ${check.id.padEnd(28)} ${check.message}`);
    }
    const fails = report.checks.filter((c) => c.status === 'fail').length;
    const warns = report.checks.filter((c) => c.status === 'warn').length;
    reporter.line('');
    reporter.line(`${fails} failure${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}`);
  }
  return report.ok ? 0 : 1;
}

/* ---------------------------------------------------------------- uninstall */

function uninstallCommand(parsed: Parsed, reporter: Reporter, ctx: CommandContext): number {
  const env = ctx.env ?? process.env;
  const cfg = readConfig(configPath(env));
  const profileName = parsed.flags.profile || env.KNOWLEDGE_PROFILE || cfg.activeProfile;
  if (parsed.flags.dryRun) {
    // Plan the same removals without touching the disk: report what the ledger lists.
    const entries = cfg.installs.filter(
      (e) => e.profile === profileName && (!parsed.flags.harness || parsed.flags.harness.includes(e.harness)),
    );
    if (parsed.flags.json) reporter.document({ dryRun: true, profile: profileName, wouldRemove: entries.map((e) => e.path) });
    else {
      reporter.line(`Would remove ${entries.length} file(s) for profile "${profileName}":`);
      for (const e of entries) reporter.line(`  ${e.path}`);
    }
    return 0;
  }
  const outcome = uninstall({
    cfg,
    profileName,
    env,
    configFile: configPath(env),
    ...(parsed.flags.harness ? { harnessFilter: parsed.flags.harness } : {}),
    ...(parsed.flags.keepConfig ? { keepConfig: true } : {}),
  });
  if (parsed.flags.json) {
    reporter.document({ profile: profileName, ...outcome });
  } else {
    for (const path of outcome.removed) reporter.line(`removed  ${path}`);
    for (const skip of outcome.skipped) reporter.line(`left     ${skip.path} (${skip.reason})`);
    reporter.line(
      outcome.config === 'deleted'
        ? `removed  ${configPath(env)}`
        : outcome.config === 'updated'
          ? `updated  ${configPath(env)} (other installs remain)`
          : `kept     ${configPath(env)}`,
    );
  }
  return 0;
}

/* ------------------------------------------------------------------- config */

function configCommand(parsed: Parsed, reporter: Reporter, ctx: CommandContext): number {
  const env = ctx.env ?? process.env;
  const file = configPath(env);
  const cfg = readConfig(file);
  const action = parsed.positionals[0] ?? 'list';
  const profileName = parsed.flags.profile || env.KNOWLEDGE_PROFILE || cfg.activeProfile;
  const stored: Profile = cfg.profiles[profileName] ?? {};
  if (action === 'path') {
    if (parsed.flags.json) reporter.document({ path: file, exists: configMode(file) !== null });
    else reporter.line(file);
    return 0;
  }
  if (action === 'list') {
    const names = Object.keys(cfg.profiles);
    if (parsed.flags.json) {
      reporter.document({
        activeProfile: cfg.activeProfile,
        path: file,
        profiles: names.map((name) => describeProfile(name, cfg.profiles[name]!, name === cfg.activeProfile)),
        installs: cfg.installs.length,
      });
    } else if (names.length === 0) {
      reporter.line(`no profiles yet (${file})`);
    } else {
      for (const name of names) {
        const p = cfg.profiles[name]!;
        const mark = name === cfg.activeProfile ? '*' : ' ';
        reporter.line(`${mark} ${name}  ${p.url ?? '(no url)'}${p.workspaceId ? `  workspace ${p.workspaceId}` : ''}${p.projectId ? `  project ${p.projectId}` : ''}`);
      }
    }
    return 0;
  }
  if (action === 'use') {
    const name = parsed.positionals[1];
    if (!name) throw new CliError('usage: knowledge config use <name>');
    if (!cfg.profiles[name]) throw new CliError(`no profile named ${name} (known: ${Object.keys(cfg.profiles).join(', ') || 'none'})`);
    cfg.activeProfile = name;
    writeConfig(cfg, file);
    if (parsed.flags.json) reporter.document({ activeProfile: name });
    else reporter.line(`active profile: ${name}`);
    return 0;
  }
  if (action === 'get') {
    const key = parsed.positionals[1];
    if (!key) throw new CliError('usage: knowledge config get <key>');
    const value = getProfileValue(stored, key);
    const shown = key === 'apiKey' && typeof value === 'string' ? `${value.slice(0, 8)}…` : value;
    if (parsed.flags.json) reporter.document({ profile: profileName, key, value: shown ?? null });
    else reporter.line(value === undefined ? '' : key === 'apiKey' ? String(shown) : String(value));
    return 0;
  }
  if (action === 'set') {
    const key = parsed.positionals[1];
    const value = parsed.positionals[2];
    if (!key || value === undefined) throw new CliError('usage: knowledge config set <key> <value>');
    setProfileValue(stored, key, value);
    putProfile(cfg, profileName, stored);
    writeConfig(cfg, file);
    if (parsed.flags.json) reporter.document({ profile: profileName, key, value: key === 'apiKey' ? '***' : value });
    else reporter.line(`${profileName}.${key} set`);
    return 0;
  }
  throw new CliError(`unknown config action: ${action} (known: list, use, get, set, path)`);
}

function describeProfile(name: string, profile: Profile, active: boolean) {
  return {
    name,
    active,
    url: profile.url ?? null,
    workspaceId: profile.workspaceId ?? null,
    projectId: profile.projectId ?? null,
    bankId: profile.bankId ?? null,
    agentKey: profile.agentKey ?? 'external',
    apiKeyPrefix: profile.apiKey ? `${profile.apiKey.slice(0, 10)}…` : null,
    harnesses: profile.harnesses ?? [],
    defaults: profile.defaults ?? {},
  };
}

/* -------------------------------------------------------------------- hooks */

async function hookCommand(parsed: Parsed, ctx: CommandContext): Promise<number> {
  const event = parsed.positionals[0];
  if (!event) throw new CliError('usage: knowledge hook <event>', 2);
  const input = ctx.stdin ?? (await readStdin());
  const outcome = await runHook(event, input, {
    env: ctx.env, cwd: ctx.cwd, fetch: ctx.fetch, flags: parsed.flags, harness: parsed.flags.harness?.[0],
  });
  if (outcome.stdout) (ctx.stdout ?? process.stdout).write(outcome.stdout);
  return outcome.exitCode;
}

/* ------------------------------------------------------------------ version */

async function versionCommand(parsed: Parsed, reporter: Reporter, ctx: CommandContext): Promise<number> {
  const { profile } = inspectTarget(ctx, parsed.flags).target;
  let server: { url: string; version: string; serverName: string } | null = null;
  if (profile.url) {
    const api = apiOf(ctx, profile.url, profile.apiKey ?? null, 'error');
    const connection: McpConnectionInfo | null = await api.connection().catch(() => null);
    if (connection?.url === api.base + '/v1/mcp') server = { url: profile.url, version: connection.version, serverName: connection.serverName };
  }
  if (parsed.flags.json) {
    reporter.document({ cli: CLI_VERSION, server });
  } else {
    reporter.line(`knowledge ${CLI_VERSION}`);
    reporter.line(server ? `server ${server.version} at ${server.url}` : 'server not configured or unreachable');
  }
  return 0;
}
