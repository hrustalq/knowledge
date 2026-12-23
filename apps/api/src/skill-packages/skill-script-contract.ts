import { z } from 'zod';
import {
  SKILL_SCRIPT_DENIALS, SKILL_SCRIPT_LIMITS as limits,
  type SkillFileDescriptor, type SkillScriptDenial, type SkillScriptInterpreter,
  type SkillScriptRequest, type SkillScriptResult,
} from '@knowledge/contracts/ai/skills';
import { detectRasterMagic, hasBinaryTextControls, hasExecutableMagic, hasOpaqueMagic } from './skill-preflight.js';
import { isSkillFileDescriptor, isSkillManifestPath, sameSkillManifest } from './skill-storage.js';
import { SKILL_TREE_MAX_FILE_BYTES, SKILL_TREE_MAX_FILES, SKILL_TREE_MAX_TOTAL_BYTES, validateSkillTree } from './skill-tree.js';

const utf8 = (max: number) => z.string().refine(s => !/\p{Surrogate}/u.test(s) && Buffer.byteLength(s) <= max);

/** The only caller-controlled fields. The broker may lower the budgets. */
export const skillScriptInput = z.strictObject({
  path: z.string().refine(path => isSkillManifestPath(path) && path.startsWith('scripts/') && !/[*?[\]]/.test(path)),
  argv: z.array(utf8(limits.maxArgBytes).refine(s => !s.includes('\0'))).max(limits.maxArgs)
    .refine(args => args.reduce((n, arg) => n + Buffer.byteLength(arg), 0) <= limits.maxArgvBytes).default([]),
  stdin: utf8(limits.maxStdinBytes).default(''),
  timeoutMs: z.int().positive().max(limits.maxTimeoutMs).default(limits.defaultTimeoutMs),
  outputBytes: z.int().positive().max(limits.maxOutputBytes).default(limits.defaultOutputBytes),
});

type PreparedScript =
  | { ok: false; reason: SkillScriptDenial }
  | { ok: true; request: SkillScriptRequest };

function invalid(reason: SkillScriptDenial): PreparedScript {
  return { ok: false, reason };
}

// Only use the canonical media type recomputed by validateSkillTree. Review
// also understands Bash, but no shebang can select a different executable.
const interpreters = new Map<string, SkillScriptInterpreter>([
  ['text/x-python', 'python3'],
  ['text/javascript', 'node'],
  ['text/x-shellscript', 'sh'],
]);

/** Check compatibility only. A valid snapshot carries no permission to run. */
export function prepareSkillScript(
  input: unknown, digest: string, files: readonly SkillFileDescriptor[],
  contents: ReadonlyMap<string, Uint8Array>,
): PreparedScript {
  const parsed = skillScriptInput.safeParse(input);
  if (!parsed.success) return invalid('invalid-input');
  if (!Array.isArray(files) || files.length > SKILL_TREE_MAX_FILES || files.length !== contents?.size) {
    return invalid('invalid-snapshot');
  }
  // Copy once before hashing. Even a changing backing store cannot swap
  // the bytes between validation, source inspection and the request.
  const entries: { path: string; executable: boolean; bytes: Uint8Array }[] = [];
  let total = 0;
  for (const file of files) {
    if (!isSkillFileDescriptor(file)) return invalid('invalid-snapshot');
    const bytes = contents.get(file.path);
    total += file.size;
    if (!(bytes instanceof Uint8Array) || bytes.length !== file.size || file.size > SKILL_TREE_MAX_FILE_BYTES ||
        total > SKILL_TREE_MAX_TOTAL_BYTES) return invalid('invalid-snapshot');
    entries.push({ path: file.path, executable: file.executable, bytes: new Uint8Array(bytes) });
  }
  const tree = validateSkillTree(entries);
  if (!tree.ok || tree.manifest.digest !== digest || !sameSkillManifest(files, tree.manifest.files)) {
    return invalid('invalid-snapshot');
  }

  const { path, ...options } = parsed.data;
  const resources = tree.manifest.files.map((file, index) => ({ file, bytes: entries[index].bytes }));
  const selected = resources.find(r => r.file.path === path);
  if (selected?.file.kind !== 'script') return invalid('invalid-snapshot');
  const { file: entry, bytes } = selected;
  const interpreter = interpreters.get(entry.mediaType);
  if (!interpreter || hasExecutableMagic(bytes) || hasOpaqueMagic(bytes) || detectRasterMagic(bytes)) {
    return invalid('unsupported-source');
  }
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return invalid('unsupported-source');
  }
  if (!source.trim() || hasBinaryTextControls(source)) return invalid('unsupported-source');
  if (source.trimStart().startsWith('#!')) {
    const line = source.split('\n', 1)[0].trimEnd();
    if (line !== '#!/bin/' + interpreter && line !== '#!/usr/bin/' + interpreter &&
        line !== '#!/usr/bin/env ' + interpreter) return invalid('incompatible-shebang');
  }
  return { ok: true, request: { interpreter, digest, entry, resources, ...options } };
}

/** Reject malformed runner replies wholesale. Never surface validation errors or raw transport data. */
export function parseSkillScriptResult(value: unknown, outputBytes: number): SkillScriptResult | null {
  if (!Number.isInteger(outputBytes) || outputBytes < 1 || outputBytes > limits.maxOutputBytes) return null;
  const stream = z.strictObject({ bytes: z.instanceof(Uint8Array), truncated: z.boolean() })
    .refine(s => s.truncated ? s.bytes.length === outputBytes : s.bytes.length <= outputBytes);
  const streams = { stdout: stream, stderr: stream };
  return z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('denied'), reason: z.enum(SKILL_SCRIPT_DENIALS) }),
    z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['runtime-unavailable', 'isolation-unavailable']) }),
    z.strictObject({ status: z.literal('exit'), exitCode: z.int().min(0).max(255), ...streams }),
    z.strictObject({ status: z.literal('timeout'), ...streams }),
  ]).safeParse(value).data ?? null;
}
