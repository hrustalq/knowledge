import * as fs from 'node:fs';
import {
  CAPTURE_KIT_CLIENTS,
  KEY_ENV,
  SKILL_NAME,
  type CaptureKitClient,
  type CaptureKitResponse,
  type McpConnectionInfo,
} from '@knowledge/contracts';
import { STACK_MARKER } from '@knowledge/setup/skill-installer';
import { harnessOf, HARNESS_IDS, type HarnessDescriptor, type HarnessScope, type Os } from '@knowledge/setup/harness';
import { planFiles, resolveScopeTarget, scopeTarget, type PlannedFile } from '@knowledge/setup/plan';
import type { LedgerPart, MemoryHookMode } from './config.js';
import { CliError } from './errors.js';
import { planMemoryHooks, type MemoryHookKey } from './hook-install.js';
import type { PlannedChange, Refusal } from './plan-types.js';

export type { PlannedChange, Refusal } from './plan-types.js';
import { absolutePlannedPath, displayPlannedPath, homeDir } from './paths.js';

/** What a harness's files are drawn from: the server's skill and capture-kit renders. */
export interface ContentProvider {
  skillStack(dir: 'claude' | 'agents'): Promise<{ path: string; content: string }[]>;
  skill(): Promise<string>;
  captureKit(client: CaptureKitClient): Promise<CaptureKitResponse>;
}

export interface HarnessPlan {
  harness: HarnessDescriptor;
  changes: PlannedChange[];
  notes: string[];
  refused: Refusal[];
  /** The skill stamp the installed files carry (null when no skill is installed). */
  skillStamp: string | null;
  kitVersion: number | null;
}

export interface HarnessPlanOptions {
  harness: string;
  os: Os;
  connection: McpConnectionInfo;
  signIn: 'key' | 'oauth';
  apiKey: string | null;
  provider: ContentProvider;
  mcp?: HarnessScope | null;
  skills?: HarnessScope | null;
  hooks?: HarnessScope | null;
  skill?: 'stack' | 'single';
  kit?: boolean;
  /** Memory hooks (#1783): `off` installs none. */
  memory?: MemoryHookMode | null;
  key?: MemoryHookKey | null;
  profileWorkspaceId?: string | null;
  repoRoot: string | null;
  env?: NodeJS.ProcessEnv;
}

/** Which of the server's two skills directories this harness reads (`SKILL_DIRS`). */
function skillDirKey(harness: HarnessDescriptor): 'claude' | 'agents' {
  const target = harness.skills.global;
  return target.supported && target.path.startsWith('~/.claude/') ? 'claude' : 'agents';
}

/** The line a kit write file carries in every revision: the hook script's header, or the skill/rule's name. */
function kitWriteMarker(path: string): string {
  return path.endsWith('.sh') ? 'Knowledge capture kit' : 'knowledge-capture';
}

export function isKitClient(id: string): id is CaptureKitClient {
  return (CAPTURE_KIT_CLIENTS as readonly string[]).includes(id);
}

/** `planFiles` resolves `~` to `$HOME`/`%USERPROFILE%`; a caller can also plan a `~` path directly. */
function absPath(planned: string, opts: { env?: NodeJS.ProcessEnv; repoRoot: string | null }): string {
  if (planned.startsWith('~/') || planned.startsWith('~\\')) {
    return `${homeDir(opts.env)}/${planned.slice(2).replace(/\\/g, '/')}`;
  }
  return absolutePlannedPath(planned, opts);
}

/** What `toChange` needs: a planned file from the engine, or a kit file with the same shape. */
type PlannedLike = Omit<PlannedFile, 'part'> & { part: LedgerPart };

function toChange(
  harness: HarnessDescriptor,
  file: PlannedLike,
  scope: HarnessScope,
  opts: HarnessPlanOptions,
  extra: { marker?: string | null; skillStamp?: string | null; kitVersion?: number | null; path?: string } = {},
): PlannedChange | null {
  if (file.action === 'manual') return null;
  const path = extra.path ?? displayPlannedPath(file.path);
  return {
    harness: harness.id,
    part: file.part,
    scope,
    path,
    absPath: absPath(file.path, { env: opts.env, repoRoot: opts.repoRoot }),
    action: file.action,
    content: file.content,
    marker: extra.marker ?? file.marker,
    executable: file.executable === true,
    repoRoot: scope === 'project' ? opts.repoRoot : null,
    skillStamp: extra.skillStamp ?? null,
    kitVersion: extra.kitVersion ?? null,
  };
}

/**
 * The files one harness needs for the chosen scopes: the engine's plan for MCP
 * and the skill, plus the capture kit (the one harness hook set the CLI owns
 * today — memory hooks arrive with #1783). Every unsupported combination lands
 * in `refused` with the harness descriptor's named reason instead of a file.
 */
export async function planHarness(opts: HarnessPlanOptions): Promise<HarnessPlan> {
  const harness = harnessOf(opts.harness);
  if (!harness) throw new CliError(`unknown harness: ${opts.harness} (known: ${HARNESS_IDS.join(', ')})`, 2);
  const result: HarnessPlan = { harness, changes: [], notes: [], refused: [], skillStamp: null, kitVersion: null };

  const skillForm = opts.skill ?? 'stack';
  let skillFiles: { path: string; content: string }[] | null = null;
  if (opts.skills) {
    const target = scopeTarget(harness, 'skills', opts.skills, opts.os);
    if (target.supported) {
      skillFiles =
        skillForm === 'single'
          ? [{ path: `${SKILL_NAME}/SKILL.md`, content: await opts.provider.skill() }]
          : await opts.provider.skillStack(skillDirKey(harness));
      result.skillStamp = opts.connection.skill.stamp;
    }
  }

  const plan = planFiles({
    harness: harness.id,
    os: opts.os,
    url: opts.connection.url,
    serverName: opts.connection.serverName,
    auth: opts.connection.authMode === 'api-key',
    signIn: opts.connection.oauth ? opts.signIn : 'key',
    key: opts.apiKey,
    mcp: opts.mcp ? { scope: opts.mcp } : null,
    skills: opts.skills && skillFiles ? { scope: opts.skills, files: skillFiles } : null,
    hooks: null,
  });
  result.notes.push(...plan.notes);
  for (const r of plan.refused) result.refused.push({ part: r.part, scope: r.scope, reason: r.reason });

  for (const file of plan.files) {
    const scope = file.part === 'mcp' ? opts.mcp! : opts.skills!;
    const marker = file.part === 'skills' ? (skillForm === 'stack' ? STACK_MARKER : 'generated with stamp') : file.marker;
    const change = toChange(harness, file, scope, opts, { marker, skillStamp: file.part === 'skills' ? result.skillStamp : null });
    if (change) result.changes.push(change);
    else result.refused.push({ part: file.part, scope, reason: 'manual' });
  }

  await planKit(harness, opts, result);
  planMemory(harness, opts, result);
  return result;
}

/** The memory hook files and settings entries for this harness, or the refusal that names why not. */
function planMemory(harness: HarnessDescriptor, opts: HarnessPlanOptions, result: HarnessPlan): void {
  if (!opts.memory || opts.memory === 'off') return;
  const plan = planMemoryHooks({
    harness: harness.id,
    os: opts.os,
    mode: opts.memory,
    scope: opts.hooks ?? 'project',
    repoRoot: opts.repoRoot,
    ...(opts.env ? { env: opts.env } : {}),
    key: opts.key ?? null,
    profileWorkspaceId: opts.profileWorkspaceId ?? null,
    memoryOffered: opts.connection.tools.some((t) => t.toolset === 'memory'),
    memoryNotOfferedReason: opts.connection.notOffered.find((n) => n.toolset === 'memory')?.reason ?? null,
  });
  result.changes.push(...plan.changes);
  result.refused.push(...plan.refused);
  result.notes.push(...plan.notes);
}

/**
 * The capture kit for a harness that has one (Claude Code, Cursor, Codex):
 * its skill/rule, its hook script and the hook entries merged into the client's
 * settings. Installed at project scope by default (it belongs to the
 * repository); at global scope it goes into the harness's global hooks file —
 * which only Claude Code's kit supports (`no-global-hooks` refuses the rest).
 */
async function planKit(harness: HarnessDescriptor, opts: HarnessPlanOptions, result: HarnessPlan): Promise<void> {
  const scope = opts.hooks ?? null;
  if (scope) {
    const target = resolveScopeTarget(harness.hooks[scope], opts.os);
    if (!target.supported) result.refused.push({ part: 'hooks', scope, reason: target.reason });
  }
  if (!opts.kit) return;
  if (!isKitClient(harness.id)) return;
  const kitScope: HarnessScope = scope ?? 'project';
  if (kitScope === 'project' && !opts.repoRoot) {
    result.refused.push({ part: 'kit', scope: kitScope, reason: 'no-repo' });
    return;
  }
  const hookTarget = scopeTarget(harness, 'hooks', kitScope, opts.os);
  if (!hookTarget.supported) {
    result.refused.push({ part: 'kit', scope: kitScope, reason: hookTarget.reason });
    return;
  }
  const kit = await opts.provider.captureKit(harness.id);
  result.kitVersion = kit.version;
  for (const file of kit.files) {
    const global = kitScope === 'global';
    // Global scope keeps the same layout under the harness's home directory and
    // points the hook command at it: the kit renders its paths for a repository.
    const path = global ? `~/${file.path}` : file.path;
    const content = global && file.mode === 'merge' ? file.content.replaceAll('$CLAUDE_PROJECT_DIR', '$HOME') : file.content;
    const planned: PlannedLike = {
      part: 'kit',
      path,
      content,
      action: file.mode === 'write' ? 'write' : 'merge-json',
      marker: file.mode === 'write' ? kitWriteMarker(file.path) : 'knowledge-capture.sh',
      executable: file.executable,
    };
    const change = toChange(harness, planned, kitScope, opts, {
      marker: planned.marker,
      kitVersion: kit.version,
      path: displayPlannedPath(path),
    });
    if (change) result.changes.push(change);
  }
  if (harness.hooks.note) result.notes.push(harness.hooks.note);
  if (kit.client === 'codex') result.notes.push(`Codex trusts hooks one by one: open /hooks in Codex and trust the ${KEY_ENV}-free knowledge-capture hooks.`);
}

/** The harnesses whose global config directory exists on this machine — what the wizard pre-selects. */
export function detectedHarnesses(env: NodeJS.ProcessEnv = process.env): string[] {
  const probes: [string, string][] = [
    ['claude-code', '.claude'],
    ['codex', '.codex'],
    ['antigravity', '.gemini'],
    ['gemini', '.gemini'],
    ['qwen', '.qwen'],
    ['kimi', '.kimi-code'],
    ['deepseek', '.dsh'],
    ['pi', '.pi'],
    ['omp', '.omp'],
    ['hermes', '.hermes'],
    ['cursor', '.cursor'],
    ['opencode', '.config/opencode'],
  ];
  const found: string[] = [];
  for (const [id, rel] of probes) {
    if (!found.includes(id) && isDir(`${homeDir(env)}/${rel}`)) found.push(id);
  }
  return found;
}

function isDir(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}
