import { lstat, readFile } from 'node:fs/promises';
import { job, reply } from './protocol.js';
import { runSandbox } from './runsc.js';

const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop.abort());
process.stdout.on('error', () => stop.abort());

try {
  process.umask(0o022);
  const ledger = '/var/lib/knowledge-runner/seen';
  for (const directory of [ledger, '/etc/knowledge-runner', '/run/knowledge-runner']) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o077)) throw new Error();
  }
  const file = '/etc/knowledge-runner/broker.key';
  const info = await lstat(file);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o077) || info.size !== 32) throw new Error();
  const key = await readFile(file);
  const result = await job(process.stdin, stop, key, ledger, runSandbox);
  if (result && !stop.signal.aborted) process.stdout.end(reply(result));
  else process.exitCode = 1;
} catch {
  process.exitCode = 1;
} finally {
  process.stdin.pause();
}
