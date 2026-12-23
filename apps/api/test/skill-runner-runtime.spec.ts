import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { runSandbox } from '../runner/runsc.js';
import { fixture } from './skill-runner-fixture.js';

const fake = vi.hoisted(() => ({
  exec: vi.fn(), spawn: vi.fn(), pin: vi.fn(), attest: vi.fn(), bundle: vi.fn(),
  kill: vi.fn(), clean: vi.fn(),
}));
vi.mock('node:child_process', () => ({
  spawn: fake.spawn, execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: fake.exec }),
}));
vi.mock('node:fs/promises', () => ({
  writeFile: fake.kill, rm: fake.clean, mkdtemp: async () => '/private/job', rmdir: async () => {},
}));
vi.mock('../runner/oci.js', () => ({
  pinned: fake.pin, supportedHost: () => true, attest: fake.attest, bundle: fake.bundle,
  RUNSC: '/usr/local/bin/runsc', imagePath: () => '/image',
}));

const unavailable = { status: 'unavailable', reason: 'isolation-unavailable' };
const privateError = new Error('private exception');
let fail: string;
let pipes: PassThrough[];
let controls: string[];
let stop: AbortController;
beforeEach(() => {
  vi.resetAllMocks();
  stop = new AbortController();
  controls = [];
  fail = '';
  pipes = [new PassThrough(), new PassThrough(), new PassThrough()];
  fake.kill.mockImplementation(async () => {
    for (const pipe of pipes.slice(1)) if (!pipe.writableEnded) pipe.end();
  });
  fake.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, ...pipes], kill: vi.fn() });
    queueMicrotask(() => child.emit('exit', fail === 'create' ? 1 : 0));
    return child;
  });
  fake.exec.mockImplementation(async (_binary: string, args: string[], { signal }: { signal: AbortSignal }) => {
    const command = args.find(a => ['--version', 'start', 'wait', 'delete'].includes(a))!;
    controls.push(command);
    if (command === fail) throw privateError;
    if (command === '--version') return { stdout: fail === 'runc' ? 'runc version 1' : 'runsc version test' };
    if (command !== 'wait') return {};
    pipes[1].write(Buffer.from([255, 0]));
    pipes[1].write(Buffer.alloc(200_000, 1));
    pipes[2].write('abcd');
    if (fail === 'timeout' || fail === 'cancel') {
      if (fail === 'cancel') stop.abort();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve));
      throw new DOMException('', 'AbortError');
    }
    return { stdout: JSON.stringify({ id: args.at(-1), exitStatus: fail === 'bad exit' ? 256 : 23 }) };
  });
});

function run(timeoutMs = 5000) {
  return runSandbox({ ...fixture(), outputBytes: 4, timeoutMs }, stop.signal);
}

it('uses only the pinned runsc with no inherited env, writes stdin once and returns independent prefixes', async () => {
  let input = '';
  pipes[0].on('data', chunk => { input += chunk; });
  const result = await run();
  expect(input).toBe('input\n');
  expect(pipes[0].writableEnded).toBe(true);
  expect(result).toEqual({
    status: 'exit', exitCode: 23, stdout: { bytes: new Uint8Array([255, 0, 1, 1]), truncated: true },
    stderr: { bytes: new Uint8Array(Buffer.from('abcd')), truncated: false },
  });
  expect(fake.spawn).toHaveBeenCalledWith('/usr/local/bin/runsc',
    expect.arrayContaining(['--network=none', '--directfs=false', 'create']), expect.objectContaining({ env: {} }));
  expect(controls).toEqual(['--version', 'start', 'wait', 'delete']);
  expect(fake.kill).toHaveBeenCalled();
  expect(fake.clean).toHaveBeenCalledOnce();
});

it('fails before create on missing or untrusted isolation and distinguishes a missing supported image', async () => {
  fake.pin.mockRejectedValueOnce(privateError);
  expect(await run()).toEqual(unavailable);
  fail = 'runc';
  expect(await run()).toEqual(unavailable);
  fail = '';
  fake.pin.mockResolvedValueOnce('hash').mockRejectedValueOnce({ code: 'ENOENT', path: '/image' });
  expect(await run()).toEqual({ status: 'unavailable', reason: 'runtime-unavailable' });
  fake.pin.mockResolvedValueOnce('hash').mockRejectedValueOnce(privateError);
  expect(await run()).toEqual(unavailable);
  expect(fake.spawn).not.toHaveBeenCalled();
});

it.each(['bundle', 'create', 'attest', 'start', 'wait', 'bad exit', 'delete', 'cancel'])(
  'cleans up and suppresses exceptions on %s failure', async mode => {
    fail = mode;
    if (mode === 'attest') fake.attest.mockRejectedValueOnce(privateError);
    if (mode === 'bundle') fake.bundle.mockRejectedValueOnce(privateError);
    expect(await run()).toEqual(unavailable);
    if (['bundle', 'attest', 'create'].includes(mode)) expect(controls).not.toContain('start');
    if (mode !== 'bundle') {
      expect(controls.at(-1)).toBe('delete');
      expect(fake.kill).toHaveBeenCalledWith(expect.stringMatching(/\/skill-.*\/cgroup.kill$/), '1');
    }
    expect(fake.clean).toHaveBeenCalledOnce();
  });

it('kills the sandbox at the deadline and preserves partial output', async () => {
  fail = 'timeout';
  expect(await run(40)).toMatchObject({
    status: 'timeout', stdout: { truncated: true }, stderr: { bytes: new Uint8Array(Buffer.from('abcd')), truncated: false },
  });
  expect(controls.at(-1)).toBe('delete');
  expect(fake.kill).toHaveBeenCalled();
  expect(fake.clean).toHaveBeenCalledOnce();
});

it('times out during staging without creating a guest', async () => {
  fake.bundle.mockImplementation(async (_dir, _id, _request, signal) => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve));
    signal.throwIfAborted();
  });
  expect(await run(40)).toMatchObject({ status: 'timeout' });
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(fake.clean).toHaveBeenCalledOnce();
});
