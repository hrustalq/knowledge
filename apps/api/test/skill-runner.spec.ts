import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type SkillScriptRequest, SKILL_SCRIPT_INTERPRETERS } from '@knowledge/contracts/ai/skills';
import { job, reply } from '../runner/protocol.js';
import { bundle } from '../runner/oci.js';
import { fixture, sign } from './skill-runner-fixture.js';

const key = randomBytes(32);
const execute = vi.fn(async () => ({ status: 'timeout', stdout: { bytes: new Uint8Array([255]), truncated: false },
  stderr: { bytes: new Uint8Array(), truncated: false } } as const));
let ledger: string;
beforeEach(async () => {
  ledger = await mkdtemp(tmpdir() + '/runner-');
  execute.mockClear();
});
afterEach(() => rm(ledger, { recursive: true, force: true }));

function submit(frame: Buffer) {
  const input = new PassThrough();
  const result = job(input, new AbortController(), key, ledger, execute);
  input.write(frame);
  return result;
}

it('authenticates fragmented input, preserves binary bytes and consumes an ID exactly once', async () => {
  const request = fixture('node', 'process.exit(0)', [['assets/raw', Buffer.from([255, 0, 1])]]);
  const frame = sign(key, request);
  const input = new PassThrough();
  const result = job(input, new AbortController(), key, ledger, execute);
  for (const byte of frame) input.write(Buffer.of(byte));
  const replies = await Promise.all([result, submit(frame)]);
  expect(replies.filter(Boolean)).toHaveLength(1);
  expect(await submit(frame)).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({
    resources: expect.arrayContaining([expect.objectContaining({ bytes: new Uint8Array([255, 0, 1]) })]),
  }), expect.anything());
  const encoded = reply(replies.find(Boolean)!);
  expect(encoded.readUInt32BE()).toBe(encoded.length - 4);
  expect(JSON.parse(encoded.subarray(4).toString()).stdout.bytes).toBe('/w==');
});

it('rejects wrong keys, stale IDs, tampering, oversized lengths, duplicate fields and trailing bytes', async () => {
  const request = fixture();
  const frame = sign(key, request);
  for (const offset of [4, 27, 28, 60, frame.length - 1]) {
    const altered = Buffer.from(frame);
    altered[offset] ^= 1;
    expect(await submit(altered)).toBeNull();
  }
  for (const bad of [Buffer.alloc(60, 255), Buffer.alloc(60), sign(randomBytes(32), request),
    sign(key, request, Date.now() - 31000), sign(key, request, Date.now() + 31000), Buffer.concat([frame, Buffer.of(0)])]) {
    expect(await submit(bad)).toBeNull();
  }
  for (const text of ['{', '{"argv":[],"argv":[]}', 'null']) {
    await submit(sign(key, request, Date.now(), () => text));
  }
  expect(execute).not.toHaveBeenCalled();
});

it('rejects missing fields, limits, unsafe Unicode, aliases and every descriptor substitution', async () => {
  const req = fixture();
  const bad = async (change: object) => {
    const result = await submit(sign(key, { ...req, ...change }));
    expect(result?.status).toBe('denied');
  };
  for (const field of ['timeoutMs', 'argv', 'outputBytes', 'stdin', 'entry', 'digest', 'interpreter']) {
    await bad({ [field]: undefined });
  }
  for (const change of [
    { timeoutMs: 0 }, { timeoutMs: 30001 }, { outputBytes: 65537 }, { outputBytes: 1.1 },
    { argv: Array(33).fill('') }, { argv: ['a'.repeat(4097)] }, { argv: ['a'.repeat(4096), ...Array(4).fill('b'.repeat(3073))] },
    { argv: ['\0'] }, { argv: ['\ud800'] }, { stdin: '\udfff' }, { stdin: 'x'.repeat(65537) },
    { interpreter: 'node' }, { interpreter: 'bash' }, { digest: '0'.repeat(64) }, { command: 'sh' },
    { resources: req.resources.slice(1) }, { resources: [...req.resources].reverse() },
    { resources: [...req.resources, req.resources[0]] }, { resources: Array(1001).fill(req.resources[0]) },
    ...['mount', 'env', 'image', 'permitted', 'runtime', 'executable'].map(k => ({ [k]: true })),
  ]) await bad(change);
  for (const change of [
    { path: 'scripts/../x.py' }, { path: 'SKILL.MD' }, { path: 'SKILL.md/sub' },
    { path: 'scripts/sub/Main.py' }, { path: '/etc/passwd' }, { kind: 'other' },
    { mediaType: 'text/plain' }, { executable: true }, { size: 9 }, { sha256: '0'.repeat(64) },
    { link: 'target' }, { type: 'special' },
  ]) {
    const entry = { ...req.entry, ...change };
    await bad({ entry });
    await bad({ resources: req.resources.map(r => r.file.path === req.entry.path ? { ...r, file: entry } : r) });
  }
  for (const change of [{ type: 'symlink' }, { path: 'other' }, { bytes: Buffer.from('Changed') }]) {
    await bad({ resources: [{ ...req.resources[0], ...change }, ...req.resources.slice(1)] });
  }
  expect(await submit(sign(key, fixture('sh', '#!/bin/bash\necho x')))).toEqual({ status: 'denied', reason: 'incompatible-shebang' });
  expect(await submit(sign(key, fixture('node', 'x\0')))).toEqual({ status: 'denied', reason: 'unsupported-source' });
  expect(execute).not.toHaveBeenCalled();
});

it('accepts inclusive caps together and refuses the next resource byte', async () => {
  const req = fixture();
  const used = req.resources.reduce((n, r) => n + r.bytes.length, 0);
  const max = 2 ** 21;
  const extra: [string, Buffer][] = Array.from({ length: 997 }, (_, i) =>
    ['assets/' + i, Buffer.alloc(i < 8 ? max : 0)]);
  extra[7][1] = Buffer.alloc(max - used);
  const full = { ...fixture('python3', 'print(1)', extra), timeoutMs: 30000, outputBytes: 65536,
    argv: [...Array(4).fill('é'.repeat(2048)), ...Array(28).fill('')], stdin: 'é'.repeat(32768) };
  expect((await submit(sign(key, full)))?.status).toBe('timeout');
  for (const [base, path, size] of [[req, 'SKILL.md', max + 1], [full, 'assets/8', 1]] as const) {
    const resources = base.resources.map(r => r.file.path === path
      ? { file: { ...r.file, size }, bytes: Buffer.alloc(size) } : r);
    expect((await submit(sign(key, { ...base, resources })))?.status).toBe('denied');
  }
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(['end', 'close', 'cancel', 'signal'])('aborts active work on %s and redacts errors', async mode => {
  const input = new PassThrough();
  const stop = new AbortController();
  const run = vi.fn(async (_: SkillScriptRequest, signal: AbortSignal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve));
    throw new Error('private diagnostic');
  });
  const result = job(input, stop, key, ledger, run);
  input.write(sign(key, fixture()));
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  if (mode === 'end') input.end();
  if (mode === 'close') input.destroy();
  if (mode === 'cancel') input.write('x');
  if (mode === 'signal') stop.abort();
  expect(await result).toBeNull();
});

it.each(SKILL_SCRIPT_INTERPRETERS)('stages only verified package bytes and fixed OCI settings for %s', async name => {
  const req = fixture(name);
  await bundle(ledger, 'test', req, new AbortController().signal);
  const spec = JSON.parse(await readFile(ledger + '/config.json', 'utf8'));
  const binary = { node: '/usr/bin/node', python3: '/usr/bin/python3', sh: '/bin/sh' }[name];
  expect(spec.process.args).toEqual([binary, '/package/' + req.entry.path, ...req.argv]);
  expect(spec.process.user.uid).toBe(65534);
  expect(spec.process.noNewPrivileges).toBe(true);
  expect(spec.process.capabilities.bounding).toEqual([]);
  expect(spec.root.readonly).toBe(true);
  expect(spec.linux.resources).toMatchObject({ cpu: { quota: 50000 }, memory: { limit: 268435456 }, pids: { limit: 128 } });
  expect(spec.mounts.filter((m: { type: string }) => m.type === 'bind')).toEqual([
    expect.objectContaining({ source: ledger + '/package', options: expect.arrayContaining(['ro', 'noexec']) }),
  ]);
  for (const { file, bytes } of req.resources) {
    const path = ledger + '/package/' + file.path;
    expect((await stat(path)).mode & 0o777).toBe(0o444);
    expect(await readFile(path)).toEqual(bytes);
  }
});
