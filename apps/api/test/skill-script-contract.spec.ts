import { describe, expect, it, vi } from 'vitest';
import { SKILL_SCRIPT_INTERPRETERS, SKILL_SCRIPT_LIMITS as limits } from '@knowledge/contracts/ai/skills';
import { parseSkillScriptResult, prepareSkillScript, skillScriptInput } from '../src/skill-packages/skill-script-contract.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

const path = 'scripts/sub/main.py';
const parse = (options: object) => skillScriptInput.safeParse({ path, ...options }).success;

function snapshot(name: string, source: string | Buffer, executable = false) {
  const contents = new Map([
    ['SKILL.md', Buffer.from('Example')], ['templates/sub/file.md', Buffer.from('Hello')],
    [name, typeof source === 'string' ? Buffer.from(source) : source],
  ]);
  const tree = validateSkillTree(Array.from(contents, ([path, bytes]) => ({ path, bytes, executable: name === path && executable })));
  if (!tree.ok) throw new Error(tree.reason);
  const { files, digest } = tree.manifest;
  const prepare = (extra = {}) => prepareSkillScript({ path: name, ...extra }, digest, files, contents);
  return { files, contents, prepare };
}

describe('script request (#1926)', () => {
  it('fixes interpreter names and preserves literal argv elements and defaults', () => {
    expect(SKILL_SCRIPT_INTERPRETERS).toEqual(['python3', 'node', 'sh']);
    const argv = ['-c', 'a b', '$(echo hello)', ''];
    expect(skillScriptInput.parse({ path, argv })).toEqual({ path, argv, stdin: '', timeoutMs: 5000, outputBytes: 16384 });
    expect(skillScriptInput.parse({ path }).argv).toEqual([]);
  });

  it('checks direct builder calls and consumes one copy of each file', () => {
    const { prepare, contents } = snapshot(path, 'print(1)');
    for (const extra of [{ interpreter: 'sh' }, { resources: [] }, { env: {} }, { timeoutMs: 30001 }]) {
      expect(prepare(extra)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    const read = vi.spyOn(contents, 'get');
    expect(prepare().ok).toBe(true);
    expect(read.mock.calls.map(([name]) => name).sort()).toEqual([...contents.keys()].sort());
  });

  it.each([
    ['nested/task.py', '#!/usr/bin/env python3\nprint(1)', 'python3'],
    ['task.js', 'console.log(1)', 'node'], ['task.mjs', '#!/usr/bin/node\nconsole.log(1)', 'node'],
    ['task.cjs', 'console.log(1)', 'node'], ['task.sh', '#!/bin/sh\necho ok', 'sh'],
  ])('binds %s and read-only resources to the raw snapshot', (file, text, interpreter) => {
    const name = 'scripts/' + file;
    const { prepare, files, contents } = snapshot(name, text);
    const decision = prepare();
    expect(decision.ok).toBe(true);
    if (!decision.ok) throw new Error(decision.reason);
    const request = decision.request;
    expect(request.interpreter).toBe(interpreter);
    expect(request.entry).toEqual(files.find(f => f.path === name));
    expect(request.resources.map(r => r.file)).toEqual(files);
    contents.get(name)!.fill(0);
    expect(Buffer.from(request.resources.find(r => r.file.path === name)!.bytes).toString()).toBe(text);
    expect(prepare()).toEqual({ ok: false, reason: 'invalid-snapshot' });
  });

  it.each([
    ['settings.json', '{}'], ['data.txt', '#!/bin/sh'], ['main.rb', 'puts 1'], ['a.bash', '#!/bin/bash'],
    ['main.ts', 'export {}'], ['main', '#!/usr/bin/node'], ['empty.py', ' '], ['main.sh', 'echo\0x'],
    ['a.py', Buffer.from([0xff])], ['a.js', 'MZpayload'], ['x.sh', 'GIF89a'], ['x.py', 'PK\x03\x04'],
  ])('refuses unsupported or disguised %s even with the executable bit', (name, source) => {
    expect(snapshot('scripts/' + name, source, true).prepare()).toEqual({ ok: false, reason: 'unsupported-source' });
  });

  it.each(['#!/bin/bash', '#!/usr/bin/env bash', '#!/usr/bin/env -S sh', '#!/bin/sh -c', '#!/tmp/sh',
    '#!/usr/bin/python3', '\uFEFF#!/bin/bash', '  #!/bin/bash'])('checks the complete shebang %s', line => {
    expect(snapshot('scripts/a.sh', line + '\necho ok').prepare()).toEqual({ ok: false, reason: 'incompatible-shebang' });
  });

  it.each(Object.entries({
    kind: 'asset', mediaType: 'text/javascript', executable: true, size: 0, sha256: '0'.repeat(64), mount: 'private',
  }))('refuses descriptor substitution of %s', (field, value) => {
    const { files, prepare } = snapshot(path, 'print(1)');
    Object.assign(files[1], { [field]: value });
    expect(prepare()).toEqual({ ok: false, reason: 'invalid-snapshot' });
  });

  it.each(['./scripts/a.py', 'scripts//a.py', 'scripts/../a.py', 'Scripts/a.py', '/scripts/a.py',
    'scripts/*.py', 'scripts/?.js', 'scripts/[a].sh', 'assets/a.py', 'scripts/a\\b.sh', 'scripts/e\u0301.py'])
  ('rejects non-exact path %s', path => expect(parse({ path })).toBe(false));

  it.each(['command', 'executable', 'interpreter', 'image', 'mount', 'env', 'resources', 'entry', 'digest', 'grant', 'readId'])
  ('rejects caller field %s', field => expect(parse({ [field]: 'private' })).toBe(false));

  it.each(['run me', [1], [null], [{}], [['a']], ['a\0b'], ['\ud800'], null].map(argv => ({ argv })))
  ('rejects invalid $argv', options => expect(parse(options)).toBe(false));

  it('uses inclusive integer and UTF-8 limits without clipping input', () => {
    const arg = 'é'.repeat(limits.maxArgBytes / 2);
    const argv = Array(limits.maxArgvBytes / limits.maxArgBytes).fill(arg);
    const stdin = '📚'.repeat(limits.maxStdinBytes / 4);
    expect(parse({ argv, stdin, timeoutMs: limits.maxTimeoutMs, outputBytes: limits.maxOutputBytes })).toBe(true);
    expect(parse({ argv: Array(limits.maxArgs).fill(''), timeoutMs: 1, outputBytes: 1 })).toBe(true);
    for (const invalid of [{ argv: [arg + 'x'] }, { argv: [...argv, 'x'] }, { argv: Array(limits.maxArgs + 1).fill('') },
      { stdin: stdin + 'x' }, { stdin: '\ud800' }, { stdin: {} }, { timeoutMs: limits.maxTimeoutMs + 1 },
      { outputBytes: limits.maxOutputBytes + 1 }, { outputBytes: 1.5 }, { timeoutMs: 0 }, { outputBytes: -1 },
      { timeoutMs: '1' }, { timeoutMs: Infinity }]) expect(parse(invalid)).toBe(false);
  });
});

describe('script results', () => {
  const stdout = { bytes: Buffer.from('data'), truncated: false };
  const stderr = { bytes: Buffer.from('warn'), truncated: true };
  it.each([
    { status: 'exit', exitCode: 0, stdout, stderr }, { status: 'exit', exitCode: 7, stdout: stderr, stderr: stdout },
    { status: 'timeout', stdout, stderr }, { status: 'denied', reason: 'unsupported-source' },
    { status: 'unavailable', reason: 'runtime-unavailable' }, { status: 'unavailable', reason: 'isolation-unavailable' },
  ])('keeps $status and independent truncation markers', result => {
    expect(parseSkillScriptResult(result, 4)).toEqual(result);
  });

  it('refuses excess bytes, impossible markers, unknown outcomes and content in errors', () => {
    const result = { status: 'exit', exitCode: 0, stdout, stderr };
    for (const invalid of [{ ...result, stdout: { ...stdout, bytes: Buffer.alloc(5) } },
      { ...result, stderr: { ...stderr, bytes: Buffer.alloc(5) } }, { ...result, exitCode: 256 },
      { status: 'timeout', exitCode: 1, stdout, stderr }, { status: 'denied', reason: 'private' },
      { status: 'unavailable', reason: 'runtime-unavailable', error: 'credentials' }, { status: 'ok' }]) {
      expect(parseSkillScriptResult(invalid, 4)).toBeNull();
    }
    expect(parseSkillScriptResult(result, 5)).toBeNull();
  });
});
