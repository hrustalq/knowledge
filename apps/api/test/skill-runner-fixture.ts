import { createHmac, randomBytes } from 'node:crypto';
import type { SkillScriptInterpreter, SkillScriptRequest } from '@knowledge/contracts/ai/skills';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

export function fixture(interpreter: SkillScriptInterpreter = 'python3', source = 'print(1)',
  extra: [string, Buffer][] = []): SkillScriptRequest {
  const path = 'scripts/sub/main.' + { python3: 'py', sh: 'sh', node: 'mjs' }[interpreter];
  const contents = new Map<string, Buffer>([
    ['SKILL.md', Buffer.from('Example')], [path, Buffer.from(source)],
    ['templates/sub/file.md', Buffer.from('Hello')], ...extra,
  ]);
  const tree = validateSkillTree(Array.from(contents, ([path, bytes]) => ({ path, bytes })));
  if (!tree.ok) throw new Error();
  const { files, digest } = tree.manifest;
  return {
    digest, interpreter, entry: { ...files.find(f => f.path === path)! },
    resources: files.map(file => ({ file, bytes: contents.get(file.path)! })),
    argv: ['-c', 'a b', '$(echo hello)', ''], stdin: 'input\n', timeoutMs: 5000, outputBytes: 16384,
  };
}

export function sign(key: Buffer, request: SkillScriptRequest, time = Date.now(),
  edit: (json: string) => string = s => s) {
  const { resources, ...options } = request;
  const json = Buffer.from(edit(JSON.stringify({ ...options,
    resources: resources.map(r => ({ ...r, bytes: undefined })),
  })));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(json.length);
  const body = Buffer.concat([size, json, ...resources.map(r => r.bytes)]);
  const header = randomBytes(28);
  header.writeUInt32BE(body.length);
  header.writeBigUInt64BE(BigInt(time), 4);
  const mac = createHmac('sha256', key).update('knowledge.skill.v1\0').update(header).update(body).digest();
  return Buffer.concat([header, mac, body]);
}
