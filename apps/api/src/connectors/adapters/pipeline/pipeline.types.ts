import { CONNECTOR_PARSERS } from '@knowledge/contracts';
import type {
  ConnectorBuilderSelection,
  ConnectorParserId,
  ConnectorParserInfo,
  ConnectorParserSelection,
  EffectiveWikiConfig,
  WikiFlow,
  WikiPageSection,
} from '@knowledge/contracts';
import type { ResolvedAgent } from '../../../agents/agent-registry.service.js';
import { t } from '../../../i18n/t.js';
import type { CodeSymbol, ImportRef } from '../code-symbols.js';
import type { ModuleEdges } from '../import-resolver.js';
import type { RepoMap, RepoModule } from '../repo-map.js';
import type { RepoArchive } from '../repo-archive.js';
import type { RepoTag } from '../repo-history.js';
import type { WikiSteering } from '../wiki-steering.js';
import type { PipelineSteering } from '../pipeline-steering.js';
import { mermaidBlock } from '../wiki-diagrams.js';
import type { CodeImportIndex, ConnectorContext, ExternalDocument, ExternalRef } from '../connector.types.js';

/**
 * The pipeline's shared vocabulary (#1696, docs/features/91 § Parsers).
 *
 * Session 4.2 splits the codebase adapter's derivation behind five built-in
 * parsers. Everything a parser hands back — and everything the host hands it —
 * is declared here, so the host and the parsers cannot disagree about a unit's
 * shape. The handful of run-level constants live here too: the files the brief
 * allows are exactly the host and the parsers, and a second shared module would
 * be a sixth home for the same numbers.
 */

/** Modules are capped so one enormous monorepo cannot become five hundred pages. */
export const DEFAULT_MAX_MODULES = 24;

/** Files parsed per unit. Beyond this the surface is representative, not complete. */
export const MAX_FILES_PER_UNIT = 200;

/** Symbols listed on a page. A module with more has a table nobody reads. */
export const MAX_SYMBOLS_SHOWN = 60;

/** What the model is allowed to see. Facts, not source — the facts are smaller and better. */
export const MAX_PROMPT_CHARS = 12_000;

/** Hops a flow is followed from its entry, and files it may reach — the sequence prompt's horizon. */
export const FLOW_DEPTH = 2;
export const MAX_FLOW_FILES = 12;

/** A module's parsed files: what it declares, what it rests on, and how many would not parse. */
export interface ModuleAnalysis {
  symbols: CodeSymbol[];
  /** Bare import specifiers — `react`, `fmt`. Relative ones are dropped as noise. */
  external: string[];
  /** Every import as written, per parsed file — what the architecture edges are resolved from. */
  imports: Map<string, string[]>;
  parsed: number;
  unreadable: number;
}

/** One file's outline: `undefined` = not source, `null` = unparseable. */
export type FileOutline = {
  symbols: CodeSymbol[];
  imports: ImportRef[];
  /** The names a barrel passes on, `default` included — what `foldReexports` reads. */
  exports: string[];
  /** The names a page can name this file's exports by (#1708), `default` excluded. */
  exported: string[];
} | null | undefined;

/** The release tags per run — discovery needs them for versions, the pages for ranges. */
export type TagList = { tags: RepoTag[]; error: string | null };

/**
 * The per-run caches. Parsers share them because a module analysis, a file
 * outline, the module edge set and the tag list each feed more than one page:
 * a run parses a file once however many readers reach it.
 */
export interface PipelineCache {
  analyses: Map<string, Promise<ModuleAnalysis>>;
  outlines: Map<string, Promise<FileOutline>>;
  edges: Promise<ModuleEdges> | null;
  tags: Promise<TagList> | null;
  labels: Promise<Map<number, string[]>> | null;
}

/**
 * Everything a run decides once, from the archive alone.
 *
 * `parsers` is the selection the run executes — a legacy resolution's
 * file-driven changelog already completed into it (decision 2) — and `key` is
 * the plan's identity, `connectorId:headSha:<pipelineHash>` (or a branch plus a
 * per-run nonce when the head is unknown).
 */
export interface PipelinePlan {
  archive: RepoArchive;
  map: RepoMap;
  steering: WikiSteering;
  /**
   * `.knowledge/pipeline.yml` as the loader read it (#1735) — the file, its
   * byte hash and why it was refused when it was. Null `file` covers an absent
   * and an invalid file alike, so nothing downstream can tell them apart by
   * pretending an invalid file narrowed something.
   */
  repoSteering: PipelineSteering;
  wiki: EffectiveWikiConfig;
  /** Declared flows, or ones seeded from entrypoints when the file declares none. */
  flows: WikiFlow[];
  /**
   * The parsers the run executes: the connector's selection (a legacy
   * resolution's file-driven changelog already completed into it) narrowed by
   * `.knowledge/pipeline.yml`.
   */
  parsers: ConnectorParserSelection[];
  /** The builders the binding runs, narrowed by the same file (#1735). */
  builders: ConnectorBuilderSelection[];
  /**
   * `id → pipeline:<digest>` for every parser the file changed (#1735): what
   * `PipelineRun.appliedSalt` answers, and nothing for a connector with no file.
   */
  appliedSalts: Map<string, string>;
  key: string;
}

/**
 * The run a parser receives.
 *
 * It carries the context, the shared plan and the per-run caches, plus the
 * helpers more than one parser reads — a module analysis is the repo map's and
 * the API section's, a flow's reachable files are the data-flow section's. The
 * host builds it once per context; a parser never re-downloads the archive and
 * never re-parses a file another parser already read.
 *
 * `versionSalt()` and `parserSalt()` are the two salts a unit version may add:
 * the first is today's steering/effort salt (empty with the wiki off), the
 * second is this parser's selection version (empty at v1), so a legacy run's
 * versions are byte-identical to the pre-4.2 ones. `appliedSalt()` is the third
 * (#1735): it is present only when the repository's `.knowledge/pipeline.yml`
 * changed this parser's effective selection, so a connector without a file adds
 * nothing to any hash.
 */
export interface PipelineRun {
  readonly ctx: ConnectorContext;
  readonly plan: PipelinePlan;
  readonly cache: PipelineCache;

  /** This run's selection of `id`, if the plan runs it. */
  selectionOf(id: ConnectorParserId): ConnectorParserSelection | undefined;
  /** `parser:<id>@<version>` when the selection is above v1, else null. */
  parserSalt(id: ConnectorParserId): string | null;
  /** The wiki's steering hash and applied effort, per parser (`wiki:` or `changelog:`); empty with the wiki off. */
  versionSalt(id: ConnectorParserId): string[];
  /**
   * `pipeline:<sha256(canonical effective selection)>` when `.knowledge/pipeline.yml`
   * changed this parser's effective selection; empty otherwise (#1735).
   */
  appliedSalt(id: string): string[];
  /** `<repo> — <section>` in the run's locale. */
  sectionTitle(section: WikiPageSection): string;
  /** What generated a page, for its frontmatter. */
  generatedBy(unit: string, modulePaths: string[]): Record<string, unknown>;
  /** The repo-map selection's subdirectory, normalized; empty when it names none. */
  subdir(): string;
  /** The repo-map selection's module cap, or null when it names none. */
  maxModules(): number | null;

  /** One file's outline, parsed once per run however many readers reach it. */
  outline(path: string): Promise<FileOutline>;
  /**
   * One file's symbols and imports from an arbitrary snapshot — `undefined` =
   * not source, `null` = unparseable. The release page reads a previous tag's
   * archive through this, which is why it is not the per-run cache.
   */
  readFile(path: string, files: Map<string, Uint8Array>): Promise<FileOutline>;
  /** One module analysed once per run. */
  analysis(module: RepoModule): Promise<ModuleAnalysis>;
  /** Every module analysed, then their imports resolved into module → module edges. */
  edges(): Promise<ModuleEdges>;
  /** The files a flow reaches from its entry, entry first. Empty when the entry is not in the archive. */
  flowFiles(entry: string): Promise<string[]>;

  /** The agent that may write for this connector now, or null with a warning saying why not. */
  agentFor(warnings: string[], steered?: boolean): Promise<ResolvedAgent | null>;
  /** The prose that opens the page, or null with a warning saying why not. */
  narrate(subject: string, facts: string, warnings: string[], steer?: string[]): Promise<string | null>;
}

/** What one parser contributes: its pages, its code facts, and what it could not do. */
export interface ParsedUnits {
  units: ExternalRef[];
  codeIndex?: CodeImportIndex;
  warnings: string[];
}

/** A built-in parser: one catalogue row, one parse and — when it emits units — one render. */
export interface BuiltInParser {
  readonly info: ConnectorParserInfo;
  parse(run: PipelineRun): Promise<ParsedUnits>;
  render?(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument>;
}

/** The catalogue's own row for `id`. The list is a constant, so a miss is a programming error. */
export function parserInfo(id: ConnectorParserId): ConnectorParserInfo {
  const info = CONNECTOR_PARSERS.find((parser) => parser.id === id);
  if (!info) throw new Error(`unknown built-in parser: ${id}`);
  return info;
}

/** Insert a completed legacy parser where the catalogue orders it — after `wiki`, before `api-specs`. */
export function insertAtCataloguePosition(parsers: ConnectorParserSelection[], added: ConnectorParserSelection): void {
  const rank = CONNECTOR_PARSERS.findIndex((info) => info.id === added.id);
  const at = parsers.findIndex((selection) => {
    const index = CONNECTOR_PARSERS.findIndex((info) => info.id === selection.id);
    return index > rank;
  });
  if (at === -1) parsers.push(added);
  else parsers.splice(at, 0, added);
}

/**
 * `parser:<id>@<version>` as a version-salt list, empty at v1.
 *
 * A delimited array keeps the call sites readable while the catalogue — not the
 * caller — decides what a version above 1 is called.
 */
export function parserVersionSalt(run: PipelineRun, id: ConnectorParserId): string[] {
  const salt = run.parserSalt(id);
  return salt ? [salt] : [];
}

/**
 * {@link repoSubdir}'s parse, applied to a parser selection's own config: the
 * value trimmed and stripped of leading/trailing slashes, empty when absent.
 * `pipelineFromConfig` writes the same normalized value, so a legacy run's
 * subdirectory is unchanged.
 */
export function subdirOf(config: Record<string, unknown>): string {
  const raw = typeof config.subdir === 'string' ? config.subdir.trim() : '';
  return raw.replace(/^\/+|\/+$/g, '');
}

/** `positiveInt`'s parse over a selection's config value: a finite integer > 0, or null. */
export function positiveIntOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function dedupe(warnings: string[]): string[] {
  return [...new Set(warnings)];
}

export function joinSections(prose: string | null, deterministic: string): string {
  return prose ? `${prose}\n\n${deterministic}` : deterministic;
}

/** Joins the parts that have something in them — a wiki page's sections can each be empty. */
export function joinParts(...parts: Array<string | null>): string {
  return parts.filter((p): p is string => !!p && p.trim() !== '').join('\n\n');
}

/** A signature containing a pipe would otherwise end the table cell it sits in. */
export function escapePipes(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/** Steering text becomes a heading: one line, no markdown that could open a block. */
export function escapeHeading(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[`<>[\]\\#*_]/g, '').trim().slice(0, 120) || '—';
}

/**
 * A builder's output as a page block; a builder bug is a dropped diagram and a
 * warning, never a failed page. Both the repo map (a module's class diagram)
 * and the wiki (the architecture flowchart, a flow's sequence) draw through it.
 */
export function diagramBlock(ctx: ConnectorContext, source: string | null, warnings: string[]): string | null {
  if (!source) return null;
  const block = mermaidBlock(source);
  if (!block) warnings.push(t('connector.warning.wiki.diagramInvalid', {}, ctx.locale));
  return block;
}
