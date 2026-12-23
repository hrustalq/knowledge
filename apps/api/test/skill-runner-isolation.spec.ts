import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { attest, pinned } from '../runner/oci.js';

const fs = vi.hoisted(() => ({ access: vi.fn(), text: vi.fn(), stat: vi.fn(), stream: vi.fn() }));
vi.mock('node:fs/promises', () => ({ access: fs.access, constants: { W_OK: 2 }, readFile: fs.text, lstat: fs.stat }));
vi.mock('node:fs', () => ({ createReadStream: fs.stream }));

const signal = new AbortController().signal;
const values: Record<string, string> = {
  '/job/pid': '42',
  '/proc/42/cgroup': '0::/job\n',
  '/etc/knowledge-runner/sentry.sha256': createHash('sha256').update('sentry').digest('hex'),
  '/sys/fs/cgroup/job/memory.max': '268435456',
  '/sys/fs/cgroup/job/memory.swap.max': '0',
  '/sys/fs/cgroup/job/cpu.max': '50000 100000',
  '/sys/fs/cgroup/job/pids.max': '128',
};

beforeEach(() => {
  fs.text.mockImplementation(async (path: string) => values[path]);
  fs.stat.mockResolvedValue({ uid: 0, mode: 0o644, isFile: () => true });
  fs.stream.mockImplementation(() => Readable.from([Buffer.from('sentry')]));
});

it('verifies the actual Sentry executable separately from the launcher and reads all limits', async () => {
  await attest('/job', 'job', signal);
  expect(fs.access).toHaveBeenCalledWith('/sys/fs/cgroup/job/cgroup.kill', 2);
  expect(fs.stream).toHaveBeenCalledWith('/proc/42/exe', { signal });
});

it.each(Object.keys(values))('refuses unexpected host evidence in %s', async key => {
  fs.text.mockImplementation(async (path: string) => path === key ? 'max' : values[path]);
  await expect(attest('/job', 'job', signal)).rejects.toThrow();
});

it('refuses a substituted Sentry, untrusted pin or symlinked image', async () => {
  fs.access.mockRejectedValueOnce(new Error());
  await expect(attest('/job', 'job', signal)).rejects.toThrow();
  fs.stream.mockReturnValueOnce(Readable.from([Buffer.from('different')]));
  await expect(attest('/job', 'job', signal)).rejects.toThrow();
  fs.stat.mockResolvedValueOnce({ uid: 0, mode: 0o666, isFile: () => true });
  await expect(attest('/job', 'job', signal)).rejects.toThrow();
  fs.stat.mockResolvedValueOnce({ uid: 0, mode: 0o600, isFile: () => true })
    .mockResolvedValueOnce({ uid: 0, mode: 0o644, isFile: () => false });
  await expect(pinned('/image', 'node', signal)).rejects.toThrow();
});
