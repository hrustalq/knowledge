import type { AssistantSource } from '@knowledge/contracts';
import { isPageSource, isWebSource } from '@knowledge/contracts';

/**
 * The longest label the transcript draws (#1598). A page title can be a
 * paragraph; a chip's second line is a name, and truncating server-side is
 * what keeps every surface (chip title, popover row, screen reader) from
 * having to invent its own cap.
 */
export const TOOL_LABEL_CHARS = 120;

/**
 * Tools whose answer is a page, so the target is the first page the call
 * returned — `read_document` hands back the one it read, the graph walk and
 * the relations list hand back the pages they reached.
 */
const PAGE_TOOLS = new Set([
  'read_document',
  'explore_document_graph',
  'list_relations',
]);

/** Tools whose target is the internal query the model wrote. Web queries stay out of traces. */
const QUERY_TOOLS = new Set(['search_knowledge', 'search_chat']);

/** Repository tools whose target is the path they were given. */
const CODE_PATH_TOOLS = new Set(['code_read', 'code_tree', 'code_outline']);

/**
 * A human name for what one tool call touched (#1598), from the arguments and
 * the result the harness already has — never from the persisted message.
 *
 * The transcript's rows used to print `arguments`, so a `read_document` row
 * read `{"documentId":"9f2c…"}` and nothing said which page. This names the
 * target instead: the page's title from the sources the tool returned, the
 * query argument, a fetched URL's host and path, a repository path.
 *
 * Non-obvious rules, each covered by `assistant-tool-label.spec.ts`:
 *
 * - The label is the target ONLY. The UI composes it with the tool's own verb
 *   ("Read a page · «…»"), so a label never repeats "read" or "searched".
 * - Page titles come from `sources`, not from the arguments: the arguments
 *   carry a UUID, and resolving it anywhere else would either cost a read per
 *   row or name a page the call did not actually reach. A failed read returns
 *   no sources and therefore no label — the verb alone is the honest row.
 * - `undefined` means "nothing human to show" (an unknown tool, unparseable
 *   arguments, a tool that named no target), never an empty string. The UI
 *   then draws the verb alone rather than falling back to raw JSON.
 * - `code_search` names its target with `query`, not `path`: that is the
 *   argument the shipped tool takes (connectors/code-research/code-tools.ts),
 *   and the query is what the call was about.
 * - Nothing is generated or looked up here; the function is pure, so both
 *   execute callbacks (the `/ask` turn and the chat turn) can share it.
 */
export function toolCallLabel(
  tool: string,
  args: string,
  result: { sources?: AssistantSource[]; ok?: boolean },
): string | undefined {
  if (PAGE_TOOLS.has(tool)) {
    return clip(result.sources?.find(isPageSource)?.title);
  }
  const parsed = parseArgs(args);
  if (!parsed) return undefined;
  if ((tool === 'read_merge_request' || tool === 'resolve_merge_conflicts') && Number.isInteger(parsed.number)) {
    return `!${parsed.number}`;
  }
  if (QUERY_TOOLS.has(tool)) return clip(text(parsed.query));
  if (tool === 'web_fetch') {
    if (result.ok === false) return undefined;
    return clip(hostAndPath(result.sources?.find(isWebSource)?.url ?? text(parsed.url)));
  }
  // No fallback between a tool's own arguments: a target the call did not name
  // is missing, not the next-best argument it happens to carry.
  if (tool === 'code_search') return clip(text(parsed.query));
  if (CODE_PATH_TOOLS.has(tool)) return clip(text(parsed.path));
  return undefined;
}

/** The arguments string as an object; `null` when it is not one (the model may emit anything). */
function parseArgs(args: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(args || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A trimmed non-empty string argument, else `undefined` — a blank argument names nothing. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * A URL without its scheme or query string: `docs.example.com/path`. The
 * query is dropped because it is usually tracking, often longer than the
 * page's name, and never what the reader is being told was read. A URL that
 * will not parse (and is not plainly http/https) names no target.
 */
function hostAndPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
  try {
    const parsed = new URL(absolute);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      return undefined;
    if (!parsed.host) return undefined;
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/** A label capped at {@link TOOL_LABEL_CHARS}, ellipsised rather than cut mid-word. */
function clip(value: string | undefined): string | undefined {
  const label = value?.trim();
  if (!label) return undefined;
  if (label.length <= TOOL_LABEL_CHARS) return label;
  return `${label.slice(0, TOOL_LABEL_CHARS - 1).trimEnd()}…`;
}
