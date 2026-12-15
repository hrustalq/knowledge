import { createHash } from 'node:crypto';
import { JSON_SCHEMA, load } from 'js-yaml';
import { z } from 'zod';
import {
  CONNECTOR_PARSERS,
  PIPELINE_CONFIG_MAX_BYTES,
  PIPELINE_CONFIG_PATH,
  WIKI_EFFORT_LEVELS,
  WIKI_SECTIONS,
  pipelineHash,
  type Locale,
  type PipelineSteeringFile,
  type RepoPipelineApplication,
  type RepoPipelineSelection,
  type RepoPipelineSource,
  type WikiEffort,
  type WikiSection,
  type WikiSteeringConfig,
} from '@knowledge/contracts';
import { t } from '../../i18n/t.js';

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

/**
 * Which side may choose a plugin: the connector, or the repository file (#1735,
 * #1736).
 *
 * `pipelineSource: 'repo'` is what `applyRepoPipeline` reads. Since #1736 the
 * switch is the connector's own `pipeline_source` column (and a scope's
 * `settings.pipelineSource` copied into it at creation) — never a key inside
 * `config`. This one reader takes the column value, so the host, the effective
 * view and the builder pass cannot disagree; anything but `'repo'` reads as
 * `'connector'`, which is what every row written before the column carries.
 */
export function repoPipelineSource(pipelineSource: string | null | undefined): RepoPipelineSource {
  return pipelineSource === 'repo' ? 'repo' : 'connector';
}

/**
 * The canonical digest of one effective selection, for the applied-selection
 * salt (#1735): `pipelineHash` over a one-element pipeline, so the digest is
 * the same canonical JSON the plan key is built from — key order never counts.
 */
function selectionDigest(selection: RepoSelectionLike): string {
  return pipelineHash({ source: 'explicit', parsers: [selection], builders: [] });
}

/** One selection's three fields — the shape both a parser and a builder selection share. */
export interface RepoSelectionLike {
  id: string;
  version: number | string;
  config: Record<string, unknown>;
}

/**
 * The salt an effective selection that the repository file changed carries:
 * `pipeline:<sha256 of the canonical effective selection>` (#1735, the salt rule
 * of docs/features/91). Mixed into the units of the parsers the file moved, and
 * into nothing else — a connector with no file adds no salt, so a legacy run's
 * unit versions stay byte-identical.
 */
function appliedSelectionSalt(selection: RepoSelectionLike): string {
  return `pipeline:${selectionDigest(selection)}`;
}

/**
 * For every selection the file changed, its salt — an id absent from the map
 * keeps its stored version. "Changed" is a digest comparison, so a file that
 * restates the connector's own value (`config: { globs: [...] }` equal to the
 * connector's) moves nothing.
 */
export function appliedSalts(
  base: readonly RepoSelectionLike[],
  effective: readonly RepoSelectionLike[],
): Map<string, string> {
  const before = new Map(base.map((selection) => [selection.id, selectionDigest(selection)]));
  const salts = new Map<string, string>();
  for (const selection of effective) {
    if (before.get(selection.id) === selectionDigest(selection)) continue;
    salts.set(selection.id, appliedSelectionSalt(selection));
  }
  return salts;
}

/**
 * A `knowledge.wiki` entry's `config: { sections, effort }`, mapped into the wiki
 * steering config (#1735). Both fields are validated here the way the file's own
 * schema validates them — an entry's `config` is open-ended by contract, so a
 * value that is not a section or an effort is dropped rather than trusted.
 */
function fileWikiConfig(file: PipelineSteeringFile | null): Pick<WikiSteeringConfig, 'sections' | 'effort'> {
  const config = file?.parsers?.find((entry) => entry.id === 'knowledge.wiki')?.config;
  if (!config) return {};
  const result: Pick<WikiSteeringConfig, 'sections' | 'effort'> = {};
  if (Array.isArray(config.sections)) {
    const listed = config.sections as unknown[];
    result.sections = WIKI_SECTIONS.filter((section): section is WikiSection => listed.includes(section));
  }
  if (typeof config.effort === 'string' && (WIKI_EFFORT_LEVELS as readonly unknown[]).includes(config.effort)) {
    result.effort = config.effort as WikiEffort;
  }
  return result;
}

/**
 * The wiki steering config the run applies: the pipeline file's `knowledge.wiki`
 * settings over `.knowledge/wiki.yml`'s (connector `config` still wins inside
 * `effectiveWikiConfig`) — precedence connector > pipeline file > wiki.yml >
 * default (#1735). Null stays null when neither file says anything.
 */
export function mergedWikiSteering(
  wikiYml: WikiSteeringConfig | null,
  file: PipelineSteeringFile | null,
): WikiSteeringConfig | null {
  const fromFile = fileWikiConfig(file);
  if (Object.keys(fromFile).length === 0) return wikiYml;
  return { ...wikiYml, ...fromFile };
}

/** The required parsers a present `parsers` list left out: the file asked to disable what the contract keeps. */
export function requiredOmitted(
  base: readonly { id: string }[],
  file: PipelineSteeringFile | null,
): string[] {
  if (!file?.parsers) return [];
  const listed = new Set(file.parsers.map((entry) => entry.id));
  return base
    .filter((selection) => CONNECTOR_PARSERS.some((p) => p.id === selection.id && p.required) && !listed.has(selection.id))
    .map((selection) => selection.id);
}

/**
 * Every run warning the pipeline file raises, localized (#1735): the host's
 * `warn` and the builder pass's warning channel say the same sentence, and one
 * table maps the contract's stable codes to the catalogue's keys.
 */
export function pipelineSteeringWarnings(
  locale: Locale,
  steering: PipelineSteering,
  application: RepoPipelineApplication,
  omittedRequired: readonly string[],
): string[] {
  const warnings = steering.errors.map((reason) =>
    t('connector.warning.pipelineSteering.invalid', { path: PIPELINE_CONFIG_PATH, reason }, locale),
  );
  for (const warning of application.warnings) {
    warnings.push(
      t(
        `connector.warning.pipelineSteering.${STEERING_WARNING_KEYS[warning.code]}`,
        { path: PIPELINE_CONFIG_PATH, slot: warning.slot, id: warning.id },
        locale,
      ),
    );
  }
  for (const id of omittedRequired) {
    warnings.push(t('connector.warning.pipelineSteering.disableNotPermitted', { path: PIPELINE_CONFIG_PATH, id }, locale));
  }
  return warnings;
}

/** The contract's stable warning codes, as the catalogue's key for each. */
const STEERING_WARNING_KEYS: Record<RepoPipelineApplication['warnings'][number]['code'], string> = {
  'unknown-id': 'unknownId',
  'not-selected': 'notSelected',
  'plugin-not-allowed': 'pluginNotAllowed',
  'built-in-version': 'builtInVersion',
  'plugin-version': 'pluginVersion',
  'plugin-version-locked': 'pluginVersionLocked',
  duplicate: 'duplicate',
};

/** The newest approved version of a bare plugin id, or null when the workspace has approved none. */
export type BarePluginResolver = (id: string) => Promise<string | null>;

/**
 * The selections the run executes: every bare plugin id (the file named an id
 * with no version) is resolved to the newest approved version, and one the
 * workspace has approved nothing for is dropped with a warning — the same
 * "warn and do not run" the host already applies to an unapproved ref (#1735).
 */
export async function resolveBareSelections(
  locale: Locale,
  selections: readonly RepoPipelineSelection[],
  latest: BarePluginResolver | undefined,
): Promise<{ selections: RepoSelectionLike[]; warnings: string[] }> {
  const resolved: RepoSelectionLike[] = [];
  const warnings: string[] = [];
  for (const selection of selections) {
    if (selection.version !== null) {
      resolved.push({ id: selection.id, version: selection.version, config: selection.config });
      continue;
    }
    const version = latest ? await latest(selection.id) : null;
    if (!version) {
      warnings.push(
        t('connector.warning.pipelineSteering.pluginNotApproved', { path: PIPELINE_CONFIG_PATH, id: selection.id }, locale),
      );
      continue;
    }
    resolved.push({ id: selection.id, version, config: selection.config });
  }
  return { selections: resolved, warnings };
}
