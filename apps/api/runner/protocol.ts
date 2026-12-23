import { createHmac, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import {
  SKILL_SCRIPT_INTERPRETERS, SKILL_SCRIPT_LIMITS, type SkillFileDescriptor,
  type SkillScriptRequest, type SkillScriptResult,
} from '@knowledge/contracts/ai/skills';
import { prepareSkillScript } from '../src/skill-packages/skill-script-contract.js';
import { isSkillFileDescriptor, sameSkillManifest } from '../src/skill-packages/skill-storage.js';
import {
  SKILL_TREE_MAX_FILES, SKILL_TREE_MAX_FILE_BYTES, SKILL_TREE_MAX_TOTAL_BYTES,
} from '../src/skill-packages/skill-tree.js';

const headerSize = 4 + 24 + 32;
const metadataLimit = 2 * 1024 * 1024;
const bodyLimit = 4 + metadataLimit + SKILL_TREE_MAX_TOTAL_BYTES;

// A frame is followed by silence until the reply. EOF, a cancel byte or any
// further data aborts this one job, including during startup.
function receive(input: Readable, stop: AbortController): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop.abort(), 10_000);
    const cancel = () => stop.abort();
    input.once('end', cancel).once('error', cancel).once('close', cancel);
    stop.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      input.pause();
      reject(new Error());
    }, { once: true });
    let frame = Buffer.alloc(headerSize);
    let offset = 0;
    input.on('data', (chunk: Buffer) => {
      let pos = 0;
      while (pos < chunk.length) {
        if (offset === frame.length) return cancel();
        const count = chunk.copy(frame, offset, pos);
        pos += count;
        offset += count;
        if (offset === headerSize && frame.length === headerSize) {
          const length = frame.readUInt32BE();
          if (length < 4 || length > bodyLimit) return cancel();
          frame = Buffer.concat([frame], headerSize + length);
        }
      }
      if (offset === frame.length) {
        clearTimeout(timer);
        resolve(frame);
      }
    });
  });
}

const descriptor = z.custom<SkillFileDescriptor>(isSkillFileDescriptor);
const metadata = z.strictObject({
  interpreter: z.enum(SKILL_SCRIPT_INTERPRETERS),
  entry: descriptor,
  digest: z.string(),
  resources: z.array(z.strictObject({ file: descriptor })),
  argv: z.array(z.string()),
  stdin: z.string(),
  timeoutMs: z.number(),
  outputBytes: z.number(),
});

const invalid = { status: 'denied', reason: 'invalid-input' } as const;
const corrupt = { status: 'denied', reason: 'invalid-snapshot' } as const;

function verify(body: Buffer): SkillScriptRequest | SkillScriptResult {
  const length = body.readUInt32BE();
  if (length > metadataLimit || length + 4 > body.length) return invalid;
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body.subarray(4, 4 + length));
  const value = JSON.parse(json);
  // Compact JSON also rules out duplicate keys and ambiguous numeric spellings.
  if (JSON.stringify(value) !== json) return invalid;
  // Reject oversized arrays before Zod builds an issue per malformed element.
  if (!Array.isArray(value?.resources) || value.resources.length > SKILL_TREE_MAX_FILES ||
      !Array.isArray(value.argv) || value.argv.length > SKILL_SCRIPT_LIMITS.maxArgs) return invalid;
  const parsed = metadata.safeParse(value);
  if (!parsed.success) return invalid;
  const { resources, digest, entry, interpreter, ...options } = parsed.data;
  const contents = new Map<string, Uint8Array>();
  let offset = 4 + length;
  for (const { file } of resources) {
    if (file.size > SKILL_TREE_MAX_FILE_BYTES || offset + file.size > body.length) return corrupt;
    contents.set(file.path, body.subarray(offset, offset + file.size));
    offset += file.size;
  }
  if (offset !== body.length) return corrupt;
  // Rebuild from our own frame. Only the checked copies cross into the runtime.
  const result = prepareSkillScript({ ...options, path: entry.path }, digest, resources.map(r => r.file), contents);
  if (!result.ok) return { status: 'denied', reason: result.reason };
  if (result.request.interpreter !== interpreter || !sameSkillManifest([entry], [result.request.entry])) return corrupt;
  return result.request;
}

export async function job(
  input: Readable, stop: AbortController, key: Buffer, ledger: string,
  execute: (request: SkillScriptRequest, signal: AbortSignal) => Promise<SkillScriptResult>,
): Promise<SkillScriptResult | null> {
  try {
    if (key.length !== 32 || stop.signal.aborted) return null;
    const frame = await receive(input, stop);
    const body = frame.subarray(headerSize);
    const tag = createHmac('sha256', key).update('knowledge.skill.v1\0')
      .update(frame.subarray(0, 28)).update(body).digest();
    if (!timingSafeEqual(tag, frame.subarray(28, headerSize))) return null;
    const id = frame.subarray(4, 28);
    if (Math.abs(Date.now() - Number(id.readBigUInt64BE())) > 30_000) return null;
    const request = verify(body);
    if ('status' in request) return request;
    // Exclusive and durable across concurrent jobs and runner restarts.
    await writeFile(`${ledger}/${id.toString('hex')}`, '', { flag: 'wx', mode: 0o600, flush: true });
    if (stop.signal.aborted) return null;
    const result = await execute(request, stop.signal);
    return stop.signal.aborted ? null : result;
  } catch {
    return null;
  }
}

export function reply(result: SkillScriptResult): Buffer {
  const json = JSON.stringify(result, (key, value) => key === 'bytes' ? Buffer.from(value).toString('base64') : value);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(Buffer.byteLength(json));
  return Buffer.concat([prefix, Buffer.from(json)]);
}
