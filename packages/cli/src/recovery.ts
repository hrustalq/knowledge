import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { skillHash } from './apply.js';
import { CliError } from './errors.js';
import { configPath, homeDir, safeFile } from './paths.js';

export interface Revision {
  root: string;
  file: string;
  before: string | null;
  after: string;
}

interface Backup extends Omit<Revision, 'after'> {
  hash: string;
  mode: number;
}

function journal(env: NodeJS.ProcessEnv, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new CliError('Invalid recovery ID', 2);
  const file = path.join(path.dirname(configPath(env)), 'recovery', id + '.json');
  if (!safeFile(homeDir(env), file)) throw new CliError('Unsafe recovery path');
  return file;
}

export function snapshot(root: string, file: string) {
  if (!safeFile(root, file)) throw new CliError('Unsafe path. Check links and permissions.');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function replace(change: Backup, expected: string | null, next: string | null) {
  const { file, root } = change;
  if (snapshot(root, file) !== expected) throw new CliError('File changed since review. Run the check again.');
  if (next === null) {
    fs.unlinkSync(file);
    return;
  }
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(temp, change.mode);
    if (snapshot(root, file) !== expected) throw new CliError('Concurrent edit. Check the file and retry.');
    fs.renameSync(temp, file);
    if (snapshot(root, file) !== next) throw new CliError('Could not verify written file');
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The private journal exists before the first rename. A crash at any point leaves a replayable restore.
export function commitRevisions(env: NodeJS.ProcessEnv, changes: Revision[]) {
  const id = randomUUID();
  const file = journal(env, id);
  const backups: Backup[] = changes.map(({ root, file, before, after }) => {
    if (snapshot(root, file) !== before) throw new CliError('File changed since review. Run the check again.');
    const mode = file === configPath(env) || !before ? 0o600 : fs.statSync(file).mode & 0o777;
    return { root, file, before, mode, hash: skillHash(after) };
  });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(backups), { mode: 0o600, flag: 'wx', flush: true });
  try {
    changes.forEach((change, i) => replace(backups[i]!, change.before, change.after));
  } catch {
    try {
      restore(env, id, false);
    } catch {
      throw new CliError('Update interrupted. Review changes with knowledge migrate restore ' + id + ' --dry-run');
    }
    throw new CliError('Update failed. Original files restored.');
  }
  return id;
}

export function restore(env: NodeJS.ProcessEnv, id: string, dryRun: boolean) {
  const file = journal(env, id);
  if (!fs.existsSync(file)) throw new CliError('Unknown recovery ID');
  const backups: Backup[] = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pending: { backup: Backup; current: string }[] = [];
  for (const backup of backups) {
    const current = snapshot(backup.root, backup.file);
    if (current === backup.before) continue;
    if (current === null || skillHash(current) !== backup.hash)
      throw new CliError('A file changed after this run. Restore refused to protect later edits.');
    pending.push({ backup, current });
  }
  if (!dryRun) for (const { backup, current } of pending) replace(backup, current, backup.before);
  return pending.map(p => p.backup.file);
}
