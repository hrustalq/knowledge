import { createHash } from 'node:crypto';
import { JSON_SCHEMA, load } from 'js-yaml';
import { z } from 'zod';
import {
  PIPELINE_CONFIG_MAX_BYTES,
  PIPELINE_CONFIG_PATH,
  type PipelineSteeringFile,
} from '@knowledge/contracts';

/**
 * `.knowledge/pipeline.yml` — the file a repository writes to narrow its own
 * pipeline (#1734, docs/features/91 § Scope inheritance and the repository file).
 *
 * The file is repository bytes: anyone who can push can write it. So it is read
 * the way `.knowledge/wiki.yml` already is — capped before it is parsed, parsed
 * under the JSON schema (no `!!js/*` tags, no custom constructors), and
 * validated field by field. A file that fails any of that is *reported*, never
 * fatal: the connector's pipeline applies, because a typo in a steering file
 * must not stop a sync. What the file *means* is not decided here —
 * `applyRepoPipeline` in `@knowledge/contracts` owns that, so the host, the
 * effective view and the scope apply cannot disagree.
 */

const entrySchema = z.strictObject({
  id: z.string().trim().min(1).max(200),
  config: z.record(z.string(), z.unknown()).optional(),
  version: z.string().trim().min(1).max(64).optional(),
});

const steeringSchema = z.strictObject({
  version: z.literal(1).optional(),
  parsers: z.array(entrySchema).max(64).optional(),
  builders: z.array(entrySchema).max(64).optional(),
});

export interface PipelineSteering {
  /** The parsed file, or null when it is absent or invalid — the connector's pipeline applies either way. */
  file: PipelineSteeringFile | null;
  source: 'repo-file' | 'default';
  /** Why the file was rejected, one line per failure (`parsers.0.id: …`). Empty when it was fine. */
  errors: string[];
  /**
   * Mixed into the affected units' versions, so editing the file re-derives
   * what it can affect. Hashes the bytes, not the parse: a file that went from
   * invalid to valid must move the hash even when both fall back to defaults.
   */
  hash: string;
}

const DEFAULT_STEERING: PipelineSteering = { file: null, source: 'default', errors: [], hash: 'default' };

/** Reads the pipeline file out of a downloaded archive. Never throws. */
export function readPipelineSteering(files: Map<string, Uint8Array>): PipelineSteering {
  const bytes = files.get(PIPELINE_CONFIG_PATH);
  if (!bytes) return DEFAULT_STEERING;
  return steeringFromBytes(bytes);
}

/** The same reading, from text fetched on its own (the connector page). Null text = no file. */
export function pipelineSteeringFromText(text: string | null): PipelineSteering {
  return text === null ? DEFAULT_STEERING : steeringFromBytes(Buffer.from(text, 'utf8'));
}

function steeringFromBytes(bytes: Uint8Array): PipelineSteering {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  if (bytes.length > PIPELINE_CONFIG_MAX_BYTES) {
    return { file: null, source: 'default', errors: [`file is larger than ${PIPELINE_CONFIG_MAX_BYTES} bytes`], hash };
  }

  const parsed = parsePipelineSteering(Buffer.from(bytes).toString('utf8'));
  return parsed.file
    ? { file: parsed.file, source: 'repo-file', errors: [], hash }
    : { file: null, source: 'default', errors: parsed.errors, hash };
}

export function parsePipelineSteering(text: string): { file: PipelineSteeringFile | null; errors: string[] } {
  // An empty file is a file that says nothing, not an invalid one.
  if (text.trim() === '') return { file: {}, errors: [] };

  let raw: unknown;
  try {
    // JSON_SCHEMA: plain scalars, sequences and maps. `yes` stays a string and
    // a date stays a string, which is what every field here expects anyway.
    raw = load(text, { schema: JSON_SCHEMA, maxAliases: 50 });
  } catch (err) {
    return { file: null, errors: [`not valid YAML: ${(err as Error).message.split('\n')[0]}`] };
  }
  if (raw === null || raw === undefined) return { file: {}, errors: [] };

  const result = steeringSchema.safeParse(raw);
  if (!result.success) {
    return {
      file: null,
      errors: result.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
  }
  return { file: result.data as PipelineSteeringFile, errors: [] };
}
