// ---------------------------------------------------------------------------
// Skills Hub Agent Skill source adapter (#1911, milestone 17 "Install and
// reuse Agent Skills across Knowledge agents", Phase 2 "Source adapters").
//
// Resolve a public skills-hub.ai listing (`https://skills-hub.ai/skills/<slug>`
// or a bare slug) into a complete skill package. The listing is a marketing
// page, not a package: what it actually exposes (read from
// https://skills-hub.ai/skills/alirezarezvani-ui-design-system and a
// repository-less listing on 2026-12-21) is —
//
//   * the source repository as a bare link in `div.sp-repo` (the anchor's
//     `href` names `github.com/<owner>/<repo>`; the live page never
//     carries a `/tree/<ref>/<path>` or `/blob/<ref>/…/SKILL.md` suffix, but
//     the parser accepts one because `parseSkillGitHubLocator` splits it);
//   * the skill name and the advertised registry version, both as a
//     schema.org `SoftwareApplication` JSON-LD block whose `url` is the
//     listing itself (`name` = `ui-design-system`, `softwareVersion` =
//     `1.0.3`), and again in the visible `h1.sp-title` / `dl.sp-dl` details;
//   * the SKILL.md **body** only, rendered to HTML inside
//     `section.sp-reader .instructions-body` (frontmatter is stripped, so the
//     page never yields a parseable SKILL.md); the only companion files the
//     page declares are the package-relative paths its body names in `<code>`
//     spans and renders as markdown links (`scripts/design_token_generator.py`,
//     `references/component-architecture.md`, …);
//   * a "Download SKILL.md" control in `ul.sp-install-more` whose handler calls
//     the same-host, publicly readable, documented JSON endpoint
//     `GET /api/v1/skills/<slug>/versions/<version>/files/SKILL.md` →
//     `{ relativePath: 'SKILL.md', content: '---\nname: …' }` (the exact file,
//     frontmatter included; 404 when the version has no file tree). That is
//     the same-host standalone SKILL.md permalink this adapter fetches for a
//     listing with no source repository — it never synthesizes frontmatter.
//   * trust badges ("Verified copy", "Security scan grade A", "Reviewed") and
//     the vendor CLI install command; all of it is ignored, never parsed into
//     the result and never used to skip validation.
//
// The site also serves a documented public JSON API (`/api/v1/openapi.json`):
// `GET /api/v1/skills/{slug}` → the same name / `latestVersion` /
// `githubRepoUrl` / body-only `instructions` (SkillDetail, 40+ fields),
// `…/versions/{version}/files` → `{ files: [{ relativePath, bytes, lines,
// sha256 }] }`, `…/files/{*}` → `{ relativePath, content }`. The adapter
// parses the public listing HTML as the contract fixes (it is the URL a person
// pastes, and `robots.txt` disallows `/api/` for crawlers) and touches the
// JSON API only for the standalone SKILL.md permalink the listing's own
// Download control calls.
//
// Flow: locator → bounded listing GET (fixed anonymous headers, manual
// same-host redirects, capped body, one whole-call deadline shared with the
// GitHub calls, node limit enforced during a bounded parse pass) → pure
// listing parse → either the GitHub adapter (discovery pinned to one commit,
// then a pinned fetch of the matched folder; the fetched package's parsed
// name and declared companion files must agree with the listing, else
// `skill-name-mismatch` / `missing-companions`; `status: 'resolved'` or
// `status: 'choices'` when the advertised name matches several folders — a
// choice carries the listing's companion paths and is completed with
// `resolveSkillsHubChoice` through the same pinned fetch and validation) or an
// explicit `status: 'standalone-preview'` (one file, `completeness-warning`,
// no digest claim; refused as `missing-companions` when the downloaded
// SKILL.md or the listing names a companion file it cannot supply, and as
// `skill-name-mismatch` when the downloaded manifest disagrees with the
// advertised name). Never splits the slug into an owner/repo guess, never runs
// the vendor CLI, never reuses its trust verdict.
//
// Pure module otherwise: no Nest, no database, no filesystem, no shell, no
// environment read. Production dials through `safeFetch`; specs inject
// `fetchImpl`. Every GitHub request goes through `skill-github.ts` with its
// own GitHub-API-only rules.
// ---------------------------------------------------------------------------

import { JSDOM } from 'jsdom';
import { defaultTreeAdapter, parse, type DefaultTreeAdapterMap, type TreeAdapter } from 'parse5';
import { marked } from 'marked';
import type { SkillPackageErrorCode, SkillProvenance } from '@knowledge/contracts/ai/skills';
import { readCapped } from '../common/read-capped.js';
import { safeFetch } from '../common/safe-fetch.js';
import {
  discoverGitHubSkill,
  fetchGitHubSkill,
  GITHUB_SKILL_LIMITS,
  parseSkillGitHubLocator,
  type FetchedGitHubSkill,
  type GitHubFetch,
  type GitHubSkillCandidate,
  type GitHubSkillContext,
  type GitHubSkillFailure,
  type GitHubSkillSourceResult,
} from './skill-github.js';
import { parseSkillManifest, type ParsedSkillManifest } from './skill-manifest.js';
import { SKILL_TREE_MAX_PATH_LENGTH, type SkillTreeEntry, type SkillTreeManifest } from './skill-tree.js';

/** Hosts approved for the listing and for a same-host standalone SKILL.md permalink. */
export const SKILLS_HUB_HOSTS = ['skills-hub.ai', 'www.skills-hub.ai'] as const;

/** Canonical origin for a slug-only locator and for the same-host file permalink. */
export const SKILLS_HUB_DEFAULT_ORIGIN = 'https://skills-hub.ai';

/** A listing slug: lowercase kebab, 1–100 characters. */
export const SKILLS_HUB_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** Budgets enforced per listing resolve unless `listingLimits` overrides them. */
export interface SkillsHubListingLimits {
  /** Largest listing body (or standalone SKILL.md response) read; over it is `response-too-large`. Default 1 MiB. */
  listingBytes: number;
  /** Wall-clock timeout for one listing request, in milliseconds. Default 15 000. */
  listingTimeoutMs: number;
  /** Most redirect hops the listing walk follows. Default 3. */
  listingRedirects: number;
  /** Most nodes (elements, text, comments and doctypes) a listing page may hold before `too-many-nodes`. Default 20 000. */
  maxListingNodes: number;
}

export const SKILLS_HUB_LISTING_LIMITS: SkillsHubListingLimits = {
  listingBytes: 1_048_576,
  listingTimeoutMs: 15_000,
  listingRedirects: 3,
  maxListingNodes: 20_000,
};

/** Fixed anonymous headers; the listing fetch never carries a credential. */
export const SKILLS_HUB_LISTING_ACCEPT = 'text/html';
export const SKILLS_HUB_JSON_ACCEPT = 'application/json';
export const SKILLS_HUB_USER_AGENT = 'knowledge-skill-source';

/** A parsed listing locator: the slug and the listing URL as typed (canonical for a slug-only input). */
export interface ParsedSkillsHubLocator {
  slug: string;
  listingUrl: string;
}

/** What the public listing page declares about one skill. */
export interface SkillsHubListing {
  /** Canonical GitHub source link found on the listing (repo / tree / blob URL), or null. */
  sourceUrl: string | null;
  /** Skill name the listing advertises (title / name field), or null. */
  skillName: string | null;
  /** Advertised registry version shown by the listing — display only, never a revision. */
  advertisedVersion: string | null;
  /** Companion file paths the listing declares for this skill (may be empty). */
  companionPaths: string[];
  /**
   * Standalone SKILL.md bytes embedded in the listing page, or null. The live
   * skills-hub listing renders the body only and never embeds the raw file, so
   * this stays null there; `resolveSkillsHubSkill` fetches the listing's
   * same-host SKILL.md permalink instead (never this pure parser).
   */
  standaloneSkillMd: Uint8Array | null;
}

/** One listing resolved to a complete skill package fetched from GitHub at one pinned commit. */
export interface ResolvedSkillsHubSkill {
  status: 'resolved';
  slug: string;
  listingUrl: string;
  /** Registry version the listing advertised — kept apart from the actual pin below. */
  advertisedVersion: string | null;
  repository: { owner: string; repo: string };
  requestedRef: string | null;
  ref: string;
  /** Actual immutable commit resolved by the GitHub adapter — never the advertised registry version. */
  sha: string;
  /** Matched package root inside the repository. */
  path: string;
  /** SKILL.md declared name. */
  name: string;
  entries: SkillTreeEntry[];
  manifest: SkillTreeManifest;
  digest: string;
  skill: ParsedSkillManifest;
  provenance: SkillProvenance;
}

/** A listing whose advertised name matches more than one skill folder: the caller chooses. */
export interface SkillsHubChoices {
  status: 'choices';
  slug: string;
  listingUrl: string;
  advertisedVersion: string | null;
  repository: { owner: string; repo: string };
  requestedRef: string | null;
  ref: string;
  sha: string;
  skillName: string | null;
  /** Companion paths the listing's rendered body declares, preserved for the chosen fetch. */
  companionPaths: string[];
  /** Matching candidates sorted by path. */
  candidates: GitHubSkillCandidate[];
}

/** An explicit single-file preview: one SKILL.md, companions unresolved. */
export interface SkillsHubStandalonePreview {
  status: 'standalone-preview';
  slug: string;
  listingUrl: string;
  advertisedVersion: string | null;
  skill: ParsedSkillManifest;
  /** Exact SKILL.md bytes as served by the listing's same-host file permalink. */
  bytes: Uint8Array;
  /** Always includes 'completeness-warning': a single file, companions unresolved. */
  warnings: ['completeness-warning'];
}

/** What a listing resolves to. */
export type SkillsHubResolveValue = ResolvedSkillsHubSkill | SkillsHubChoices | SkillsHubStandalonePreview;

/** Per-call seams for a listing resolve: the GitHub context plus listing caps. */
export type SkillsHubResolveContext = GitHubSkillContext & { listingLimits?: Partial<SkillsHubListingLimits> };

/** One resolve's clock and remaining whole-call budget, shared by every request it sends. */
interface ResolveBudget {
  now: () => number;
  remainingMs: (at?: number) => number;
}

function createResolveBudget(context?: SkillsHubResolveContext): ResolveBudget {
  const now = context?.now ?? Date.now;
  const deadline = now() + (context?.limits?.totalDeadlineMs ?? GITHUB_SKILL_LIMITS.totalDeadlineMs);
  return { now, remainingMs: (at = now()) => deadline - at };
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const RAW_LISTING_PATH_PATTERN = /^\/skills\/([a-z0-9][a-z0-9-]{0,99})\/?$/;

/** A package-relative companion path: one of the Agent Skills companion directories and a file path. */
const COMPANION_PATH_PATTERN = /^(?:scripts|references|assets|templates|agents)\/[^/\\]+(?:\/[^/\\]+)*$/;

/** Interpreter/runner commands whose literal script arguments are declared companions. */
const COMMAND_INTERPRETER_PATTERN =
  /^(?:python(?:\d+(?:\.\d+)?)?|node|npm|bun|deno|bash|sh|zsh|ruby|perl|php|pwsh|powershell|uv|poetry|pipenv|go|cargo|make|chmod)$/i;

/** Script-like executable extensions that mark a direct invocation (with arguments). */
const EXECUTABLE_SCRIPT_PATTERN = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd)$/i;

/** Command flags whose following operand is generated output, not a required companion input. */
const OUTPUT_ARGUMENT_FLAGS: ReadonlySet<string> = new Set([
  '--output',
  '-o',
  '--out',
  '--out-dir',
  '--out-file',
  '--output-dir',
  '--output-file',
  '--dest',
  '--destination',
]);

/** Command flags whose literal operand is a declared input dependency. */
const INPUT_ARGUMENT_FLAGS: ReadonlySet<string> = new Set([
  '--input',
  '-i',
  '--in',
  '--input-file',
  '--source',
  '--source-file',
  '--config',
]);

/** Leading scheme anchor required for a parsed Skills Hub listing URL. */
const HTTPS_PREFIX_PATTERN = /^https:\/\//i;

function failure(code: SkillPackageErrorCode, reason: string): GitHubSkillFailure {
  return { ok: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** C0, DEL and C1 controls — never legal in a locator. */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Whether any character is HTML/Unicode whitespace (`\s`), never legal in a version segment. */
function hasWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (/\s/.test(value[index] as string)) return true;
  }
  return false;
}

/**
 * Whether every UTF-16 code unit is part of a valid pair. A lone high or low
 * surrogate cannot be percent-encoded (`encodeURIComponent` throws URIError)
 * and survives JSON.parse from a `\"\\ud800\"` string, so a malformed value is
 * refused before any URL is built.
 */
function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a registry version can be one URL path segment of the standalone
 * SKILL.md permalink: non-empty, well-formed Unicode, no whitespace or control
 * character, no `/` or `\`, and never `.` or `..`.
 */
function isValidVersionSegment(value: string): boolean {
  if (value.length === 0 || value === '.' || value === '..') return false;
  if (!isWellFormedUnicode(value) || hasControlChar(value) || hasWhitespace(value)) return false;
  return !value.includes('/') && !value.includes('\\');
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeTextLenient(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A redirect body is deliberately unread; a failed cancel leaves nothing to clean up.
  }
}

function isApprovedHost(hostname: string): boolean {
  for (const host of SKILLS_HUB_HOSTS) {
    if (hostname === host) return true;
  }
  return false;
}

/**
 * The raw authority text of a URL (`host[:port]` with any userinfo), before
 * URL normalization hides an explicit default port such as `:443`, starting
 * after the anchored scheme at `schemeEnd`.
 */
function rawAuthority(urlText: string, schemeEnd: number): string {
  const rest = urlText.slice(schemeEnd + 3);
  let end = rest.length;
  for (const delimiter of ['/', '?', '#']) {
    const found = rest.indexOf(delimiter);
    if (found !== -1 && found < end) end = found;
  }
  return rest.slice(0, end);
}

/**
 * The raw path text of an http(s) URL (between the authority and the first
 * `?`/`#`), unmatched by URL normalization — so `/skills/../x`, `%2f` and
 * backslashes are refused before the parser resolves them away. The authority
 * scan ends at the first `/`, `?` or `#`: a `?next=/skills/x` or `#foo/skills/x`
 * is query/fragment text, not a path, and yields `''`.
 */
function rawPath(urlText: string, schemeEnd: number): string {
  const rest = urlText.slice(schemeEnd + 3);
  let authorityEnd = rest.length;
  for (const delimiter of ['/', '?', '#']) {
    const found = rest.indexOf(delimiter);
    if (found !== -1 && found < authorityEnd) authorityEnd = found;
  }
  const afterAuthority = rest.slice(authorityEnd);
  if (!afterAuthority.startsWith('/')) return '';
  let end = afterAuthority.length;
  for (const delimiter of ['?', '#']) {
    const found = afterAuthority.indexOf(delimiter);
    if (found !== -1 && found < end) end = found;
  }
  return afterAuthority.slice(0, end);
}

// ---------------------------------------------------------------------------
// Locator parsing (pure)
// ---------------------------------------------------------------------------

function parseListingUrl(value: unknown): GitHubSkillSourceResult<ParsedSkillsHubLocator> {
  if (typeof value !== 'string' || value.length === 0) return failure('invalid-source', 'locator-invalid');
  if (hasControlChar(value)) return failure('invalid-source', 'locator-invalid');

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return failure('invalid-source', 'locator-invalid');
  }
  if (url.protocol !== 'https:') return failure('invalid-source', 'host-not-allowed');
  if (!isApprovedHost(url.hostname)) return failure('invalid-source', 'host-not-allowed');
  if (url.username !== '' || url.password !== '') return failure('invalid-source', 'locator-invalid');
  // Anchor the scheme at the start: `https:/host/…?site=https://…` must not
  // let a query's `://` stand in for the URL's own scheme delimiter.
  if (!HTTPS_PREFIX_PATTERN.test(value)) return failure('invalid-source', 'locator-invalid');
  const schemeEnd = value.indexOf('://');
  // The URL parser drops an explicit default port (`:443`), so inspect the raw authority too.
  const authority = rawAuthority(value, schemeEnd);
  if (url.port !== '' || authority.includes(':') || authority.includes('\\')) {
    return failure('invalid-source', 'locator-invalid');
  }

  // The raw path must be exactly `/skills/<slug>` with an optional trailing
  // slash: no `..`, percent-encoding, backslash or extra segment may reach the
  // normalized URL, and the raw path must agree with the parsed pathname.
  const raw = rawPath(value, schemeEnd);
  if (raw.includes('\\')) return failure('invalid-source', 'locator-invalid');
  if (url.pathname !== raw) return failure('invalid-source', 'locator-invalid');
  const matched = RAW_LISTING_PATH_PATTERN.exec(raw);
  if (matched === null) return failure('invalid-source', 'locator-invalid');
  const slug = matched[1] as string;

  const host = url.hostname === 'www.skills-hub.ai' ? 'www.skills-hub.ai' : 'skills-hub.ai';
  return { ok: true, value: { slug, listingUrl: `https://${host}/skills/${slug}` } };
}

/**
 * Parses a Skills Hub listing input into the slug and the listing URL: a
 * `https://skills-hub.ai/skills/<slug>` or `https://www.skills-hub.ai/skills/<slug>`
 * link (optional trailing slash, query and fragment ignored) and/or a bare
 * slug (canonical URL `https://skills-hub.ai/skills/<slug>`). Pure: no network.
 *
 * Refuses with `invalid-source`:
 * - `host-not-allowed` — any scheme but https, or any host but the two
 *   approved ones (`skills-hub.ai.evil.com`, `skills-hub.cc`, http, …);
 * - `locator-invalid` — credentials, any port (default included), a path
 *   other than `/skills/<slug>` (`..`, encoded slashes, extra segments,
 *   controls), a slug outside `^[a-z0-9][a-z0-9-]{0,99}$`, a command string,
 *   or no input at all;
 * - `input-conflict` — both inputs supplied and disagreeing on the slug.
 */
export function parseSkillsHubLocator(input: {
  listingUrl?: string;
  slug?: string;
}): GitHubSkillSourceResult<ParsedSkillsHubLocator> {
  if (typeof input !== 'object' || input === null) return failure('invalid-source', 'locator-invalid');
  const hasListingUrl = input.listingUrl !== undefined;
  const hasSlug = input.slug !== undefined;
  if (!hasListingUrl && !hasSlug) return failure('invalid-source', 'locator-invalid');

  let fromSlug: ParsedSkillsHubLocator | null = null;
  if (hasSlug) {
    if (typeof input.slug !== 'string' || !SKILLS_HUB_SLUG_PATTERN.test(input.slug)) {
      return failure('invalid-source', 'locator-invalid');
    }
    fromSlug = { slug: input.slug, listingUrl: `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${input.slug}` };
  }
  if (!hasListingUrl) {
    if (fromSlug === null) return failure('invalid-source', 'locator-invalid');
    return { ok: true, value: fromSlug };
  }
  const fromUrl = parseListingUrl(input.listingUrl);
  if (!fromUrl.ok) return fromUrl;
  if (fromSlug !== null && fromSlug.slug !== fromUrl.value.slug) {
    return failure('invalid-source', 'input-conflict');
  }
  return { ok: true, value: fromUrl.value };
}

// ---------------------------------------------------------------------------
// Bounded listing fetch: one wrapper for every skills-hub.ai request
// ---------------------------------------------------------------------------

interface ListingRequestOptions {
  /** Reason a 404 answers with (`listing-not-found` for the listing, `missing-source` for the SKILL.md permalink). */
  notFound: string;
  /** Fixed anonymous `accept` header for this request. */
  accept: string;
}

interface SkillsHubClient {
  getText(url: string, options: ListingRequestOptions): Promise<GitHubSkillSourceResult<string>>;
}

/**
 * Whether a 403/429 response is a rate-limit refusal: `429` always is, `403`
 * is when `x-ratelimit-remaining: 0` or the body names a rate limit.
 */
function isRateLimited(response: Response, bodyText: string): boolean {
  if (response.headers.get('x-ratelimit-remaining') === '0') return true;
  return /rate[\s-]?limit/i.test(bodyText);
}

/**
 * Resolves a redirect `Location` against the current URL and accepts it only
 * when it stays on an approved skills-hub host over https with no credentials
 * and no port. Anything else (another scheme, host, port or userinfo) returns
 * null and the caller refuses the hop without fetching it.
 */
function resolveListingRedirect(currentUrl: string, location: string): string | null {
  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    return null;
  }
  if (next.protocol !== 'https:') return null;
  if (!isApprovedHost(next.hostname)) return null;
  if (next.username !== '' || next.password !== '') return null;
  if (next.port !== '') return null;
  next.hash = '';
  return next.href;
}

/**
 * Builds the single HTTP wrapper for one listing resolve. Every request is a
 * GET with the fixed anonymous headers (no credential header at all) and
 * `redirect: 'manual'`; at most `listingRedirects` hops are followed by hand
 * and only to the approved hosts (any other host, scheme, port or userinfo —
 * or a redirect without `Location` — is `invalid-source` `unsafe-redirect`
 * and the target is never requested; an extra hop is `too-many-redirects`).
 * Each hop has its own AbortController linked to the caller's signal and a
 * timer of `min(listingTimeoutMs, remainingMs())`, where `remainingMs` is the
 * resolver's single whole-call budget shared with the GitHub calls — zero
 * remaining is `limit-exceeded` `timeout` before any request; the body
 * is read only through `readCapped(response, listingBytes)` (a partial body is
 * `limit-exceeded` `response-too-large`, never parsed). Status mapping: 404 →
 * the caller's not-found reason; 403/429 rate limit → `limit-exceeded`
 * `rate-limited`, other 4xx → `source-refused-<status>`, 5xx / network /
 * caller abort → `source-unavailable`, our own timeout → `limit-exceeded`
 * `timeout`, a non-UTF-8 200 body → `source-malformed`.
 */
function createSkillsHubClient(
  context: SkillsHubResolveContext | undefined,
  limits: SkillsHubListingLimits,
  remainingMs: () => number,
): SkillsHubClient {
  const fetchImpl: GitHubFetch = context?.fetchImpl ?? safeFetch;
  const externalSignal = context?.signal;

  async function send(url: string, options: ListingRequestOptions): Promise<GitHubSkillSourceResult<string>> {
    let currentUrl = url;
    for (let hop = 0; hop <= limits.listingRedirects; hop += 1) {
      const remaining = remainingMs();
      if (remaining <= 0) return failure('limit-exceeded', 'timeout');
      if (externalSignal?.aborted === true) return failure('invalid-source', 'source-unavailable');

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(currentUrl);
      } catch {
        return failure('invalid-source', 'host-not-allowed');
      }
      if (parsedUrl.protocol !== 'https:' || !isApprovedHost(parsedUrl.hostname)) {
        return failure('invalid-source', 'host-not-allowed');
      }

      const controller = new AbortController();
      let timedOut = false;
      const timeoutMs = Math.max(1, Math.min(limits.listingTimeoutMs, remaining));
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onExternalAbort = (): void => controller.abort();
      if (externalSignal !== undefined) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        let response: Response;
        try {
          response = await fetchImpl(currentUrl, {
            method: 'GET',
            headers: {
              accept: options.accept,
              'user-agent': SKILLS_HUB_USER_AGENT,
            },
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch {
          if (timedOut) return failure('limit-exceeded', 'timeout');
          return failure('invalid-source', 'source-unavailable');
        }

        if (REDIRECT_STATUSES.has(response.status)) {
          await cancelBody(response);
          const location = response.headers.get('location');
          if (location === null) return failure('invalid-source', 'unsafe-redirect');
          const next = resolveListingRedirect(currentUrl, location);
          if (next === null) return failure('invalid-source', 'unsafe-redirect');
          if (hop === limits.listingRedirects) return failure('invalid-source', 'too-many-redirects');
          currentUrl = next;
          continue;
        }

        let read: { bytes: Uint8Array; whole: boolean };
        try {
          read = await readCapped(response, limits.listingBytes);
        } catch {
          if (timedOut) return failure('limit-exceeded', 'timeout');
          return failure('invalid-source', 'source-unavailable');
        }
        if (!read.whole) return failure('limit-exceeded', 'response-too-large');

        if (response.status === 200) {
          const text = decodeUtf8Strict(read.bytes);
          if (text === null) return failure('invalid-source', 'source-malformed');
          return { ok: true, value: text };
        }

        const status = response.status;
        const message = decodeTextLenient(read.bytes);
        if (status === 404) return failure('invalid-source', options.notFound);
        if (status === 403 || status === 429) {
          if (status === 429 || isRateLimited(response, message)) {
            return failure('limit-exceeded', 'rate-limited');
          }
          return failure('invalid-source', `source-refused-${status}`);
        }
        if (status >= 500) return failure('invalid-source', 'source-unavailable');
        return failure('invalid-source', `source-refused-${status}`);
      } finally {
        clearTimeout(timer);
        if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
    return failure('invalid-source', 'too-many-redirects');
  }

  return { getText: send };
}

// ---------------------------------------------------------------------------
// Listing parse (pure)
// ---------------------------------------------------------------------------

interface SkillRecord {
  name: string | null;
  version: string | null;
}

/**
 * Reads the listing's own `SoftwareApplication` JSON-LD record — the record
 * whose `url` names this listing (the page also carries site-wide and
 * vendor-CLI records that share the type). Its `name` is the skill name and
 * `softwareVersion` the advertised registry version. Missing record → ok/null
 * (the caller reports a layout change); a record without either field keeps
 * that field null. Identical matching records are deduplicated, while two
 * matching records with different names or versions are a conflict
 * (`listing-layout-changed`), never a document-order pick. Scripts are parsed
 * as JSON, never evaluated, and jsdom runs nothing in the HTML it parses.
 */
function readSkillRecord(
  document: Document,
  locator: ParsedSkillsHubLocator,
): GitHubSkillSourceResult<SkillRecord | null> {
  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
  let found: SkillRecord | null = null;
  for (const script of scripts) {
    const raw = script.textContent ?? '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed) ? parsed : [parsed];
    for (const node of nodes) {
      if (!isRecord(node)) continue;
      if (node['@type'] !== 'SoftwareApplication') continue;
      const url = node.url;
      if (typeof url !== 'string') continue;
      const listed = parseListingUrl(url);
      if (!listed.ok) continue;
      if (listed.value.slug !== locator.slug) continue;
      let name: string | null = null;
      if (typeof node.name === 'string' && node.name.length > 0) name = node.name;
      let version: string | null = null;
      if (typeof node.softwareVersion === 'string') version = node.softwareVersion;
      const record: SkillRecord = { name, version };
      if (found === null) {
        found = record;
      } else if (found.name !== record.name || found.version !== record.version) {
        return failure('invalid-source', 'listing-layout-changed');
      }
    }
  }
  return { ok: true, value: found };
}

/**
 * Reads the listing's "Source repository" block (`div.sp-repo`) inside the
 * listing details (`section.sp-details`). Absent block → no source (ok, null);
 * a block outside the details section is not a source link. Every `.sp-repo`
 * block and every anchor inside the details section is inspected: identical
 * resolved URLs are deduplicated, any anchor whose resolved URL is not
 * `github.com` (any other host, a non-http scheme, credentials or a port) is
 * `invalid-source` `source-unsupported`, and a block without an anchor or
 * more than one distinct source URL is `invalid-source` `listing-layout-changed`
 * — never a silent document-order pick. A bare repository URL, a
 * `/tree/<ref>/<path>` link and a `/blob/<ref>/…/SKILL.md` link are all kept as
 * given for the GitHub adapter.
 */
function readSourceUrl(document: Document, listingUrl: string): GitHubSkillSourceResult<string | null> {
  const blocks: Element[] = [];
  for (const details of Array.from(document.querySelectorAll('.sp-details'))) {
    for (const block of Array.from(details.querySelectorAll('.sp-repo'))) blocks.push(block);
  }
  if (blocks.length === 0) return { ok: true, value: null };
  const sources = new Set<string>();
  for (const block of blocks) {
    const anchors = Array.from(block.querySelectorAll('a[href]'));
    if (anchors.length === 0) return failure('invalid-source', 'listing-layout-changed');
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') ?? '';
      let url: URL;
      try {
        url = new URL(href, listingUrl);
      } catch {
        return failure('invalid-source', 'source-unsupported');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return failure('invalid-source', 'source-unsupported');
      }
      if (url.hostname !== 'github.com') {
        return failure('invalid-source', 'source-unsupported');
      }
      if (url.username !== '' || url.password !== '' || url.port !== '') {
        return failure('invalid-source', 'source-unsupported');
      }
      sources.add(url.href);
    }
  }
  if (sources.size > 1) return failure('invalid-source', 'listing-layout-changed');
  return { ok: true, value: Array.from(sources)[0] ?? null };
}

/**
 * Normalizes one companion candidate to the package-relative path it names:
 * trimmed, within `SKILL_TREE_MAX_PATH_LENGTH`, no traversal escape, no
 * leading `/`, no control character, matching `COMPANION_PATH_PATTERN`. Link
 * destinations are stripped of a `?query`/`#fragment`, percent-decoded once
 * per URL segment, and dot segments resolved within the package root (an
 * escape above the root is refused); code spans stay literal; run-command
 * arguments may carry a leading `./`. Ordinary names with consecutive dots
 * inside a segment are preserved. Returns null when the candidate names no
 * companion.
 */
function normalizeCompanionPath(
  candidate: string,
  mode: 'literal' | 'link' | 'commandArg',
): string | null {
  let text = candidate.trim();
  if (text.length === 0) return null;
  if (mode === 'link') {
    const cut = [text.indexOf('?'), text.indexOf('#')].filter((index) => index !== -1);
    if (cut.length > 0) text = text.slice(0, Math.min(...cut)).trim();
    if (text.length === 0) return null;
  }
  if (mode === 'link' || mode === 'commandArg') {
    const resolved: string[] = [];
    for (const rawSegment of text.split('/')) {
      let value = rawSegment;
      if (mode === 'link') {
        try {
          value = decodeURIComponent(rawSegment);
        } catch {
          return null;
        }
        if (value.includes('/')) return null;
      }
      if (value.length === 0 || value.includes('\\') || hasControlChar(value)) return null;
      if (value === '.') continue;
      if (value === '..') {
        if (resolved.length === 0) return null;
        resolved.pop();
        continue;
      }
      resolved.push(value);
    }
    text = resolved.join('/');
  }
  if (text.length === 0 || text.length > SKILL_TREE_MAX_PATH_LENGTH) return null;
  if (text.startsWith('./') || text.startsWith('/')) return null;
  if (hasControlChar(text)) return null;
  const segments = text.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return null;
  if (!COMPANION_PATH_PATTERN.test(text)) return null;
  return text;
}

function addCompanionPath(
  paths: Set<string>,
  candidate: string,
  mode: 'literal' | 'link' | 'commandArg' = 'literal',
): boolean {
  const path = normalizeCompanionPath(candidate, mode);
  if (path === null) return false;
  paths.add(path);
  return true;
}

/**
 * Split literal command words without invoking a shell. Unquoted redirects
 * separate adjacent words just like whitespace. Represent them as input and
 * output flags so all operands go through the same classification below.
 */
function splitCommandWords(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  function flush(): void {
    if (started) words.push(word);
    word = '';
    started = false;
  }
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charAt(index);
    if (ch === '\\' && quote !== "'" && index + 1 < text.length) {
      word += text.charAt(++index);
      started = true;
    } else if (quote !== '') {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      flush();
    } else if (ch === '<' || ch === '>' || (ch === '&' && text.charAt(index + 1) === '>')) {
      // A standalone descriptor (2>) or ampersand (&>) belongs to the redirect.
      if (/^\d+$/.test(word)) started = false;
      flush();
      if (ch === '&') index += 1;
      if (ch !== '<' && text.charAt(index + 1) === '>') index += 1;
      words.push(ch === '<' ? '--input' : '--output');
    } else {
      word += ch;
      started = true;
    }
  }
  flush();
  return words;
}

/** Interpreter and direct invocations share the same positional, flag and redirect rules. */
function addCommandArgumentCompanions(paths: Set<string>, words: string[], start: number): void {
  for (let index = start; index < words.length; index += 1) {
    const word = words[index] as string;
    if (!word.startsWith('-')) {
      addCompanionPath(paths, word, 'commandArg');
      continue;
    }
    const equals = word.indexOf('=');
    if (equals === -1) {
      if (OUTPUT_ARGUMENT_FLAGS.has(word)) index += 1;
    } else if (INPUT_ARGUMENT_FLAGS.has(word.slice(0, equals))) {
      addCompanionPath(paths, word.slice(equals + 1), 'commandArg');
    }
  }
}

/**
 * Recognize package scripts before installed runners. Other local paths can
 * be spaced document names (for example "references/python guide.md"), so
 * only apply the runner basename rule outside the package.
 */
function addCommandCompanionPaths(paths: Set<string>, text: string): boolean {
  const words = splitCommandWords(text);
  const index = words.findIndex((word) => word !== '$' && word !== '%' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  if (index === -1) return false;
  const command = words[index] as string;
  const local = normalizeCompanionPath(command, 'commandArg');
  if (local !== null) {
    if (!local.startsWith('scripts/') && !EXECUTABLE_SCRIPT_PATTERN.test(local)) return false;
    paths.add(local);
  } else if (!COMMAND_INTERPRETER_PATTERN.test(command.slice(command.lastIndexOf('/') + 1))) {
    return false;
  }
  addCommandArgumentCompanions(paths, words, index + 1);
  return true;
}

function addCodeSpanCompanionPaths(paths: Set<string>, text: string, depth = 0): void {
  if (addCommandCompanionPaths(paths, text)) return;
  if (addCompanionPath(paths, text, 'literal')) return;
  if (addCompanionPath(paths, text, 'commandArg')) return;
  // A longer Markdown code delimiter can preserve an inner pair of ticks.
  if (depth < 2 && text.startsWith('`') && text.endsWith('`')) {
    for (const token of marked.Lexer.lexInline(text)) {
      if (token.type === 'codespan') addCodeSpanCompanionPaths(paths, token.text, depth + 1);
    }
  }
}

/**
 * The companion file paths the listing declares: package-relative companion
 * paths named by rendered `<code>` spans (inline commands only; code inside
 * `<pre>` is a literal example), link destinations normalized against the
 * package root, and local `img[src]` destinations — including images nested in
 * external links. External link destinations are ignored and link labels —
 * including nested code labels — never become local requirements. Sorted,
 * deduplicated, bounded by path length (`SKILL_TREE_MAX_PATH_LENGTH`). The live
 * listing has no file tree, so this — the published SKILL.md text — is the only
 * place it declares companions.
 */
function readCompanionPaths(instructions: Element): string[] {
  const paths = new Set<string>();
  for (const code of Array.from(instructions.querySelectorAll('code'))) {
    if (code.closest('pre') !== null) continue;
    const anchor = code.closest('a');
    const href = anchor === null ? null : (anchor.getAttribute('href') ?? '').trim();
    if (href !== null && href.length > 0) continue;
    addCodeSpanCompanionPaths(paths, code.textContent ?? '');
  }
  for (const anchor of Array.from(instructions.querySelectorAll('a'))) {
    const href = (anchor.getAttribute('href') ?? '').trim();
    if (href.length > 0) {
      addCompanionPath(paths, href, 'link');
    } else {
      addCodeSpanCompanionPaths(paths, anchor.textContent ?? '');
    }
  }
  for (const image of Array.from(instructions.querySelectorAll('img[src]'))) {
    addCompanionPath(paths, image.getAttribute('src') ?? '', 'link');
  }
  return Array.from(paths).sort(compareUtf8);
}

/**
 * Render Markdown to inert markup so reference links, embedded HTML, inline
 * commands and fenced examples use exactly the listing's extraction rules.
 * Refuse a failed or excessive parse instead of assuming there are no files.
 */
function readManifestCompanionPaths(body: string): GitHubSkillSourceResult<string[]> {
  try {
    const html = marked.parse(body, { async: false });
    const page = boundedDocument(html, SKILLS_HUB_LISTING_LIMITS.maxListingNodes);
    if (!page.ok) return page;
    return { ok: true, value: readCompanionPaths(page.value.body) };
  } catch {
    return failure('invalid-source', 'source-malformed');
  }
}

/**
 * Whether the listing offers its standalone SKILL.md: the "Download SKILL.md"
 * control inside the install card's `ul.sp-install-more` list. On the live
 * site that control calls the same-host file permalink the resolver fetches;
 * the control is present on repository-backed listings too, so it only decides
 * the standalone branch when the listing carries no source link.
 */
function listingOffersStandalone(document: Document): boolean {
  const more = document.querySelector('.sp-install-more');
  if (more === null) return false;
  const controls = Array.from(more.querySelectorAll('button, a'));
  for (const control of controls) {
    if ((control.textContent ?? '').trim() === 'Download SKILL.md') return true;
  }
  return false;
}

/**
 * Run the same HTML tree builder as JSDOM with scripting disabled. Charge
 * actual allocations, including implicit elements and template contents,
 * before constructing the heavier DOM. Moving an existing node is free.
 * parse5 merges adjacent text internally, so charge only a new child.
 */
export function exceedsListingNodeLimit(html: string, maxNodes: number): boolean {
  let count = 0;
  const limit = new Error('too-many-nodes');
  function charge(): void {
    count += 1;
    if (count > maxNodes) throw limit;
  }

  const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    createElement(...args) {
      charge();
      return defaultTreeAdapter.createElement(...args);
    },
    createCommentNode(data) {
      charge();
      return defaultTreeAdapter.createCommentNode(data);
    },
    setDocumentType(...args) {
      charge();
      defaultTreeAdapter.setDocumentType(...args);
    },
    insertText(parent, text) {
      const before = parent.childNodes.length;
      defaultTreeAdapter.insertText(parent, text);
      if (parent.childNodes.length > before) charge();
    },
    insertTextBefore(parent, text, reference) {
      const before = parent.childNodes.length;
      defaultTreeAdapter.insertTextBefore(parent, text, reference);
      if (parent.childNodes.length > before) charge();
    },
  };
  try {
    parse(html, { treeAdapter, scriptingEnabled: false });
    return false;
  } catch (error) {
    if (error === limit) return true;
    throw error;
  }
}

/**
 * Counts every node in a parsed document (element, text, comment, doctype,
 * processing instruction — the Document wrapper excluded) with an iterative
 * stack walk: no array of every element is allocated and deep nesting cannot
 * overflow the call stack. Stops as soon as the count passes `maxNodes`.
 */
function listingDomExceedsNodeLimit(document: Document, maxNodes: number): boolean {
  let nodes = 0;
  const stack: Node[] = [];
  for (let index = document.childNodes.length - 1; index >= 0; index -= 1) {
    const child = document.childNodes[index];
    if (child !== undefined) stack.push(child);
  }
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    nodes += 1;
    if (nodes > maxNodes) return true;
    const children = node.childNodes;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push(child);
    }
    // A template element's children live in its content fragment, outside
    // childNodes; the pre-parse pass counts them, so the exact walk does too.
    if (node.nodeName === 'TEMPLATE') {
      const content = (node as HTMLTemplateElement).content;
      for (let index = content.childNodes.length - 1; index >= 0; index -= 1) {
        const child = content.childNodes[index];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return false;
}

/** Parse untrusted markup with resource loading and script execution disabled. */
function boundedDocument(html: string, maxNodes: number, url?: string): GitHubSkillSourceResult<Document> {
  try {
    if (exceedsListingNodeLimit(html, maxNodes)) return failure('limit-exceeded', 'too-many-nodes');
    const { document } = new JSDOM(html, { url }).window;
    if (listingDomExceedsNodeLimit(document, maxNodes)) return failure('limit-exceeded', 'too-many-nodes');
    return { ok: true, value: document };
  } catch {
    return failure('invalid-source', 'source-malformed');
  }
}

/**
 * Parses one public skills-hub.ai listing page into what it declares. Pure:
 * no network. Reads only the documented markers of the live layout — the
 * listing's `SoftwareApplication` JSON-LD record (`name`, `softwareVersion`),
 * `section.sp-details .sp-repo` (the source repository link), `section.sp-reader
 * .instructions-body` (the rendered SKILL.md body, for declared companion
 * paths in `<code>` spans and links) and the `Download SKILL.md` control in
 * `ul.sp-install-more`.
 *
 * Refuses with `invalid-source`: `listing-layout-changed` when a required
 * marker is absent (the listing's JSON-LD record, the reader body, a
 * `.sp-repo` block without a link, or more than one distinct source link in
 * the details section — never a guess from the slug or document order);
 * `source-unsupported` for a source link outside `github.com`;
 * `source-malformed` for a registry `softwareVersion` that is not a valid
 * single URL path segment (including a lone surrogate); `missing-source` when
 * the page has no source repository and does not offer a standalone SKILL.md.
 * Advertised "verified"/"safe" badges and any trust verdict are ignored — not
 * parsed into the result, never a reason to skip validation. `limit-exceeded`
 * `response-too-large` over `listingBytes`, and `too-many-nodes` when a
 * bounded pre-parse pass crosses `maxListingNodes` (element, text, comment
 * and doctype nodes all count) before jsdom constructs the document.
 */
export function parseSkillsHubListing(
  input: { html: string; listingUrl: string },
  limits?: Partial<SkillsHubListingLimits>,
): GitHubSkillSourceResult<SkillsHubListing> {
  if (typeof input !== 'object' || input === null) return failure('invalid-source', 'source-malformed');
  const merged: SkillsHubListingLimits = { ...SKILLS_HUB_LISTING_LIMITS, ...limits };
  const locator = parseListingUrl(input.listingUrl);
  if (!locator.ok) return locator;
  if (typeof input.html !== 'string') return failure('invalid-source', 'source-malformed');
  if (Buffer.byteLength(input.html, 'utf8') > merged.listingBytes) {
    return failure('limit-exceeded', 'response-too-large');
  }
  const page = boundedDocument(input.html, merged.maxListingNodes, locator.value.listingUrl);
  if (!page.ok) return page;
  const document = page.value;

  const recordResult = readSkillRecord(document, locator.value);
  if (!recordResult.ok) return recordResult;
  const record = recordResult.value;
  if (record === null) return failure('invalid-source', 'listing-layout-changed');
  if (record.version !== null && !isValidVersionSegment(record.version)) {
    return failure('invalid-source', 'source-malformed');
  }
  const instructions = document.querySelector('.sp-reader .instructions-body');
  if (instructions === null) return failure('invalid-source', 'listing-layout-changed');

  const source = readSourceUrl(document, locator.value.listingUrl);
  if (!source.ok) return source;
  const sourceUrl = source.value;
  const companionPaths = readCompanionPaths(instructions);
  const offersStandalone = listingOffersStandalone(document);
  if (sourceUrl === null && !offersStandalone) return failure('invalid-source', 'missing-source');

  return {
    ok: true,
    value: {
      sourceUrl,
      skillName: record.name,
      advertisedVersion: record.version,
      companionPaths,
      standaloneSkillMd: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * The listing's same-host standalone SKILL.md permalink: the documented
 * `GET /api/v1/skills/{slug}/versions/{version}/files/{*}` endpoint the page's
 * "Download SKILL.md" control calls, answering `{ relativePath, content }`
 * with the exact SKILL.md bytes (frontmatter included). Built only from the
 * listing's own slug and advertised version; never a guessed repository.
 */
function standaloneSkillMdUrl(slug: string, version: string): string {
  return `${SKILLS_HUB_DEFAULT_ORIGIN}/api/v1/skills/${slug}/versions/${encodeURIComponent(version)}/files/SKILL.md`;
}

/**
 * Fetches the standalone SKILL.md bytes from the listing's same-host
 * permalink and decodes its `{ relativePath, content }` answer. A 404 is
 * `invalid-source` `missing-source` (a version with no file tree offers no
 * SKILL.md at all); a body that is not that JSON shape is `source-malformed`.
 */
async function fetchStandaloneSkillMd(
  client: SkillsHubClient,
  locator: ParsedSkillsHubLocator,
  advertisedVersion: string | null,
): Promise<GitHubSkillSourceResult<Uint8Array>> {
  if (advertisedVersion === null) return failure('invalid-source', 'missing-source');
  const url = standaloneSkillMdUrl(locator.slug, advertisedVersion);
  const response = await client.getText(url, { notFound: 'missing-source', accept: SKILLS_HUB_JSON_ACCEPT });
  if (!response.ok) return response;
  let payload: unknown;
  try {
    payload = JSON.parse(response.value);
  } catch {
    return failure('invalid-source', 'source-malformed');
  }
  if (!isRecord(payload)) return failure('invalid-source', 'source-malformed');
  if (payload.relativePath !== 'SKILL.md') return failure('invalid-source', 'source-malformed');
  const content = payload.content;
  if (typeof content !== 'string') return failure('invalid-source', 'source-malformed');
  return { ok: true, value: new TextEncoder().encode(content) };
}

/**
 * Builds the GitHub context for one adapter call from the resolve's single
 * deadline: the remaining whole-call budget becomes `limits.totalDeadlineMs`
 * (keeping any other caller limits) and the resolver's clock stays `now`.
 * Returns null when the budget is already spent, so the caller answers
 * `limit-exceeded` `timeout` without opening another request.
 */
function budgetedGitHubContext(
  context: SkillsHubResolveContext | undefined,
  budget: ResolveBudget,
): SkillsHubResolveContext | null {
  const remaining = budget.remainingMs();
  if (remaining <= 0) return null;
  const base: SkillsHubResolveContext = context ?? {};
  return {
    ...base,
    now: budget.now,
    limits: { ...context?.limits, totalDeadlineMs: remaining },
  };
}

/**
 * The listing/package agreement checks shared by the unique-match resolver
 * and a folder choice: the advertised name must equal the fetched SKILL.md
 * name (`skill-name-mismatch`), and every companion path the listing or the
 * fetched SKILL.md declares must exist in the fetched package manifest
 * (`missing-companions`).
 */
function validateFetchedPackage(
  pkg: FetchedGitHubSkill,
  expected: { skillName: string | null; companionPaths: readonly string[] },
): GitHubSkillFailure | null {
  if (expected.skillName !== null && pkg.skill.metadata.name !== expected.skillName) {
    return failure('invalid-source', 'skill-name-mismatch');
  }
  const declared = readManifestCompanionPaths(pkg.skill.body);
  if (!declared.ok) return declared;
  const present = new Set(pkg.manifest.files.map((file) => file.path));
  for (const path of [...expected.companionPaths, ...declared.value]) {
    if (!present.has(path)) return failure('invalid-source', 'missing-companions');
  }
  return null;
}

/**
 * Completes a `status: 'choices'` answer by fetching the selected candidate
 * path through `fetchGitHubSkill` at the pinned `sha` (no branch, tag or
 * discovery request is sent again) and applying the same listing agreement
 * checks as the unique-match path: advertised name (`skill-name-mismatch`) and
 * the listing's preserved companion paths plus the fetched SKILL.md's own
 * declared companions (`missing-companions`). `path` must be one of
 * `choice.candidates[].path`, else `invalid-source` `skill-not-found`.
 */
export async function resolveSkillsHubChoice(
  choice: SkillsHubChoices,
  path: string,
  context?: SkillsHubResolveContext,
): Promise<GitHubSkillSourceResult<ResolvedSkillsHubSkill>> {
  if (!choice.candidates.some((candidate) => candidate.path === path)) {
    return failure('invalid-source', 'skill-not-found');
  }
  return fetchPinnedSkill(choice, path, context, createResolveBudget(context));
}

type PinnedListing = Omit<SkillsHubChoices, 'status' | 'candidates'>;

/** Automatic matches and explicit folder choices share one pinned fetch and final deadline check. */
async function fetchPinnedSkill(
  choice: PinnedListing,
  path: string,
  context: SkillsHubResolveContext | undefined,
  budget: ResolveBudget,
): Promise<GitHubSkillSourceResult<ResolvedSkillsHubSkill>> {
  const fetchContext = budgetedGitHubContext(context, budget);
  if (fetchContext === null) return failure('limit-exceeded', 'timeout');
  const fetched = await fetchGitHubSkill(
    {
      repository: `${choice.repository.owner}/${choice.repository.repo}`,
      sha: choice.sha,
      path,
    },
    fetchContext,
  );
  if (!fetched.ok) return fetched;
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
  const pkg = fetched.value;
  const mismatch = validateFetchedPackage(pkg, choice);
  const nowMs = budget.now();
  if (budget.remainingMs(nowMs) <= 0) return failure('limit-exceeded', 'timeout');
  if (mismatch !== null) return mismatch;
  return {
    ok: true,
    value: {
      status: 'resolved',
      slug: choice.slug,
      listingUrl: choice.listingUrl,
      advertisedVersion: choice.advertisedVersion,
      repository: pkg.repository,
      requestedRef: choice.requestedRef,
      ref: choice.ref,
      sha: choice.sha,
      path: pkg.path,
      name: pkg.skill.metadata.name,
      entries: pkg.entries,
      manifest: pkg.manifest,
      digest: pkg.digest,
      skill: pkg.skill,
      provenance: {
        source: 'skills-hub',
        locator: choice.listingUrl,
        revision: choice.sha,
        root: pkg.path,
        fetchedAt: new Date(nowMs).toISOString(),
      },
    },
  };
}

/**
 * Resolves a listing that carries a GitHub source link: the source URL goes
 * through `parseSkillGitHubLocator`, discovery pins the ref to one commit,
 * the folder is matched (the source's own path when it carried one, else the
 * candidate whose SKILL.md `name` equals the advertised `skillName ?? slug`
 * exactly — several matches are `status: 'choices'` with no package fetch,
 * none is `invalid-source` `skill-not-found`), and the selected folder is
 * fetched from that same commit with `fetchGitHubSkill`. The parsed package
 * must then agree with the listing: when the listing advertises a name, a
 * fetched SKILL.md whose `name` differs is `invalid-source`
 * `skill-name-mismatch` (a stale link never silently selects another package),
 * and every companion path the listing's rendered body or the fetched
 * SKILL.md declares must exist in the fetched tree, else `invalid-source`
 * `missing-companions`. Each adapter call is handed only the resolve's
 * remaining whole-call budget. `advertisedVersion` stays display-only;
 * `provenance.revision` is the commit SHA.
 */
async function resolveFromGitHub(
  locator: ParsedSkillsHubLocator,
  listing: SkillsHubListing,
  sourceUrl: string,
  context: SkillsHubResolveContext | undefined,
  budget: ResolveBudget,
): Promise<GitHubSkillSourceResult<SkillsHubResolveValue>> {
  const sourceLocator = parseSkillGitHubLocator({ repository: sourceUrl });
  if (!sourceLocator.ok) return sourceLocator;

  const discoveryContext = budgetedGitHubContext(context, budget);
  if (discoveryContext === null) return failure('limit-exceeded', 'timeout');
  // The source URL itself is handed to discovery: for a /tree/ or /blob/ link
  // the GitHub adapter resolves the ref/path split by probing, while an
  // explicit (ref, path) pair derived from a provisional split would pin the
  // wrong ref when the ref contains a slash.
  const discovery = await discoverGitHubSkill({ repository: sourceUrl }, discoveryContext);
  if (!discovery.ok) return discovery;
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
  const found = discovery.value;

  const pinned: PinnedListing = {
    ...locator,
    advertisedVersion: listing.advertisedVersion,
    repository: found.repository,
    requestedRef: found.requestedRef,
    ref: found.ref,
    sha: found.sha,
    skillName: listing.skillName,
    companionPaths: listing.companionPaths,
  };
  let matches = found.candidates;
  if (sourceLocator.value.path === null) {
    const wanted = listing.skillName ?? locator.slug;
    matches = matches.filter((candidate) => candidate.name === wanted);
  }
  if (matches.length === 0) return failure('invalid-source', 'skill-not-found');
  if (matches.length > 1) {
    if (sourceLocator.value.path !== null) return failure('invalid-source', 'skill-not-found');
    matches.sort((a, b) => compareUtf8(a.path, b.path));
    return { ok: true, value: { status: 'choices', ...pinned, candidates: matches } };
  }
  return fetchPinnedSkill(pinned, matches[0].path, context, budget);
}

/**
 * Resolves a skills-hub.ai listing (link or slug) to a complete skill package.
 *
 * 1. Parse the locator, fetch the public listing through the bounded wrapper
 *    and parse it (`parseSkillsHubListing`). One expiry is taken at entry:
 *    every listing hop, discovery and fetch is charged against the same
 *    whole-call deadline (`limits.totalDeadlineMs`, default 60 s), never a
 *    fresh one per call.
 * 2. With a source repository: discover and fetch through the GitHub adapter,
 *    pinned to the commit discovery resolved — the fetched package must match
 *    the listing's advertised name (`skill-name-mismatch`) and carry every
 *    companion file the listing's body or its SKILL.md declares
 *    (`missing-companions`), else the resolve is refused — `status: 'resolved'`,
 *    or `status: 'choices'` when the advertised name matches several folders
 *    (no package fetch; the choice preserves the listing's companion paths and
 *    `resolveSkillsHubChoice` performs the pinned fetch with the same checks).
 * 3. Without a source repository: a listing declaring companion files the
 *    single file cannot supply is `invalid-source` `missing-companions` (the
 *    API layer turns that into "upload manually"); otherwise the standalone
 *    SKILL.md (in-page bytes when a listing embeds them, else the same-host
 *    file permalink the listing's Download control calls) is parsed with
 *    `parseSkillManifest` (failure returned unchanged), refused as
 *    `skill-name-mismatch` when the listing advertises a different name and as
 *    `missing-companions` when its own instructions name companion files, and
 *    returned as `status: 'standalone-preview'` with
 *    `warnings: ['completeness-warning']` and the exact bytes — an explicit
 *    preview, never an installable package: no GitHub fetch, no tree digest,
 *    no staging.
 * 4. No source repository and no standalone SKILL.md is `missing-source`
 *    (already refused by the parse); listing unavailable, unsafe redirect and
 *    unsupported hosts surface as the wrapper's failures. The vendor CLI is
 *    never invoked and its trust verdict is never read.
 */
export async function resolveSkillsHubSkill(
  input: { listingUrl?: string; slug?: string },
  context?: SkillsHubResolveContext,
): Promise<GitHubSkillSourceResult<SkillsHubResolveValue>> {
  const locatorResult = parseSkillsHubLocator(input);
  if (!locatorResult.ok) return locatorResult;
  const locator = locatorResult.value;

  const limits: SkillsHubListingLimits = { ...SKILLS_HUB_LISTING_LIMITS, ...context?.listingLimits };
  const budget = createResolveBudget(context);
  const client = createSkillsHubClient(context, limits, budget.remainingMs);
  const html = await client.getText(locator.listingUrl, {
    notFound: 'listing-not-found',
    accept: SKILLS_HUB_LISTING_ACCEPT,
  });
  if (!html.ok) return html;
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');

  const listing = parseSkillsHubListing({ html: html.value, listingUrl: locator.listingUrl }, limits);
  if (!listing.ok) return listing;

  if (listing.value.sourceUrl !== null) {
    return resolveFromGitHub(locator, listing.value, listing.value.sourceUrl, context, budget);
  }

  if (listing.value.companionPaths.length > 0) return failure('invalid-source', 'missing-companions');

  let bytes = listing.value.standaloneSkillMd;
  if (bytes === null) {
    const fetched = await fetchStandaloneSkillMd(client, locator, listing.value.advertisedVersion);
    if (!fetched.ok) return fetched;
    if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
    bytes = fetched.value;
  }

  const parsed = parseSkillManifest({ rootName: null, bytes });
  if (!parsed.ok) return failure(parsed.code, parsed.reason);
  if (listing.value.skillName !== null && parsed.manifest.metadata.name !== listing.value.skillName) {
    return failure('invalid-source', 'skill-name-mismatch');
  }
  const declared = readManifestCompanionPaths(parsed.manifest.body);
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
  if (!declared.ok) return declared;
  if (declared.value.length > 0) return failure('invalid-source', 'missing-companions');
  return {
    ok: true,
    value: {
      status: 'standalone-preview',
      slug: locator.slug,
      listingUrl: locator.listingUrl,
      advertisedVersion: listing.value.advertisedVersion,
      skill: parsed.manifest,
      bytes,
      warnings: ['completeness-warning'],
    },
  };
}
