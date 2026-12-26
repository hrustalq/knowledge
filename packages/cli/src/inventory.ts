import * as fs from 'node:fs';
import * as path from 'node:path';
import { HARNESSES, type Os } from '@knowledge/setup/harness';
import { scopeTarget } from '@knowledge/setup/plan';
import { skillHash } from './apply.js';
import type { Flags } from './args.js';
import { isStaleBinding, type ConfigFile, type LedgerEntry } from './config.js';
import { findRepoRoot } from './git.js';
import { canonicalDirectory, displayPlannedPath, expandHome, homeDir, safeFile } from './paths.js';
import { endpoint, parseClient, record, serverMap, type Fields, type Location } from './mcp-file.js';

export interface Source extends Location {
  file: string;
  root: string;
  writable: boolean;
}
export interface Entry extends Source {
  id: string;
  name: string;
  owners: LedgerEntry[];
  server?: Fields;
  text?: string;
}

export function clean(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, '?');
}

function origins(os: Os, project: boolean) {
  const scope = project ? 'project' : 'global';
  const paths = HARNESSES.flatMap(h => {
    const target = scopeTarget(h, 'mcp', scope, os);
    if (!target.supported) return [];
    return [{ harness: h.id, path: displayPlannedPath(target.path), writable: ['toml', 'json'].includes(h.mcp.format) }];
  });
  const extra = project ? [
    ['windsurf', '.devin/mcp_config.json'], ['vscode', '.vscode/mcp.json'], ['antigravity', '.agents/mcp_config.json'], ['codex', '.codex/config.toml'],
    ['opencode', 'opencode.jsonc'], ['zed', '.zed/settings.json'],
  ] : [
    ['opencode', '~/.config/opencode/opencode.jsonc'], ['windsurf', '~/.codeium/windsurf/mcp_config.json'],
    ['vscode', os === 'macos' ? '~/Library/Application Support/Code/User/mcp.json' :
      os === 'windows' ? '~/AppData/Roaming/Code/User/mcp.json' : '~/.config/Code/User/mcp.json'],
  ];
  if (!project && os === 'windows') extra.push(['claude-desktop', '~/AppData/Roaming/Claude/claude_desktop_config.json']);
  for (const [harness, file] of extra) paths.push({ harness: harness!, path: file!, writable: false });
  return paths;
}

const ignore = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'vendor', '.cache', '.next', '.turbo']);
const MAX_FILES = 20_000;
const MAX_SIZE = 4 * 1024 * 1024;

export function inventory(cfg: ConfigFile, flags: Flags, env: NodeJS.ProcessEnv, cwd: string, os: Os) {
  const roots = new Set<string>();
  const sources = new Map<string, Source>();
  const issues: { path: string; reason: string }[] = [];
  const issue = (file: string, reason: string) => issues.push({ path: clean(file), reason });
  const local = origins(os, true);
  const home = homeDir(env);
  const exact = Boolean(flags.repo?.length);
  const absolute = (p: string) => path.resolve(cwd, expandHome(p, env));

  function addRoot(dir: string) {
    const real = canonicalDirectory(dir);
    if (real && !fs.lstatSync(dir).isSymbolicLink()) roots.add(real);
    else issue(dir, 'stale-or-linked-root');
  }

  if (!exact) {
    const current = findRepoRoot(cwd);
    if (current) addRoot(current);
    for (const entry of cfg.installs) if (entry.repoRoot) addRoot(entry.repoRoot);
    for (const binding of cfg.bindings) {
      if (isStaleBinding(binding)) issue(binding.root, 'stale-binding');
      else addRoot(findRepoRoot(binding.root) ?? binding.root);
    }
  }
  for (const dir of flags.repo ?? []) addRoot(absolute(dir));

  // Walk selected parents once. Probe known paths only where a repo or client directory exists.
  const seen = new Set<string>();
  const hints = new Set(local.map(o => o.path.split('/')[0]));
  const queue = exact ? [] : [...(cfg.scanRoots ?? []), ...(flags.root ?? []).map(absolute)];
  while (queue.length) {
    const dir = queue.pop()!;
    if (seen.has(dir)) continue;
    if (seen.size >= MAX_FILES) {
      issue(dir, 'scan-limit');
      break;
    }
    seen.add(dir);
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) {
        issue(dir, 'linked-root');
        continue;
      }
      const children = fs.readdirSync(dir, { withFileTypes: true });
      if (children.some(e => e.name === '.git' || hints.has(e.name))) addRoot(dir);
      for (const child of children) {
        if (child.isDirectory() && !ignore.has(child.name)) queue.push(path.join(dir, child.name));
      }
    } catch {
      issue(dir, 'unreadable-directory');
    }
  }

  const ledger = cfg.installs.filter(e => e.part === 'mcp');
  const canonicalRoots = new Map(ledger.map(e => [e.repoRoot, e.repoRoot && canonicalDirectory(e.repoRoot)]));
  function collect(root: string, project: boolean) {
    for (const origin of project ? local : origins(os, false)) {
      if (flags.harness && !flags.harness.includes(origin.harness)) continue;
      const file = path.join(root, origin.path.replace(/^~\//, ''));
      const source: Source = { ...origin, file, root, scope: project ? 'project' : 'global', repoRoot: project ? root : null };
      if (!project && origin.harness === 'deepseek' && env.DSH_HOME) {
        source.root = absolute(env.DSH_HOME);
        source.file = path.join(source.root, 'cordis.patch.yml');
      }
      sources.set(source.file, source);
    }
  }
  if (!exact) collect(home, false);
  for (const dir of roots) collect(dir, true);

  // User-level Claude Code and Codex configs also remember projects outside the
  // selected parents. Probe only those exact local folders, never their children.
  function rememberProject(dir: string) {
    if (!path.isAbsolute(dir) || roots.size >= MAX_FILES) return;
    const real = canonicalDirectory(dir);
    if (!real || roots.has(real) || fs.lstatSync(dir).isSymbolicLink()) return;
    roots.add(real);
    collect(real, true);
  }

  const entries: Entry[] = [];
  const matched = new Set<LedgerEntry>();
  let bytes = 0;
  for (const src of sources.values()) {
    const owned = ledger.filter(e => e.harness === src.harness && e.scope === src.scope &&
      canonicalRoots.get(e.repoRoot) === src.repoRoot && e.path === src.path);
    owned.forEach(e => matched.add(e));
    let text: string | undefined;
    const names = new Set<string>();
    function add(name: string, server?: Fields, nested?: string) {
      const owners = nested ? [] : owned.filter(e => e.marker === name);
      const id = skillHash(JSON.stringify([src.file, nested, serverMap(src.harness), name])).slice(0, 20);
      entries.push({ ...src, ...(nested ? { writable: false, repoRoot: nested, scope: 'project' as const } : {}),
        name, id, owners, server, text });
      if (!nested) names.add(name);
    }
    function readMap(doc: Fields, nested?: string) {
      const map = doc[serverMap(src.harness)];
      if (map === undefined) return;
      if (!record(map)) throw new Error();
      for (const [name, value] of Object.entries(map)) {
        if (!record(value)) issue(src.file, 'invalid-entry');
        add(name, record(value) ? value : {}, nested);
      }
    }
    try {
      const stat = fs.lstatSync(src.file, { throwIfNoEntry: false });
      if (stat) {
        if (!safeFile(src.root, src.file)) issue(src.file, 'unsafe-path');
        else if (stat.size > MAX_SIZE || (bytes += stat.size) > 64 * 1024 * 1024) issue(src.file, 'size-limit');
        else {
          text = fs.readFileSync(src.file, 'utf8');
          const doc = parseClient(text, src.harness);
          readMap(doc);
          if (src.scope === 'global' && ['claude-code', 'codex'].includes(src.harness) && record(doc.projects)) {
            for (const [dir, project] of Object.entries(doc.projects)) {
              if (!dir || !record(project)) continue;
              rememberProject(dir);
              if (src.harness === 'claude-code') readMap(project, dir);
            }
          }
        }
      }
    } catch {
      issue(src.file, 'unreadable-config');
    }
    for (const e of owned) if (e.marker && !names.has(e.marker)) add(e.marker);
  }
  for (const entry of ledger) {
    if (matched.has(entry) || (exact && !roots.has(canonicalRoots.get(entry.repoRoot) ?? '')) ||
        (flags.harness && !flags.harness.includes(entry.harness))) continue;
    issue(entry.path, 'unresolved-ledger-location');
  }
  entries.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
  return { entries, issues, roots: [...roots].sort().map(clean) };
}

// The parsed document, connection URLs, commands and credential-bearing fields stay private.
export function describe(e: Entry) {
  const server = e.server;
  const transport = !server ? 'missing' : server.command ? 'stdio' : endpoint(server) ? 'http' : 'unknown';
  return {
    id: e.id, file: clean(e.file), repoRoot: e.repoRoot && clean(e.repoRoot), scope: e.scope,
    harness: e.harness, name: clean(e.name), transport, disabled: server?.enabled === false || server?.disabled === true,
    profile: e.owners.length === 1 ? clean(e.owners[0]!.profile) : null,
    status: !server ? 'missing' : e.owners.length > 1 ? 'conflict' : e.owners.length ? 'managed' : 'unmanaged',
  };
}
