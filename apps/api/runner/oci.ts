import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, constants, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SkillScriptRequest } from '@knowledge/contracts/ai/skills';

export function supportedHost() {
  return process.platform === 'linux' && process.getuid?.() === 0;
}

export const RUNSC = '/usr/local/bin/runsc';
const binaries = { python3: '/usr/bin/python3', node: '/usr/bin/node', sh: '/bin/sh' };
const memory = 256 * 1024 * 1024;
const hostTasks = 128;
const quota = 50_000;
const period = 100_000;

async function sha256(path: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path, { signal })) hash.update(data);
  return hash.digest('hex');
}

// Pins are provisioned independently of the images, outside the broker's
// authority. The installation and every parent directory are trusted host TCB.
export async function pinned(path: string, name: string, signal: AbortSignal) {
  const pin = `/etc/knowledge-runner/${name}.sha256`;
  for (const file of name === 'sentry' ? [pin] : [pin, path]) {
    const s = await lstat(file);
    if (!s.isFile() || s.uid !== 0 || (s.mode & 0o022)) throw new Error();
  }
  const expected = (await readFile(pin, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(expected) || await sha256(path, signal) !== expected) throw new Error();
}

export function imagePath(interpreter: SkillScriptRequest['interpreter']) {
  return `/opt/knowledge-runner/${interpreter}.erofs`;
}

export async function bundle(dir: string, id: string, request: SkillScriptRequest, signal: AbortSignal) {
  const { interpreter, entry, resources, argv } = request;
  const source = dir + '/package';
  await mkdir(dir + '/root');
  for (const { file, bytes } of resources) {
    signal.throwIfAborted();
    const path = source + '/' + file.path;
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFile(path, bytes, { flag: 'wx', mode: 0o444, signal });
  }

  const restricted = ['nosuid', 'nodev', 'noexec'];
  const spec = {
    ociVersion: '1.0.2',
    root: { path: dir + '/root', readonly: true },
    annotations: {
      'dev.gvisor.spec.rootfs.type': 'erofs',
      'dev.gvisor.spec.rootfs.source': imagePath(interpreter),
    },
    process: {
      terminal: false, user: { uid: 65534, gid: 65534 },
      cwd: '/package', env: ['PATH=/usr/bin:/bin', 'HOME=/tmp', 'LANG=C.UTF-8'],
      args: [binaries[interpreter], '/package/' + entry.path, ...argv],
      noNewPrivileges: true,
      capabilities: { bounding: [], effective: [], permitted: [], inheritable: [], ambient: [] },
      rlimits: [
        { type: 'RLIMIT_NPROC', soft: 32, hard: 32 },
        { type: 'RLIMIT_NOFILE', soft: 128, hard: 128 },
        { type: 'RLIMIT_CORE', soft: 0, hard: 0 },
      ],
    },
    mounts: [
      { destination: '/proc', type: 'proc', source: 'proc', options: ['ro', ...restricted] },
      { destination: '/package', type: 'bind', source, options: ['bind', 'ro', ...restricted] },
      { destination: '/tmp', type: 'tmpfs', source: 'tmpfs', options: ['mode=1777', 'size=16777216', ...restricted] },
      { destination: '/dev/shm', type: 'tmpfs', source: 'tmpfs', options: ['ro', ...restricted] },
    ],
    linux: {
      namespaces: ['pid', 'ipc', 'uts', 'mount', 'network'].map(type => ({ type })),
      cgroupsPath: '/' + id,
      resources: { cpu: { quota, period }, memory: { limit: memory, swap: memory }, pids: { limit: hostTasks } },
    },
  };
  await writeFile(dir + '/config.json', JSON.stringify(spec), { flag: 'wx', mode: 0o600, signal });
}

export async function attest(dir: string, id: string, signal: AbortSignal) {
  const pid = await readFile(dir + '/pid', 'utf8');
  if (!/^[1-9]\d*$/.test(pid)) throw new Error();
  const proc = '/proc/' + pid;
  await pinned(proc + '/exe', 'sentry', signal);
  if ((await readFile(proc + '/cgroup', 'utf8')).trim() !== '0::/' + id) throw new Error();
  await access(`/sys/fs/cgroup/${id}/cgroup.kill`, constants.W_OK);
  const expected = {
    'memory.max': String(memory), 'memory.swap.max': '0', 'pids.max': String(hostTasks),
    'cpu.max': quota + ' ' + period,
  };
  for (const [name, value] of Object.entries(expected)) {
    if ((await readFile(`/sys/fs/cgroup/${id}/${name}`, 'utf8')).trim() !== value) throw new Error();
  }
}
