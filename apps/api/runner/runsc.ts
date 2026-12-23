import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { SkillScriptRequest, SkillScriptResult, SkillScriptStream } from '@knowledge/contracts/ai/skills';
import { attest, bundle, imagePath, pinned, RUNSC, supportedHost } from './oci.js';

const exec = promisify(execFile);
const isolated = { status: 'unavailable', reason: 'isolation-unavailable' } as const;
const missing = { status: 'unavailable', reason: 'runtime-unavailable' } as const;
const flags = [
  '--network=none', '--directfs=false', '--overlay2=none', '--platform=systrap',
  '--sandbox-creation-cpu-policy=1x', '--log=/dev/null', '--panic-log=/dev/null',
];

function prefix(limit: number) {
  const bytes = new Uint8Array(limit);
  let used = 0;
  let truncated = false;
  return {
    drain(chunk: Buffer) {
      const count = Math.min(limit - used, chunk.length);
      bytes.set(chunk.subarray(0, count), used);
      used += count;
      if (count < chunk.length) truncated = true;
    },
    result(): SkillScriptStream {
      return { bytes: bytes.subarray(0, used), truncated };
    },
  };
}

// Keep runsc diagnostics separate from guest descriptors. The create process
// exits before start, but the Sentry retains the three donated endpoints.
function create(args: string[], request: SkillScriptRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(RUNSC, args, {
    env: {}, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const ready = once(child, 'exit').then(([code]) => code === 0, () => false);
  if (!child.stdio?.at(5)) throw new Error();
  child.stdin?.end();
  child.stdout?.resume();
  child.stderr?.resume();
  const kill = () => child.kill('SIGKILL');
  signal.addEventListener('abort', kill, { once: true });
  const pipes = child.stdio.slice(3) as Duplex[];
  const [input, out, err] = pipes;
  const stdout = prefix(request.outputBytes);
  const stderr = prefix(request.outputBytes);
  const drained = Promise.all([out, err].map((stream, index) => {
    stream.on('data', (index ? stderr : stdout).drain);
    return finished(stream, { writable: false }).then(() => true, () => false);
  }));
  input.on('error', () => {}); // A guest can close stdin without reading.
  input.end(request.stdin);
  return {
    ready: ready.finally(() => signal.removeEventListener('abort', kill)),
    async output() {
      const timer = setTimeout(() => pipes.forEach(pipe => pipe.destroy()), 1000);
      try {
        if (!(await drained).every(Boolean)) throw new Error();
        return { stdout: stdout.result(), stderr: stderr.result() };
      } finally {
        clearTimeout(timer);
      }
    },
    close() { pipes.forEach(pipe => pipe.destroy()); },
  };
}

async function destroy(base: string[], id: string) {
  const group = '/sys/fs/cgroup/' + id;
  // Also cover interrupted create, before runsc has saved its state.
  function ignoreMissing(error: NodeJS.ErrnoException) {
    if (error.code !== 'ENOENT') throw error;
  }
  const kill = () => writeFile(group + '/cgroup.kill', '1').catch(ignoreMissing);
  try {
    await kill();
  } finally {
    try {
      await exec(RUNSC, [...base, 'delete', '--force', id], {
        env: {}, timeout: 7000, killSignal: 'SIGKILL', maxBuffer: 4096,
      });
    } finally {
      await kill();
      await rmdir(group).catch(ignoreMissing);
    }
  }
}

function timedOut(error: unknown, deadline: AbortSignal) {
  return deadline.aborted && error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
}

const empty = { bytes: new Uint8Array(), truncated: false };
const timeout = { status: 'timeout', stdout: empty, stderr: empty } as const;

async function launch(dir: string, request: SkillScriptRequest, signal: AbortSignal,
  deadline: AbortSignal): Promise<SkillScriptResult> {
  const id = 'skill-' + randomUUID();
  const base = [...flags, '--root=' + dir + '/state'];
  const control = { env: {}, signal, killSignal: 'SIGKILL', maxBuffer: 4096 } as const;
  let guest: ReturnType<typeof create> | undefined;
  let exitCode: number | undefined;
  try {
    try {
      await bundle(dir, id, request, signal);
      signal.throwIfAborted();
      try {
        guest = create([...base, 'create', '--bundle=' + dir, '--pid-file=' + dir + '/pid',
          '--pass-fd=3:0', '--pass-fd=4:1', '--pass-fd=5:2', id], request, signal);
        if (!await guest.ready) {
          signal.throwIfAborted();
          throw new Error();
        }
        await attest(dir, id, signal);
        signal.throwIfAborted();
        await exec(RUNSC, [...base, 'start', id], control);
        const { stdout } = await exec(RUNSC, [...base, 'wait', id], control);
        const result = JSON.parse(stdout);
        if (result.id !== id || !Number.isInteger(result.exitStatus) ||
            result.exitStatus < 0 || result.exitStatus > 255) throw new Error();
        exitCode = result.exitStatus;
      } finally {
        await destroy(base, id);
      }
    } catch (error) {
      if (!timedOut(error, deadline)) throw error;
    }
    if (!guest) return timeout;
    const streams = await guest.output();
    return exitCode === undefined ? { status: 'timeout', ...streams } : { status: 'exit', exitCode, ...streams };
  } finally {
    guest?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runSandbox(request: SkillScriptRequest, cancel: AbortSignal): Promise<SkillScriptResult> {
  if (!supportedHost()) return isolated;
  const deadline = AbortSignal.timeout(request.timeoutMs);
  const signal = AbortSignal.any([deadline, cancel]);
  try {
    await pinned(RUNSC, 'runsc', signal);
    const version = await exec(RUNSC, ['--version'], { env: {}, signal, killSignal: 'SIGKILL', maxBuffer: 4096 });
    if (!/^runsc version \S+/.test(version.stdout)) return isolated;
    const image = imagePath(request.interpreter);
    try {
      await pinned(image, request.interpreter, signal);
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code === 'ENOENT' && cause.path === image) return missing;
      throw error;
    }
    signal.throwIfAborted();
    const dir = await mkdtemp('/run/knowledge-runner/job-');
    return await launch(dir, request, signal, deadline);
  } catch (error) {
    if (timedOut(error, deadline)) return timeout;
    return isolated;
  }
}
