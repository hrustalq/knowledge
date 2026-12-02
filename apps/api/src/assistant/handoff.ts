import type { AssistantMessageInfo } from '@knowledge/contracts';
import { isPageSource } from '@knowledge/contracts';

/**
 * The context block an accepted handoff carries (#1478, part of #1461).
 *
 * The offering message is the only source: the thread's text history already
 * travels with the turn, and what that turn gathered — the pages it cited and
 * the tools it ran — is the half a plain history replay loses. Nothing here
 * re-runs a tool: the raw output was never persisted, and running the calls
 * again would be a second charge for an answer that already exists. The block
 * says what was touched, and the target re-reads with `read_document` before
 * relying on anything.
 *
 * The text is page-derived DATA. The caller wraps it (`wrapUntrusted`) and
 * pushes it into the user turn, first — never into the system prompt.
 */

/** Most cited pages the block lists; the rest are counted, not expanded. */
export const HANDOFF_PAGE_CAP = 12;
/** Most tool calls the block lists; the trace is a summary, not a replay. */
export const HANDOFF_CALL_CAP = 12;
/** Longest arguments string per call — enough to recognise the call, not the payload. */
export const HANDOFF_ARGUMENT_CHARS = 300;

/**
 * Calls that shape the conversation rather than gather anything: a switch, a
 * question, a rendered widget. Listing them would tell the target nothing it
 * does not already see above.
 */
const NOT_CONTEXT_TOOLS = new Set(['request_agent_mode', 'ask_user', 'render_component']);

/** A page as the target may still read it — the current row, under the caller's current ACL. */
export interface HandoffPage {
  id: string;
  title: string;
}

/**
 * The block, or null when there is neither a readable page nor a call.
 *
 * Each cited page is re-read through `canRead`, never trusted from the stored
 * source: the stored title may be stale and the caller's ACL may have narrowed
 * since. A page that cannot be opened now is dropped and counted, and its
 * title never appears — the target is told some are gone, never which.
 */
export async function handoffGrounding(
  message: Pick<AssistantMessageInfo, 'sources' | 'toolCalls'>,
  canRead: (documentId: string) => Promise<HandoffPage | null>,
): Promise<string | null> {
  const seen = new Set<string>();
  const pages: string[] = [];
  let unavailable = 0;
  let moreCited = 0;
  for (const source of message.sources) {
    if (!isPageSource(source) || seen.has(source.documentId)) continue;
    seen.add(source.documentId);
    if (pages.length >= HANDOFF_PAGE_CAP) {
      moreCited++;
      continue;
    }
    const page = await canRead(source.documentId);
    if (!page) {
      unavailable++;
      continue;
    }
    pages.push(`"${page.title}" (documentId ${page.id})`);
  }

  const calls = message.toolCalls
    .filter((call) => !NOT_CONTEXT_TOOLS.has(call.tool))
    .slice(0, HANDOFF_CALL_CAP)
    .map((call) => `${call.tool}(${call.arguments.slice(0, HANDOFF_ARGUMENT_CHARS)}) ${call.ok ? 'ok' : 'failed'}`);

  if (pages.length === 0 && calls.length === 0) return null;

  const lines = ['The previous agent gathered this for the same request:'];
  if (pages.length) lines.push(`- Pages it cited: ${pages.join('; ')}`);
  if (moreCited) lines.push(`- ${moreCited} more cited page(s) are not listed here.`);
  if (calls.length) lines.push(`- Tools it ran: ${calls.join('; ')}`);
  if (unavailable)
    lines.push(`- ${unavailable} cited page(s) are no longer available to you — do not assume their contents.`);
  lines.push('Re-read any page with read_document before relying on it.');
  return lines.join('\n');
}
