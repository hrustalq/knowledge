import { hasProjectConfig, mcpClients } from '@knowledge/contracts';
import {
  harnessOf,
  type HarnessDescriptor,
  type HarnessScope,
  type Os,
  type ScopeTarget,
  type UnsupportedReason,
} from '@knowledge/setup/harness';

/**
 * Pure connect/install plans (#1780): given a harness, an OS, the server and
 * the chosen scopes, what files a client gets and what is refused, with a named
 * reason. The CLI writes the files natively from this; the shell and PowerShell
 * emitters render the same plan for a copy-paste fallback.
 */
export type PlannedFor = 'mcp' | 'skills' | 'hooks';

export type FileAction = 'write' | 'merge-json' | 'upsert-toml' | 'manual';

export interface PlannedFile {
  part: PlannedFor;
  /** The resolved destination: `$HOME/...` on POSIX, `%USERPROFILE%\\...` on Windows, or repo-relative for project scope. */
  path: string;
  content: string;
  action: FileAction;
  /** What marks the entry as ours: the server name for an MCP entry, the stack marker for a skill folder. */
  marker: string | null;
  executable?: boolean;
}

export interface PlanRefusal {
  part: PlannedFor;
  scope: HarnessScope;
  reason: UnsupportedReason;
}

export interface SkillFile {
  /** Relative path under the skills directory, e.g. `knowledge-core/SKILL.md`. */
  path: string;
  content: string;
}

export interface HookFile {
  /** `~/...` for a global hook file, or a path relative to the repository for a project one. */
  path: string;
  content: string;
  action?: 'write' | 'merge-json';
  marker?: string | null;
  executable?: boolean;
}

export interface PlanRequest {
  harness: string;
  os: Os;
  url: string;
  serverName: string;
  auth: boolean;
  signIn?: 'key' | 'oauth';
  key?: string | null;
  mcp?: { scope: HarnessScope } | null;
  skills?: { scope: HarnessScope; files: readonly SkillFile[] } | null;
  hooks?: { scope: HarnessScope; files: readonly HookFile[] } | null;
}

export interface PlanResult {
  harness: HarnessDescriptor;
  os: Os;
  files: PlannedFile[];
  refused: PlanRefusal[];
  notes: string[];
}

export type ScopeResolution = { supported: true; path: string } | { supported: false; reason: UnsupportedReason };

/** `~` becomes the shell's home variable of that OS, and separators follow it; project paths stay relative. */
export function resolvePath(path: string, os: Os): string {
  if (os === 'windows') {
    if (path === '~') return '%USERPROFILE%';
    if (path.startsWith('~/')) return `%USERPROFILE%\\${path.slice(2).replace(/\//g, '\\')}`;
    return path.replace(/\//g, '\\');
  }
  if (path === '~') return '$HOME';
  if (path.startsWith('~/')) return `$HOME/${path.slice(2)}`;
  return path;
}

export function resolveScopeTarget(target: ScopeTarget, os: Os): ScopeResolution {
  if (!target.supported) return { supported: false, reason: target.reason };
  if (target.onlyOs && !target.onlyOs.includes(os)) return { supported: false, reason: 'os-unsupported' };
  return { supported: true, path: resolvePath(target.path, os) };
}

/** The resolved path of one component at one scope, or the named reason it is refused. */
export function scopeTarget(
  harness: HarnessDescriptor,
  part: PlannedFor,
  scope: HarnessScope,
  os: Os,
): ScopeResolution {
  const target = harness[part][scope];
  return resolveScopeTarget(target, os);
}

const SAFE_RELATIVE = /^[A-Za-z0-9._/-]+$/;

function joinPath(root: string, relative: string, os: Os): string {
  const rel = relative.replace(/^\.\//, '');
  if (rel.startsWith('/') || rel.split(/[\\/]/).includes('..')) throw new Error(`unsafe relative path: ${relative}`);
  if (!SAFE_RELATIVE.test(rel)) throw new Error(`unsupported characters in path: ${relative}`);
  const win = os === 'windows' || root.includes('\\');
  const sep = win ? '\\' : '/';
  const normalized = win ? rel.replace(/\//g, '\\') : rel;
  return root.endsWith(sep) ? `${root}${normalized}` : `${root}${sep}${normalized}`;
}

/**
 * The files `request` asks for. A requested component the harness refuses at
 * that scope is listed in `refused` with its reason and adds no file; the other
 * requested components still plan.
 */
export function planFiles(request: PlanRequest): PlanResult {
  const harness = harnessOf(request.harness);
  if (!harness) throw new Error(`unknown harness: ${request.harness}`);
  const result: PlanResult = { harness, os: request.os, files: [], refused: [], notes: [] };

  if (request.mcp) {
    const scope = request.mcp.scope;
    const target = scopeTarget(harness, 'mcp', scope, request.os);
    if (!target.supported) {
      result.refused.push({ part: 'mcp', scope, reason: target.reason });
    } else {
      const client = mcpClients({
        url: request.url,
        serverName: request.serverName,
        auth: request.auth,
        signIn: request.signIn ?? 'key',
        key: request.key ?? null,
      }).find((c) => c.id === harness.id);
      if (!client) throw new Error(`harness ${harness.id} has no client snippet in @knowledge/contracts`);
      if (scope === 'project') {
        if (!hasProjectConfig(client)) {
          const refused = 'refused' in client.projectConfig ? client.projectConfig.refused : 'no-project-config';
          result.refused.push({ part: 'mcp', scope, reason: refused });
        } else {
          // The project file's code is always key-free and JSON by contract.
          result.files.push({
            part: 'mcp',
            path: target.path,
            content: `${JSON.stringify(JSON.parse(client.projectConfig.code), null, 2)}\n`,
            action: 'merge-json',
            marker: request.serverName,
          });
        }
      } else {
        const format = harness.mcp.format;
        if (format === 'json') {
          let patch: string | null = null;
          try {
            patch = `${JSON.stringify(JSON.parse(client.config.code), null, 2)}\n`;
          } catch {
            // A client that renders something other than JSON (e.g. a GUI instruction) is applied by hand.
            patch = null;
          }
          result.files.push({
            part: 'mcp',
            path: target.path,
            content: patch ?? `${client.config.code.replace(/\n$/, '')}\n`,
            action: patch === null ? 'manual' : 'merge-json',
            marker: request.serverName,
          });
        } else {
          result.files.push({
            part: 'mcp',
            path: target.path,
            content: `${client.config.code.replace(/\n$/, '')}\n`,
            action: format === 'toml' ? 'upsert-toml' : 'manual',
            marker: request.serverName,
          });
        }
        if (!client.oauth) planMcpNote(harness, request, result);
      }
    }
  }

  if (request.skills) {
    const scope = request.skills.scope;
    const target = scopeTarget(harness, 'skills', scope, request.os);
    if (!target.supported) {
      result.refused.push({ part: 'skills', scope, reason: target.reason });
    } else {
      for (const file of request.skills.files) {
        result.files.push({
          part: 'skills',
          path: joinPath(target.path, file.path, request.os),
          content: file.content,
          action: 'write',
          marker: harness.skills.marker,
        });
      }
    }
  }

  if (request.hooks) {
    const scope = request.hooks.scope;
    const target = scopeTarget(harness, 'hooks', scope, request.os);
    if (!target.supported) {
      result.refused.push({ part: 'hooks', scope, reason: target.reason });
    } else {
      for (const file of request.hooks.files) {
        result.files.push({
          part: 'hooks',
          path: resolvePath(file.path, request.os),
          content: file.content,
          action: file.action ?? 'write',
          marker: file.marker ?? null,
          ...(file.executable ? { executable: true } : {}),
        });
      }
      if (harness.hooks.note) result.notes.push(harness.hooks.note);
    }
  }

  return result;
}

function planMcpNote(harness: HarnessDescriptor, request: PlanRequest, result: PlanResult): void {
  if (request.auth && harness.mcp.keyInline) {
    result.notes.push(`${harness.name} cannot read the key from the environment; the config holds it inline. Keep the file private.`);
  }
}

