import { coversFile, pathCovers } from '../../components/component-match.js';
import type { CodeEdge } from '../../graph/code-edge.js';
import { MENTION_CONFIDENCE, type BuilderInput, type BuilderResult, type ConnectorBuilder } from './builder.types.js';

/**
 * `knowledge.path-mentions` (#1708, docs/features/91 § Relation builders).
 *
 * A page that declares a repository and names a file at the head gets a
 * `RELATED_TO file:<path>` edge — evidence about the page's text, never a
 * usage claim: it writes no declaration, no import and no `connector_links`
 * row, so **Used by** and `knowledge_code_usages` never read it.
 *
 * The match is exact and case-sensitive: a token must equal a `code_files.path`
 * after a leading `./` is stripped. `isCovered`'s substring heuristic is
 * deliberately not reused — a graph edge is a stronger claim than a drift tie.
 *
 * Kept pure: no Prisma, no clock, no locale — the host owns all three.
 */

/** Longest snippet an edge carries — the matched line is the evidence, its tail is not. */
const MAX_SNIPPET = 300;

/** A slash-separated run ending in an extension: `src/a/b.ts`, `./src/a.ts`, `@scope/x/y.ts`. */
const PATH_TOKEN = /(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]{1,10}\b/g;

/** The builder's own settings, with the catalogue's defaults applied. */
interface PathMentionsConfig {
  /** `/`-separated segments a matched path needs; 1 would let a bare file name count. */
  minSegments: number;
  /** Globs whose paths the page may name without claiming them. */
  ignore: string[];
}

/** The widest range a path mention can be asked for; beyond it the setting is a mistake, not a preference. */
const MIN_SEGMENTS_RANGE = { min: 1, max: 8 } as const;

export const pathMentionsBuilder: ConnectorBuilder = {
  id: 'knowledge.path-mentions',
  needsPageText: true,
  build(input: BuilderInput): BuilderResult {
    const { minSegments, ignore } = pathMentionsConfig(input.config);
    const head = new Set(input.files.map((file) => file.path));
    const edges: CodeEdge[] = [];
    for (const page of input.pages) {
      const claimed = new Set<string>();
      for (const line of page.markdown.split('\n')) {
        for (const match of line.matchAll(PATH_TOKEN)) {
          const path = match[0].replace(/^(?:\.\/)+/, '');
          if (claimed.has(path)) continue;
          if (!head.has(path)) continue;
          if (ignore.some((glob) => pathCovers(glob, path))) continue;
          if (path.split('/').length < minSegments) continue;
          // The page's own declaration already documents this file: a
          // RELATED_TO back at it is noise, not evidence.
          if (coversFile(page.paths, path)) continue;
          claimed.add(path);
          edges.push({
            documentId: page.documentId,
            title: page.title,
            type: 'RELATED_TO',
            target: { key: `file:${path}`, type: 'file', name: path },
            confidence: MENTION_CONFIDENCE,
            snippet: line.trim().slice(0, MAX_SNIPPET),
          });
        }
      }
    }
    return { edges, warnings: [] };
  },
};

/**
 * The stored config, or a throw the host turns into the run's `builderFailed`
 * warning naming this builder. A malformed value is refused rather than
 * silently defaulted: a typo in `minSegments` would otherwise change what the
 * binding claims without anyone seeing it.
 */
function pathMentionsConfig(config: Record<string, unknown>): PathMentionsConfig {
  const raw = config.minSegments;
  const minSegments = raw === undefined ? 2 : raw;
  if (
    typeof minSegments !== 'number' ||
    !Number.isInteger(minSegments) ||
    minSegments < MIN_SEGMENTS_RANGE.min ||
    minSegments > MIN_SEGMENTS_RANGE.max
  ) {
    throw new Error(`minSegments must be an integer between ${MIN_SEGMENTS_RANGE.min} and ${MIN_SEGMENTS_RANGE.max}`);
  }
  return { minSegments, ignore: ignoreGlobs(config.ignore) };
}

/**
 * `ignore` as the catalogue's text field stores it — comma- or newline-separated
 * — or as a repo file spells it, an array. Blank entries are dropped.
 */
function ignoreGlobs(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw === 'string') return splitGlobs(raw);
  if (Array.isArray(raw) && raw.every((entry) => typeof entry === 'string')) return raw.flatMap(splitGlobs);
  throw new Error('ignore must be a comma- or newline-separated string, or an array of globs');
}

function splitGlobs(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((glob) => glob.trim())
    .filter(Boolean);
}
