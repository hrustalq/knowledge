import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { SkillScriptInterpreter } from '@knowledge/contracts/ai/skills';
import { job } from '../runner/protocol.js';
import { runSandbox } from '../runner/runsc.js';
import { fixture, sign } from './skill-runner-fixture.js';

// Run only on a dedicated test machine with the production verification path.
// Never select an alternative engine when the installed runtime is missing.
describe.runIf(process.env.SKILL_RUNNER_REAL === '1')('real gVisor', () => {
  async function invoke(name: SkillScriptInterpreter, source: string, outputBytes = 64, timeoutMs = 10000) {
    const key = randomBytes(32);
    const input = new PassThrough();
    const result = job(input, new AbortController(), key, '/var/lib/knowledge-runner/seen', runSandbox);
    input.write(sign(key, { ...fixture(name, source), outputBytes, timeoutMs }));
    return result;
  }

  it('isolates all three interpreters and starts each with clean scratch', async () => {
    const canary = '/var/tmp/skill-' + randomUUID();
    await writeFile(canary, 'host-only', { flag: 'wx' });
    const server = createServer(socket => socket.destroy());
    const old = process.env.SKILL_CANARY;
    process.env.SKILL_CANARY = randomUUID();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error();
      const python = `import os, sys, socket, resource, errno
assert os.getuid() == 65534
assert sys.argv[1:] == ['-c', 'a b', '$(echo hello)', '']
assert sys.stdin.read() == 'input\\n'
assert 'SKILL_CANARY' not in os.environ
assert not any(os.path.exists(p) for p in ['${canary}', '/tmp/marker', '/var/run/docker.sock', '/run/containerd/containerd.sock'])
assert resource.getrlimit(resource.RLIMIT_NPROC) == (32,32)
assert resource.getrlimit(resource.RLIMIT_NOFILE) == (128,128)
assert all(name == 'lo' for _, name in socket.if_nameindex())
for target in [('127.0.0.1', ${address.port}), ('192.0.2.1', 443)]:
    with socket.socket() as s:
        s.settimeout(1)
        denied = [errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EPERM]
        if target[0] == '127.0.0.1': denied.append(errno.ECONNREFUSED)
        assert s.connect_ex(target) in denied
try:
    open('templates/sub/file.md','w')
    raise AssertionError()
except OSError as e:
    assert e.errno in [errno.EROFS, errno.EACCES]
open('/tmp/marker','w').close()
try:
    with open('/tmp/full', 'wb') as f:
        for i in range(17): f.write(b'x'*1048576)
    raise AssertionError()
except OSError as e:
    assert e.errno == errno.ENOSPC
print(open('templates/sub/file.md').read(),end='')`;
      const node = `import fs from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.getuid(), 65534);
assert.deepEqual(process.argv.slice(2), ['-c','a b','$(echo hello)','']);
assert.equal(fs.readFileSync(0,'utf8'),'input\\n');
assert(!process.env.SKILL_CANARY && !fs.existsSync('${canary}') && !fs.existsSync('/tmp/marker'));
assert.throws(() => fs.writeFileSync('templates/sub/file.md','x'), {code:/^(EROFS|EACCES)$/});
fs.writeFileSync('/tmp/marker','yes');
process.stdout.write(fs.readFileSync('templates/sub/file.md'));`;
      const shell = `set -eu
test "$#" = 4 && test "$1" = '-c' && test "$2" = 'a b' && test "$3" = '$(echo hello)' && test -z "$4" || exit 1
read -r line
test "$line" = input
test -z "\${SKILL_CANARY-}"
test ! -e '${canary}'
test ! -e /tmp/marker
if ( : > templates/sub/file.md ) 2>/dev/null; then exit 1; fi
: > /tmp/marker
read -r text < templates/sub/file.md || test -n "$text"
printf %s "$text"`;
      for (const [name, script] of [['python3', python], ['node', node], ['sh', shell], ['python3', python]] as const) {
        const result = await invoke(name, script);
        expect(result?.status).toBe('exit');
        if (result?.status !== 'exit') throw new Error();
        expect(result.exitCode).toBe(0);
        expect(Buffer.from(result.stdout.bytes).equals(Buffer.from('Hello'))).toBe(true);
      }
    } finally {
      if (old === undefined) delete process.env.SKILL_CANARY;
      else process.env.SKILL_CANARY = old;
      server.close();
      await rm(canary, { force: true });
    }
  }, 60000);

  it('caps each stream, preserves exit status and kills busy work with partial output', async () => {
    const exit = await invoke('sh', 'printf 12345; printf abcd >&2; exit 17', 4);
    expect(exit).toMatchObject({ status: 'exit', exitCode: 17, stdout: { truncated: true }, stderr: { truncated: false } });
    const timeout = await invoke('sh', 'printf ok; while :; do :; done', 4, 5000);
    expect(timeout).toMatchObject({ status: 'timeout', stdout: { bytes: new Uint8Array([111, 107]) } });
  }, 30000);
});
