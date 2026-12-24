import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { Os } from '@knowledge/setup/harness';
import { CliError } from './errors.js';

/** The OS the CLI writes for: `process.platform`, with `--os` as the override. */
export function detectOs(platform: NodeJS.Platform = process.platform): Os {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

export function parseOs(value: string): Os {
  if (value === 'macos' || value === 'linux' || value === 'windows') return value;
  throw new CliError(`unknown --os value: ${value} (expected macos, linux or windows)`, 2);
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

/** `~/.config/knowledge/config.json` on every OS: one path a person can find and audit. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeDir(env), '.config', 'knowledge', 'config.json');
}

/** Binding roots and lookups must name an existing, readable and traversable directory. */
export function canonicalDirectory(directory: string): string | null {
  if (!path.isAbsolute(directory)) return null;
  try {
    const real = fs.realpathSync.native(directory);
    if (!fs.statSync(real).isDirectory()) return null;
    fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK);
    return real;
  } catch {
    return null;
  }
}

/** `~/x` → `/home/me/x`; anything else is unchanged. */
export function expandHome(input: string, env: NodeJS.ProcessEnv = process.env): string {
  if (input === '~') return homeDir(env);
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(homeDir(env), input.slice(2).replace(/\\/g, '/'));
  return input;
}

export interface SplitPath {
  /** Under the person's home directory (global scope), or relative to the repository (project scope). */
  home: boolean;
  /** POSIX-separated path segments below that root. */
  rel: string;
}

/**
 * Split the path a plan resolved (`$HOME/...`, `%USERPROFILE%\...` or a
 * repo-relative path) into the root and the relative part, so the writer can
 * join it with this machine's real home/repository while the report keeps the
 * portable spelling.
 */
export function splitPlannedPath(planned: string): SplitPath {
  for (const prefix of ['$HOME', '%USERPROFILE%', '~']) {
    if (planned === prefix) return { home: true, rel: '' };
    if (planned.startsWith(`${prefix}/`) || planned.startsWith(`${prefix}\\`)) {
      return { home: true, rel: planned.slice(prefix.length + 1).replace(/\\/g, '/') };
    }
  }
  return { home: false, rel: planned.replace(/\\/g, '/').replace(/^\.\//, '') };
}

/** The absolute path on this machine for a planned destination. */
export function absolutePlannedPath(planned: string, ctx: { env?: NodeJS.ProcessEnv; repoRoot?: string | null }): string {
  const split = splitPlannedPath(planned);
  if (split.home) return split.rel ? path.join(homeDir(ctx.env), ...split.rel.split('/')) : homeDir(ctx.env);
  if (!ctx.repoRoot) throw new CliError(`project-scope path ${planned} needs a git repository (run inside one, or use a global scope)`);
  return path.join(ctx.repoRoot, ...split.rel.split('/'));
}

/** The portable spelling the report and the ledger show: `~/.claude.json` or `.mcp.json`. */
export function displayPlannedPath(planned: string): string {
  const split = splitPlannedPath(planned);
  return split.home ? (split.rel ? `~/${split.rel}` : '~') : split.rel;
}

/** Refuse links (including dangling ones) anywhere below the chosen home or repository. */
export function safeFile(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || parts.includes('..')) return false;
  let current = root;
  return parts.every((segment, i) => {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    return !stat || (i === parts.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory());
  });
}
