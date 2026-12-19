import { currentTrace, newTraceId, withTrace } from '@knowledge/observability/trace';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AssistantWebSource, WebAccessDenial, WebAccessMode } from '@knowledge/contracts';
import type { AssistantToolContext } from './assistant-tool-types.js';
import type { Env } from '../config/env.js';
import { SourcePolicyService } from '../ai/source-policy.service.js';
import { readCapped } from '../common/read-capped.js';
import { safeFetch } from '../common/safe-fetch.js';
import { wrapUntrusted as wrapUntrustedPayload } from '../common/untrusted.js';
import { extractArticle, type ExtractedArticle } from '../import/parsers/html-to-markdown.js';
import { inferTitle } from '../import/parsers/parser.types.js';
import { pdfToMarkdown } from '../import/parsers/pdf-text.js';
import { currentLocale, t } from '../i18n/t.js';

type WebTrace = { searchId: string } | { fetchId: string };
type WebContext = Pick<AssistantToolContext, 'cite' | 'webCandidates'>;

// Only engine names from searxng/settings.yml may enter diagnostics. A backend
// response, including its attribution fields, is untrusted.
const ENGINES = new Set([
  'bing', 'yahoo', 'mwmbl', 'wikipedia', 'stackoverflow', 'github', 'mdn', 'hackernews',
  'arxiv', 'crossref', 'openalex', 'semantic scholar', 'bing news', 'duckduckgo news', 'wikinews',
]);
const SAFE_SEARCH = '2';

interface WebSearchHit {
  engine: string;
  rank: number;
  position?: number;
  title: string;
  url: string;
  site: string;
  snippet: string;
}

export interface WebToolResult {
  content: string;
  ok: boolean;
  sources: AssistantWebSource[];
}

/** Bound on what one page contributes to the context window. */
const MAX_PAGE_CHARS = 20_000;
/** SearXNG returns dozens; the model needs a shortlist, not a results page. */
const MAX_RESULTS = 8;
/**
 * What `web_search` may ask for, and the SearXNG category that answers it.
 *
 * A query with no category reaches only the `general` engines, so the code,
 * science and news engines in `searxng/settings.yml` fire only when their
 * category is named (#978). One category per kind, never a union: asked
 * together, SearXNG interleaves a keyword engine's hits above the general web.
 */
export const WEB_SEARCH_KINDS = { general: 'general', code: 'it', science: 'science', news: 'news' } as const;
export type WebSearchKind = keyof typeof WEB_SEARCH_KINDS;

/** Anything the model sends that is not a kind is a general search. */
export function webSearchKind(raw: unknown): WebSearchKind {
  return typeof raw === 'string' && Object.hasOwn(WEB_SEARCH_KINDS, raw) ? (raw as WebSearchKind) : 'general';
}

/** Redirect hops followed by hand, each one policy-checked. */
const MAX_REDIRECTS = 5;
/**
 * Below this, a page is reported as thin rather than served as an answer.
 *
 * Chosen against the two failure modes it sits between: a script-rendered shell
 * or a nav-only page yields tens of words, while a genuinely short but real
 * page — a changelog entry, an API reference stub — clears a hundred. Set
 * higher this note fires on real content and stops being read; set lower it
 * misses the empty shells it exists for.
 */
const THIN_ARTICLE_WORDS = 120;

/**
 * The two web tools (docs/features/25).
 *
 * The web is a **tool** here, not a connector. A connector (docs/features/19)
 * makes an external page into a document — indexed, chunked, embedded,
 * graph-linked, diffable, permanent. These calls are ephemeral: results live
 * for the turn, and the citations outlive it only as source records on the
 * message. A page fetched to settle one question should not become a document
 * in someone's project.
 *
 * Search is a self-hosted SearXNG, and the reason is not price. SearXNG returns
 * **URLs and snippets and fetches nothing**, so the platform holds a list of
 * candidates before any page is retrieved: it filters by policy first and
 * fetches second. That ordering is the entire reason a blocked domain can be
 * enforced at the fetch rather than asked for in a prompt — which is exactly
 * what provider-native web search (OpenAI's, Anthropic's, Gemini grounding,
 * OpenRouter `:online`) cannot offer, because those search *and fetch*
 * server-side and hand back URLs the model has already read.
 */
@Injectable()
export class WebResearchService {
  private readonly logger = new Logger(WebResearchService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly policies: SourcePolicyService,
  ) {}

  // The root logger mixes in the request route and caller ids. Replace that
  // context for the log call alone, keeping the real scope for policy and DB work.
  private record<T extends WebTrace & { event: string }>(fields: T): void {
    const traceId = 'searchId' in fields ? fields.searchId : fields.fetchId;
    withTrace({ traceId, source: currentTrace()?.source ?? 'http' }, () => this.logger.log(fields));
  }

  // ---- web_search -----------------------------------------------------------

  async search(
    workspaceId: string,
    query: string,
    mode: WebAccessMode,
    limit = 5,
    kind: WebSearchKind = 'general',
    ctx: WebContext = {},
  ): Promise<WebToolResult> {
    if (mode === 'off') return deny('mode-off');

    const base = this.config.get('WEB_SEARCH_URL', { infer: true });
    if (!base) return fail(t('error.web.searchUnconfigured'));

    const searchId = newTraceId();
    const language = currentLocale();
    this.record({ event: 'web.search', searchId, language, safeSearch: SAFE_SEARCH, kind });
    let hits: WebSearchHit[];
    try {
      hits = await this.querySearx(base, query, kind, language, searchId);
    } catch {
      // SearXNG scrapes upstream engines and can be rate-limited or blocked by
      // them: free in money, not free in reliability. The model is told which
      // it is, so it can fall back to the workspace rather than retry blindly.
      this.record({ event: 'web.search.failed', searchId });
      return fail(t('error.web.searchFailed'));
    }

    // Policy first, fetch second. A result the workspace may not read is not a
    // result — showing it and refusing the follow-up fetch would spend a turn
    // teaching the model what it cannot have.
    const terms = topicTerms(query);
    const allowed: AssistantWebSource[] = [];
    for (const hit of hits) {
      if (allowed.length >= Math.min(limit, MAX_RESULTS)) break;
      const { engine, rank, position, url, title, site, snippet } = hit;
      const candidateId = newTraceId();
      const trace = { searchId, candidateId, engine, rank, position };
      const excluded = excludeCandidate(terms, hit, allowed);
      if (excluded) {
        this.record({ event: 'web.candidate', ...trace, outcome: excluded });
        continue;
      }
      if (await this.refusal(workspaceId, url, mode, trace)) continue;
      ctx.webCandidates?.set(url, candidateId);
      const source: AssistantWebSource = { kind: 'web', retrieval: 'search', url, site, title, snippet: snippet || undefined };
      source.cite = ctx.cite?.(source);
      allowed.push(source);
    }

    if (allowed.length === 0) {
      return {
        ok: true,
        sources: [],
        content: JSON.stringify({
          results: [],
          note:
            mode === 'allowlist'
              ? 'No results from domains this workspace allows. Say so plainly rather than guessing, ' +
                'and fall back to search_knowledge.'
              : 'The search returned nothing usable. Say so plainly rather than guessing.',
        }),
      };
    }

    return {
      ok: true,
      sources: allowed,
      content: wrapUntrusted(
        JSON.stringify({
          results: allowed.map(({ cite, title, url, site, snippet }) => ({ cite, title, url, site, snippet })),
        }),
        'web_search',
      ),
    };
  }

  /** A policy lookup can resolve a name but never requests a page. */
  private async refusal(workspaceId: string, url: string, mode: WebAccessMode, trace: WebTrace): Promise<WebToolResult | undefined> {
    const host = URL.parse(url)?.hostname ?? '';
    if (adultHost(host)) {
      this.record({ event: 'web.policy', ...trace, outcome: 'adult' });
      return fail(t('error.web.adult'));
    }
    const decision = await this.policies.decide(workspaceId, url, mode, {
      onDns: () => this.record({ event: 'web.dns', ...trace }),
    });
    this.record({ event: 'web.policy', ...trace, outcome: decision.ok ? 'allowed' : decision.reason });
    if (!decision.ok) return deny(decision.reason, decision.detail);
  }

  // ---- web_fetch ------------------------------------------------------------

  async fetchPage(workspaceId: string, rawUrl: string, mode: WebAccessMode, ctx: WebContext = {}): Promise<WebToolResult> {
    const fetchId = newTraceId();
    const candidateId = ctx.webCandidates?.get(URL.parse(rawUrl)?.href ?? rawUrl);
    const trace = { fetchId, candidateId };
    this.record({ event: 'web.fetch', ...trace });
    const result = await this.retrieve(workspaceId, rawUrl, mode, ctx, trace)
      .catch(() => fail(t('error.web.fetchFailed')));
    this.record({ event: 'web.fetch.finished', ...trace, outcome: result.ok ? 'read' : 'failed' });
    return result;
  }

  private async retrieve(workspaceId: string, rawUrl: string, mode: WebAccessMode, ctx: WebContext, trace: WebTrace): Promise<WebToolResult> {
    const timeoutMs = this.config.get('WEB_TIMEOUT_MS', { infer: true });
    const maxBytes = this.config.get('WEB_FETCH_MAX_BYTES', { infer: true });

    let bytes: Uint8Array;
    let contentType = '';
    let finalUrl: URL;
    try {
      // Every hop is decided, not just the last one. `redirect: 'follow'` lets
      // undici connect to each intermediate itself, so a chain from an allowed
      // domain to 169.254.169.254 issues that internal request and is refused
      // only afterwards: the body is withheld, but the GET already happened,
      // and a GET is not always free of consequence. Following by hand is what
      // makes the policy a gate rather than a filter on the way out.
      // One deadline for the whole chain, not one per hop: WEB_TIMEOUT_MS is
      // the budget for retrieving *a page*, and a per-hop signal would let five
      // redirects quietly spend five times it.
      const deadline = AbortSignal.timeout(timeoutMs);

      let target = rawUrl;
      let response: Response;
      for (let hop = 0; ; hop += 1) {
        const step = { ...trace, hop, destinationId: ctx.webCandidates?.get(URL.parse(target)?.href ?? target) ?? newTraceId() };
        const refused = await this.refusal(workspaceId, target, mode, step);
        if (refused) return refused;
        this.record({ event: 'web.http.attempt', ...step });
        // safeFetch, not fetch: the policy decision above resolved the host to
        // decide, and this resolves it again to dial. `safeFetch` refuses a
        // private address inside the connection's own lookup, which is the only
        // place the two cannot disagree.
        response = await safeFetch(
          target,
          {
            redirect: 'manual',
            signal: deadline,
            headers: { accept: 'text/html,text/plain;q=0.9,*/*;q=0.1', 'user-agent': USER_AGENT },
          },
          this.policies.allowPrivate,
        );

        const location = response.headers.get('location');
        const redirect = response.status >= 300 && response.status < 400 && !!location;
        this.record({ event: 'web.http.response', ...step, status: response.status, redirect });
        if (!redirect) break;

        // An unread body holds its connection open until GC; we are about to
        // abandon this one for the next hop.
        await response.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) return fail(t('error.web.fetchRedirects'));

        // Relative Location headers are legal and common.
        target = new URL(location, target).href;
      }

      // Both of these abandon the body, so both release it first — readCapped
      // is the only path below that reads one, and it cancels its own.
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return fail(t('error.web.fetchStatus', { status: response.status }));
      }
      finalUrl = new URL(target);

      const type = response.headers.get('content-type') ?? '';
      // PDFs are admitted here (docs/features/29). Refusing them was the gap
      // that cost the most for the least reason: a standard, a whitepaper and a
      // spec are all PDFs, so research questions land on one constantly, and
      // `unpdf` has been a dependency since feature 16 — the format was refused
      // by a regex, not for want of a parser.
      if (!/text\/html|text\/plain|application\/xhtml|application\/pdf/i.test(type)) {
        await response.body?.cancel().catch(() => {});
        return fail(t('error.web.fetchType', { type: type.split(';')[0] || 'unknown' }));
      }
      contentType = type;
      // Counted off the stream, in bytes; a cut mid-sequence leaves one replacement char the extractor never minds.
      bytes = (await readCapped(response, maxBytes)).bytes;
    } catch {
      return fail(t('error.web.fetchFailed'));
    }

    // What arrived decides how it is read (docs/features/29), because the two
    // formats pose different questions.
    //
    // HTML asks "which part of this page is the article": `extractArticle`
    // scores the DOM, and `htmlToMarkdown` underneath it — unchanged — stays the
    // single answer to how HTML becomes *our* markdown. Feature 25 was right
    // that a second serializer would mean maintaining two answers to one
    // question; this is a scoring pass in front of the one serializer, not a
    // rival to it.
    //
    // A PDF has no article to find — it has glyphs at coordinates — so it is
    // reconstructed rather than scored, by the font-size ranking feature 16
    // already built.
    const notes: string[] = [];
    let article: ExtractedArticle;
    if (/application\/pdf/i.test(contentType)) {
      try {
        const pdf = await pdfToMarkdown(bytes);
        article = {
          markdown: pdf.markdown,
          // Only a declared metadata title is authoritative. Where a PDF
          // declares none, its reconstructed headings make a far better
          // citation label than the bare hostname this would otherwise fall
          // through to — a cited paper reading `arxiv.org` is a worse citation
          // than one reading its own title.
          title: pdf.title ?? inferTitle(pdf.markdown, lastPathSegment(finalUrl)),
          wordCount: pdf.words,
          fellBack: false,
        };
        // A scanned PDF is a picture of a document. The parser already works
        // this out; saying so here is what stops the model reading an empty
        // transcript as the document having nothing to say.
        if (pdf.needsOcr) {
          notes.push(
            'This PDF appears to be scanned images rather than text, so almost nothing could be read from it. Do not treat that emptiness as the document saying nothing.',
          );
        }
      } catch {
        return fail(t('error.web.fetchPdf'));
      }
    } else {
      article = await extractArticle(new TextDecoder().decode(bytes), finalUrl.href);
    }

    const title = article.title ?? finalUrl.hostname;
    const truncated = article.markdown.length > MAX_PAGE_CHARS;
    const body = truncated
      ? `${article.markdown.slice(0, MAX_PAGE_CHARS)}\n\n…[truncated]`
      : article.markdown;

    if (!body.trim()) return fail(t('error.web.fetchEmpty'));

    // What came back, said plainly. These are model-facing, so they are literal
    // English like `wrapUntrusted` and the search note, not `t()` — the reader
    // never sees them, the model does.
    //
    // A page that yields almost nothing is the failure this tool hides worst:
    // a near-empty result reads to the model as "the page says nothing", and it
    // answers confidently from it. Reported, never a failure — the little that
    // came back may still be the answer, and refusing it would be worse.
    if (article.wordCount > 0 && article.wordCount < THIN_ARTICLE_WORDS) {
      notes.push(
        'Very little text survived extraction. This page may be script-rendered, gated, or mostly navigation — treat it as weak evidence and say so rather than answering confidently from it.',
      );
    }
    if (article.fellBack) {
      notes.push(
        'Article detection failed, so this is the whole page serialized: it may still contain navigation, sidebars and comments.',
      );
    }

    const fetchedAt = new Date().toISOString();
    const source: AssistantWebSource = {
      kind: 'web',
      retrieval: 'read',
      url: finalUrl.href,
      site: displayHost(finalUrl),
      title,
      snippet: body.slice(0, 240).replace(/\s+/g, ' ').trim(),
      fetchedAt,
    };
    source.cite = ctx.cite?.(source);
    return {
      ok: true,
      sources: [source],
      content: wrapUntrusted(
        JSON.stringify({
          cite: source.cite,
          url: finalUrl.href,
          title,
          fetchedAt,
          // Defuddle reads these off the page; they are what lets an answer say
          // how old a source is and who wrote it, rather than only where it lives.
          ...(article.author ? { author: article.author } : {}),
          ...(article.published ? { published: article.published } : {}),
          words: article.wordCount,
          ...(notes.length ? { notes } : {}),
          markdown: body,
        }),
        'web_fetch',
      ),
    };
  }

  // ---- SearXNG --------------------------------------------------------------

  private async querySearx(base: string, query: string, kind: WebSearchKind, language: string, searchId: string): Promise<WebSearchHit[]> {
    const url = new URL('/search', base.replace(/\/$/, ''));
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    url.searchParams.set('safesearch', SAFE_SEARCH);
    url.searchParams.set('language', language);
    url.searchParams.set('categories', WEB_SEARCH_KINDS[kind]);

    const response = await fetch(url, {
      signal: AbortSignal.timeout(this.config.get('WEB_TIMEOUT_MS', { infer: true })),
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });
    if (!response.ok) {
      this.record({ event: 'web.search.response', searchId, status: response.status });
      throw new Error('Search backend unavailable');
    }
    const payload = (await response.json()) as { results?: unknown };
    const rows = Array.isArray(payload.results) ? payload.results : [];
    const hits: WebSearchHit[] = [];
    for (const [index, row] of rows.slice(0, MAX_RESULTS * 3).entries()) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      if (typeof r.url !== 'string' || typeof r.title !== 'string') continue;
      const parsed = URL.parse(r.url);
      if (!parsed) continue;
      const engine = r.engine ?? (Array.isArray(r.engines) ? r.engines[0] : undefined);
      const position = Array.isArray(r.positions) ? r.positions[0] : undefined;
      hits.push({
        engine: typeof engine === 'string' && ENGINES.has(engine) ? engine : 'unknown',
        rank: index + 1,
        position: Number.isSafeInteger(position) && position > 0 ? position : undefined,
        url: parsed.href,
        site: displayHost(parsed),
        title: r.title,
        snippet: typeof r.content === 'string' ? r.content : '',
      });
    }
    return hits;
  }
}

// Label boundaries cover subdomains and absolute DNS names without matching
// innocent substrings such as "adulteducation". SafeSearch alone cannot guard
// pasted URLs or redirect destinations.
function adultHost(host: string): boolean {
  return /(?:^|[.-])(?:adult|xxx|porn|porno|pornhub|xvideos|xnxx|xhamster|redtube|youporn|onlyfans|chaturbate|sexcam|rule34)(?:[.-]|$)/i.test(host);
}

// ponytail: lexical evidence misses full translations without shared terms,
// revisit with multilingual ranking if those become a frequent false negative.
const FILLER = new Set('a an the of to and or in for on with is are how what do does from by as guide tutorial best и в на с для по как что это из от к о'.split(' '));

function topicTerms(text: string): Set<string> {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(word => !FILLER.has(word)));
}

function excludeCandidate(terms: Set<string>, hit: WebSearchHit, allowed: AssistantWebSource[]) {
  if (allowed.some(source => source.url === hit.url)) return 'duplicate';
  const text = `${hit.title} ${hit.snippet}`;
  if (/\b(?:free porn|xxx videos?|porn videos?)\b|порно[ -]?видео/iu.test(text)) return 'adult';
  const evidence = topicTerms(`${text} ${hit.site} ${new URL(hit.url).pathname}`);
  if (terms.size && ![...terms].some(term => evidence.has(term))) return 'off-topic';
}

const USER_AGENT = 'knowledge-platform/1.0 (+web research; docs/features/25)';

/** The host as a reader recognises it — `docs.example.com`, never `www.`. */
export function displayHost(url: URL): string {
  return url.hostname.replace(/^www\./, '');
}

/**
 * The last path segment, which is what a URL carries in place of a filename.
 *
 * `inferTitle` ends on a filename, and a fetched document has none — the URL is
 * the only name it ever had.
 */
function lastPathSegment(url: URL): string {
  const segment = url.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(segment) || url.hostname;
  } catch {
    // A malformed percent-escape is not a reason to fail a fetch that worked.
    return segment || url.hostname;
  }
}

/**
 * Every fetched body is wrapped identically — see `common/untrusted.ts` for why
 * the wrapper takes no argument from policy. Shared with the repository tools.
 */
function wrapUntrusted(payload: string, tool: string): string {
  return wrapUntrustedPayload(payload, tool, 'web');
}

/**
 * A refusal says which rule refused, plainly, and where it can be changed —
 * rather than failing quietly. The message is written for the person reading
 * the transcript as much as for the model, because a pasted link that vanishes
 * without explanation reads as the assistant ignoring them.
 */
function deny(reason: WebAccessDenial, detail?: string): WebToolResult {
  return {
    ok: false,
    sources: [],
    content: JSON.stringify({
      error: t(`error.web.denied.${reason}`, { detail: detail ?? '' }),
      reason,
      // Told once, here, so the model relays the fix instead of inventing one.
      remedy: reason === 'unsafe' ? undefined : t('error.web.remedy'),
    }),
  };
}

function fail(message: string): WebToolResult {
  return { ok: false, sources: [], content: JSON.stringify({ error: message }) };
}
