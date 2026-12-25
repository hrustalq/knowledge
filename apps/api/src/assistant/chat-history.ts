import { isPageSource, openedMergeRequests, UUID_RE, type AssistantAskSource, type AssistantMessageInfo } from '@knowledge/contracts';
import { LISTED_PAGE } from '../common/listed-page.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { CiteLabels, notePassage } from './citations.js';

const BASE_CHARS = 4_000;
const PAGE_CAP = 24;
const TEXT_CAP = 3;
const INDEX_CHARS = 4_000;
const EXCERPT_CHARS = 24_000;
const EXTRA_CHAT_CHARS = 12_000;
const OMITTED = '\n[… clipped …]\n';

/** A review card or a stopped reply can have a completed write and no text. */
function historyText(message: AssistantMessageInfo) {
  const opened = openedMergeRequests(message.toolCalls);
  // Use ordinary references. A bracketed receipt here teaches the model to
  // write another receipt on the next turn, even when it made no changes.
  if (!opened.length) return message.content;
  return [message.content, opened.map(n => '!' + n).join(', ')].filter(Boolean).join('\n');
}

/** Spend spare room on the newest messages. A long reply often puts its conclusion or MR link last. */
export function chatHistory(prior: AssistantMessageInfo[], extra: number) {
  let remaining = Math.min(extra, EXTRA_CHAT_CHARS);
  return prior.toReversed().map(message => {
    const { role } = message;
    const content = historyText(message);
    const bonus = Math.min(remaining, Math.max(0, content.length - BASE_CHARS));
    remaining -= bonus;
    const size = BASE_CHARS + bonus;
    if (content.length <= size) return { role, content };
    const tail = Math.floor(size / 4);
    return { role, content: content.slice(0, size - tail - OMITTED.length) + OMITTED + content.slice(-tail) };
  }).reverse();
}

/** Preserve the last 15 messages and the space for excerpts and longer
 * replies. Short conversations can fit many earlier turns in the remainder.
 * Use at most half a known window for initial text, keeping the previous
 * allowance if it is already full. */
export function paneHistory(messages: AssistantMessageInfo[], limit: number | null, promptChars: number) {
  let start = Math.max(0, messages.length - 15);
  const ceiling = limit ? Math.min(60_000, limit * 2 - promptChars) : 60_000;
  const cost = (message: AssistantMessageInfo) => Math.min(BASE_CHARS, historyText(message).length);
  let spare = ceiling - messages.slice(start).reduce((n, m) => n + cost(m), 0);
  const room = Math.max(0, Math.min(EXTRA_CHAT_CHARS + INDEX_CHARS + EXCERPT_CHARS, spare));
  spare -= room;
  while (start > 0) {
    spare -= cost(messages[start - 1]!);
    if (spare < 0) break;
    start--;
  }
  return { priorTurns: messages.slice(start), room };
}

type Page = { documentId: string; title: string };
type ReadPage = (id: string) => Promise<{ markdown: string; revisionId: string }>;

/** Rank by turn, then citations, then direct reads. A search hit alone warrants a reference only. */
function candidates(prior: AssistantMessageInfo[], excluded: ReadonlySet<string>) {
  const ids = new Map<string, boolean>();
  let age = 0;
  for (const message of prior.toReversed()) {
    if (message.role !== 'assistant') continue;
    const cited = new Set(message.citations.flatMap(c => c.cites));
    const pages = message.sources.filter(isPageSource).map(source => ({
      id: source.documentId,
      rank: cited.has(source.cite ?? '') ? 2 : Number(source.factClass === 'explicit' && !source.snippet),
    }));
    for (const { id, rank } of pages.sort((a, b) => b.rank - a.rank)) {
      if (excluded.has(id) || !UUID_RE.test(id)) continue;
      if (!ids.get(id)) ids.set(id, age < 3 && rank > 0);
      if (ids.size === PAGE_CAP) return ids;
    }
    age++;
  }
  return ids;
}

function directory(pages: Page[], budget: number): string {
  // Most lists fit in one pass. If necessary remove whole entries, keeping valid JSON and closing tags.
  while (pages.length) {
    const block = wrapUntrusted(JSON.stringify(pages), 'recent_pages', 'document');
    if (block.length + 2 <= budget) return block;
    pages.pop();
  }
  return '';
}

/** Refresh only currently visible pages. No previous snippets, tool arguments or citation labels. */
export async function recentPages(
  prisma: PrismaService,
  scope: AccessScope,
  prior: AssistantMessageInfo[],
  excluded: ReadonlySet<string>,
  room: number,
  read: ReadPage,
  labels: CiteLabels,
  passages: Map<string, string>,
) {
  const blocks: string[] = [];
  const sources: AssistantAskSource[] = [];
  const ids = candidates(prior, excluded);
  if (!ids.size || room < 512) return { blocks, sources };
  const rows = await prisma.document.findMany({
    where: {
      workspaceId: scope.workspaceId, id: { in: [...ids.keys()] }, archivedAt: null,
      ...LISTED_PAGE, AND: [visibilityWhere(scope)],
    },
    select: { id: true, title: true },
  });
  const titles = new Map(rows.map(row => [row.id, row.title]));
  const pages = [...ids.keys()].flatMap(documentId => {
    const title = titles.get(documentId);
    return title ? [{ documentId, title: title.slice(0, 100) }] : [];
  });
  const budget = Math.max(0, Math.min(EXCERPT_CHARS, room - INDEX_CHARS));
  const count = Math.min(TEXT_CAP, Math.floor(budget / 2_000));
  const targets = pages.filter(p => ids.get(p.documentId)).slice(0, count);
  // A page removed between the permission check and the read can still be looked up explicitly.
  const bodies = await Promise.all(targets.map(p => read(p.documentId).catch(() => null)));
  for (const [i, body] of bodies.entries()) {
    if (!body?.markdown.trim()) continue;
    const page = targets[i];
    const max = Math.min(12_000, Math.floor(budget / targets.length));
    const heading = JSON.stringify(page);
    const excerpt = body.markdown.slice(0, max - 800);
    const suffix = excerpt.length < body.markdown.length ? '\n[excerpt ends]' : '';
    const block = wrapUntrusted(`[S${labels.size + 1}] ${heading}\n${excerpt}${suffix}`, 'recent_document', 'document');
    if (block.length + 2 > max) continue;
    const source = labels.tag<AssistantAskSource>({ ...page, revisionId: body.revisionId, factClass: 'explicit' });
    notePassage(passages, source.cite, excerpt);
    sources.push(source);
    blocks.push(block);
  }
  const index = directory(pages.filter(p => !sources.some(s => s.documentId === p.documentId)), Math.min(INDEX_CHARS, room));
  if (index) blocks.push(index);
  return { blocks, sources };
}
