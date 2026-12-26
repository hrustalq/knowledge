import * as fs from 'node:fs';
import * as path from 'node:path';
import { gt } from 'semver';
import { harnessOf } from '@knowledge/setup/harness';
import type { Parsed } from './args.js';
import { readConfig, type ConfigFile } from './config.js';
import { CliError } from './errors.js';
import { clean, describe, inventory } from './inventory.js';
import { cliRelease, reviewer, type Proposal, type Review } from './mcp-review.js';
import { editServer, record } from './mcp-file.js';
import { canonicalDirectory, configPath, detectOs, homeDir, parseOs } from './paths.js';
import { commitRevisions, restore, snapshot, type Revision } from './recovery.js';
import type { Reporter } from './report.js';
import * as prompts from './prompts.js';

interface CommandContext {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof globalThis.fetch;
}

function validateConfig(raw: string | null) {
  if (!raw) return;
  const data = JSON.parse(raw);
  if (![1, 2].includes(data.version) || !record(data.profiles) || typeof data.activeProfile !== 'string' ||
      !data.activeProfile || !Array.isArray(data.installs) ||
      Object.values(data.profiles).some(p => !record(p) || (p.url !== undefined && typeof p.url !== 'string')) ||
      data.installs.some((e: unknown) => !record(e) || typeof e.profile !== 'string' || typeof e.harness !== 'string' ||
        typeof e.path !== 'string' || (e.scope === 'global' ? e.repoRoot !== null :
          e.scope !== 'project' || typeof e.repoRoot !== 'string' || !path.isAbsolute(e.repoRoot)) ||
        (e.part === 'mcp' && typeof e.marker !== 'string'))) {
    throw new CliError('Invalid profile or install ledger. Repair the private config before migration.');
  }
}

export function reviewConfig(env: NodeJS.ProcessEnv) {
  const file = configPath(env);
  const before = snapshot(homeDir(env), file);
  const cfg = readConfig(file);
  validateConfig(before);
  return { before, cfg };
}

function verifyHookRuntime(cfg: ConfigFile, env: NodeJS.ProcessEnv) {
  if (cfg.version === 2 || !cfg.installs.some(e => e.part === 'memory-hooks')) return;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const file = path.join(dir, process.platform === 'win32' ? 'knowledge.cmd' : 'knowledge');
    if (!fs.existsSync(file)) continue;
    const binary = process.argv[1] && fs.realpathSync(process.argv[1]);
    const installed = process.platform === 'win32'
      ? path.join(dir, 'node_modules', '@hrustalq', 'knowledge-cli', 'dist', 'index.js') : file;
    if (binary && fs.existsSync(installed) && fs.realpathSync(installed) === binary) return;
    break;
  }
  throw new CliError('Hooks need the new CLI on PATH. Upgrade your global installation and run knowledge migrate from that binary.');
}

function planRevisions(proposals: Proposal[], cfg: ConfigFile, env: NodeJS.ProcessEnv, before: string | null) {
  const changes = new Map<string, Revision>();
  for (const { entry, next, ledger, snippet } of proposals) {
    const owner = entry.owners.at(0);
    if (owner) cfg.installs[cfg.installs.indexOf(owner)] = ledger;
    else cfg.installs.push(ledger);
    const text = changes.get(entry.file)?.after ?? entry.text!;
    if (JSON.stringify(next) === JSON.stringify(entry.server)) continue;
    let after: string;
    try {
      after = editServer(text, entry.harness, entry.name, next, snippet);
    } catch {
      throw new CliError('Cannot safely edit this configuration. Review custom tables and settings manually.');
    }
    changes.set(entry.file, { root: entry.root, file: entry.file, before: entry.text!, after });
  }
  const after = JSON.stringify({ ...cfg, version: 2 }, null, 2) + '\n';
  return [...changes.values(), { root: homeDir(env), file: configPath(env), before, after }];
}

function printRows(reporter: Reporter, rows: Review['row'][]) {
  for (const row of rows) {
    const detail = row.reason ?? row.fields?.join(', ') ?? '';
    reporter.line([row.status.padEnd(11), row.harness, row.name, row.transport, row.disabled ? 'disabled' : '',
      row.profile, row.version && 'v' + row.version, row.deployment === 'behind' ? '(server behind latest release)' : '', detail].filter(Boolean).join('  '));
    reporter.line('  ' + row.id + '  ' + row.file + (row.repoRoot ? '  (' + row.repoRoot + ')' : '  (global)'));
  }
}

export async function mcpCommand(parsed: Parsed, reporter: Reporter, ctx: CommandContext, interactive: boolean) {
  try {
    return await execute(parsed, reporter, ctx, interactive);
  } catch (err) {
    const message = err instanceof CliError ? clean(err.message) : 'Cannot read or update configuration. Check file permissions and retry.';
    const code = err instanceof CliError ? err.exitCode : 1;
    if (parsed.flags.json) reporter.document({ error: message });
    else reporter.error(message);
    return code;
  }
}

async function execute({ command, flags, positionals }: Parsed, reporter: Reporter, ctx: CommandContext, interactive: boolean) {
  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  const fetcher = ctx.fetch ?? globalThis.fetch;
  const migrate = command === 'migrate';
  const [sub, id] = positionals;
  const action = migrate ? 'migrate' : sub;
  if (migrate && sub === 'restore' && id && positionals.length === 2) {
    const files = restore(env, id, true).map(clean);
    if (!flags.json) for (const file of files) reporter.line('Restore ' + file);
    if (!flags.dryRun && files.length) {
      if (!flags.yes && !interactive) throw new CliError('Pass --yes to confirm restore.', 2);
      if (!flags.yes && !await prompts.askConfirm('Restore these files?', false)) return 130;
      restore(env, id, false);
    }
    if (flags.json) reporter.document({ files, dryRun: Boolean(flags.dryRun) });
    else reporter.line(String(files.length) + (flags.dryRun ? ' files to restore' : ' files restored'));
    return 0;
  }
  if (!action || !['list', 'check', 'update', 'migrate'].includes(action) || positionals.length !== (migrate ? 0 : 1) ||
      (!migrate && action === 'migrate') || (!migrate && flags.adopt) || (flags.repo && flags.root) ||
      (flags.allManaged && (flags.entry || flags.repo || flags.adopt || action !== 'update')) ||
      (flags.entry && flags.adopt) || flags.harness?.some(h => !harnessOf(h)))
    throw new CliError('Use mcp list|check|update or migrate [restore <id>]. Choose --root or --repo.', 2);
  const allowed = ['root', 'repo', 'harness', 'profile', 'os', 'json', 'yes', 'dryRun', 'entry', 'adopt', 'allManaged'];
  if (Object.keys(flags).some(key => !allowed.includes(key))) throw new CliError('Unsupported option. Use a saved profile and explicit targets.', 2);
  const writing = action === 'update' || migrate;
  const ids = flags.adopt ?? flags.entry;
  if (writing && !interactive && !flags.dryRun && (!flags.yes || (!ids && !flags.repo && !flags.allManaged)))
    throw new CliError('Preview with --dry-run. Apply with --yes and --repo, --entry, --all-managed or migrate --adopt <id>.', 2);

  const { before, cfg } = reviewConfig(env);
  if (flags.profile && !Object.hasOwn(cfg.profiles, flags.profile)) throw new CliError('Unknown profile. Configure it first with knowledge init.', 2);
  const os = flags.os ? parseOs(flags.os) : detectOs();
  const scan = inventory(cfg, flags, env, cwd, os);
  const entries = scan.entries.filter(e => (!ids || ids.includes(e.id)) &&
    (!flags.profile || !e.owners.length || e.owners.some(o => o.profile === flags.profile)));
  if (ids?.some(key => !entries.some(e => e.id === key))) throw new CliError('Entry not found. Include the same --root or --repo used for discovery.', 2);
  const summary = { roots: scan.roots, issues: scan.issues };
  if (!flags.json) {
    reporter.line(scan.roots.length + ' project locations, ' + entries.length + ' MCP entries');
    for (const issue of scan.issues) reporter.line(issue.reason + '  ' + issue.path);
  }
  if (action === 'list') {
    const rows = entries.map(describe);
    if (flags.json) reporter.document({ ...summary, entries: rows });
    else printRows(reporter, rows);
    return scan.issues.length ? 1 : 0;
  }

  const release = cliRelease(fetcher);
  const inspect = reviewer(cfg, os, env, fetcher, flags.profile);
  const results: Review[] = [];
  for (const entry of entries) results.push(await inspect(entry));
  const cli = await release;
  const rows = results.map(r => r.row);
  for (const row of rows) {
    if (row.version && cli.latest) row.deployment = gt(cli.latest, row.version) ? 'behind' : 'current';
  }
  if (!flags.json) {
    reporter.line('CLI ' + cli.running + '   latest ' + (cli.latest ?? 'unknown'));
    if (cli.status === 'outdated') reporter.line('Run npx @hrustalq/knowledge-cli@latest init. For npm global hooks run npm install --global @hrustalq/knowledge-cli@latest.');
    printRows(reporter, rows);
  }
  let picks = results.flatMap(r => r.proposal && (flags.adopt ? r.row.status === 'adoptable' :
    r.row.status === 'outdated' || (migrate && !ids && (interactive || flags.dryRun))) ? [r.proposal] : []);
  if (writing && ids && results.some(r => flags.adopt ? r.row.status !== 'adoptable' : !['current', 'outdated'].includes(r.row.status)))
    throw new CliError('Selected entry cannot be updated or adopted. Run mcp check to inspect it.');
  if (writing && interactive && !flags.dryRun && picks.length) {
    const selected = await prompts.askMulti('Select changes. Adoption gives Knowledge ownership until uninstall.', picks.map(p => ({
      value: p.entry.id, label: clean((p.entry.owners.length ? 'Update ' : 'Adopt ') + p.entry.name + ' in ' + p.entry.file),
    })));
    picks = picks.filter(p => selected.includes(p.entry.id));
  }
  let runId: string | undefined;
  if (writing && picks.length) {
    const changes = planRevisions(picks, cfg, env, before);
    if (!flags.dryRun) {
      if (interactive && picks.some(p => p.entry.scope === 'global')) reporter.line('Global entries affect every project using that client.');
      if (interactive && !await prompts.askConfirm('Apply selected changes and save config v2? Older CLIs cannot read v2.', false)) return 130;
      verifyHookRuntime(cfg, env);
      for (const p of picks) {
        const e = p.entry;
        if (e.repoRoot && canonicalDirectory(e.repoRoot) !== e.repoRoot) throw new CliError('Repository changed during review.');
        if (snapshot(e.root, e.file) !== e.text) throw new CliError('Client file changed during review.');
      }
      runId = commitRevisions(env, changes);
    }
  }
  const selected = writing ? picks.map(p => p.entry.id) : [];
  if (runId) for (const row of rows) {
    if (selected.includes(row.id)) row.applied = row.status === 'adoptable' ? 'adopted' : 'updated';
  }
  if (flags.json) reporter.document({ ...summary, cli, entries: rows, selected, dryRun: Boolean(flags.dryRun), runId });
  else if (writing) {
    reporter.line(String(selected.length) + (flags.dryRun ? ' proposed changes' : ' entries updated'));
    if (runId) reporter.line('Restart affected clients. Undo with knowledge migrate restore ' + runId);
  }
  const failed = rows.some(r => ['missing', 'conflict', 'unknown', 'manual'].includes(r.status) ||
    (action === 'check' && r.status === 'outdated'));
  return failed || scan.issues.length ? 1 : 0;
}
