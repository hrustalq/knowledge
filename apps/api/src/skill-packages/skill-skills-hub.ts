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
import { marked, type Token } from 'marked';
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
  remainingMs: () => number;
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

/** A shell redirect token (`>`, `>>`, `<`, `2>`, `&>`), with any attached operand. */
const REDIRECT_TOKEN_PATTERN = /^[&]?\d*(>>?|<)(.*)$/;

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

/** Splits a shell-like command into words, honoring single/double quotes. */
function splitCommandWords(text: string): string[] {
  const words: string[] = [];
  let index = 0;
  while (index < text.length && words.length < 64) {
    const whitespace = /\s/.test(text.charAt(index));
    if (whitespace) {
      index += 1;
      continue;
    }
    let word = '';
    while (index < text.length && !/\s/.test(text.charAt(index))) {
      const ch = text.charAt(index);
      if (ch === '"' || ch === "'") {
        const quote = ch;
        index += 1;
        while (index < text.length && text.charAt(index) !== quote) {
          word += text.charAt(index);
          index += 1;
        }
        if (index < text.length) index += 1;
      } else if (ch === '\\' && index + 1 < text.length) {
        word += text.charAt(index + 1);
        index += 2;
      } else {
        word += ch;
        index += 1;
      }
    }
    words.push(word);
  }
  return words;
}

/**
 * A package-local executable dependency the command word names (`scripts/uv`,
 * `./scripts/python`, `scripts/format.py`). A word that resolves under the
 * package directories takes precedence over an installed interpreter of the
 * same basename; ordinary spaced document names (references/guide v1.md) are
 * not executables and fall through to the whole-filename path rules.
 */
function packageExecutablePath(command: string, args: readonly string[]): string | null {
  const path = normalizeCompanionPath(command, 'commandArg');
  if (path === null) return null;
  const basename = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const hasOption = args.some((argument) => argument.startsWith('-') && argument.length > 1);
  if (EXECUTABLE_SCRIPT_PATTERN.test(basename)) return path;
  if (COMMAND_INTERPRETER_PATTERN.test(basename)) return path;
  if (path.startsWith('scripts/') && (hasOption || args.length === 0)) return path;
  return null;
}

/** Adds positional script arguments, handling input flags and both redirect spellings. */
function addCommandArgumentCompanions(paths: Set<string>, args: string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] as string;
    const redirect = REDIRECT_TOKEN_PATTERN.exec(word);
    if (redirect !== null) {
      const operator = redirect[1] as string;
      let operand = redirect[2] ?? '';
      if (operand.length === 0 && index + 1 < args.length) {
        index += 1;
        operand = args[index] as string;
      }
      if (operator === '<') addCompanionPath(paths, operand, 'commandArg');
      continue;
    }
    if (word.startsWith('-')) {
      const equals = word.indexOf('=');
      if (equals !== -1) {
        const flag = word.slice(0, equals);
        if (INPUT_ARGUMENT_FLAGS.has(flag)) {
          addCompanionPath(paths, word.slice(equals + 1), 'commandArg');
        }
        continue;
      }
      if (OUTPUT_ARGUMENT_FLAGS.has(word)) index += 1;
      continue;
    }
    if (word.startsWith('<') || word.startsWith('>')) continue;
    addCompanionPath(paths, word, 'commandArg');
  }
}

/**
 * Extracts the script operand (and positional inputs) from a literal command
 * code span without executing it: package-local executables first (even when
 * their basename is a known runner), then recognized interpreters/runners,
 * then direct script invocations. Redirects are parsed with their operand,
 * output operands are excluded, and equals/space input options are inspected.
 * Returns whether the span was recognized as a command so the spaced-filename
 * fallback is not applied to flags.
 */
function addCommandCompanionPaths(paths: Set<string>, text: string): boolean {
  const words = splitCommandWords(text);
  if (words.length === 0) return false;
  let commandIndex = 0;
  while (commandIndex < words.length) {
    const word = words[commandIndex] as string;
    if (word === '$' || word === '%' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      commandIndex += 1;
      continue;
    }
    break;
  }
  if (commandIndex >= words.length) return false;
  const command = words[commandIndex] as string;
  const basename = command.slice(command.lastIndexOf('/') + 1);
  const args = words.slice(commandIndex + 1);
  const localExecutable = packageExecutablePath(command, args);
  if (localExecutable !== null) {
    paths.add(localExecutable);
    addCommandArgumentCompanions(paths, args);
    return true;
  }
  if (COMMAND_INTERPRETER_PATTERN.test(basename)) {
    let scriptIndex = -1;
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index] as string;
      if (word.startsWith('-') || word.startsWith('<') || word.startsWith('>')) continue;
      if (normalizeCompanionPath(word, 'commandArg') !== null) {
        scriptIndex = index;
        break;
      }
    }
    if (scriptIndex === -1) return true;
    const script = args[scriptIndex] as string;
    const scriptPath = normalizeCompanionPath(script, 'commandArg');
    if (scriptPath !== null) paths.add(scriptPath);
    addCommandArgumentCompanions(paths, args.slice(scriptIndex + 1));
    return true;
  }
  return false;
}

function addCodeSpanCompanionPaths(paths: Set<string>, text: string, depth: number): void {
  if (addCommandCompanionPaths(paths, text)) return;
  if (addCompanionPath(paths, text, 'literal')) return;
  if (addCompanionPath(paths, text, 'commandArg')) return;
  if (depth < 2 && text.includes('`')) {
    walkMarkdownTokens(lexMarkdown(text), paths, depth + 1);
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
    addCodeSpanCompanionPaths(paths, code.textContent ?? '', 2);
  }
  for (const anchor of Array.from(instructions.querySelectorAll('a'))) {
    const href = (anchor.getAttribute('href') ?? '').trim();
    if (href.length > 0) {
      addCompanionPath(paths, href, 'link');
    } else {
      addCodeSpanCompanionPaths(paths, anchor.textContent ?? '', 2);
    }
  }
  for (const image of Array.from(instructions.querySelectorAll('img[src]'))) {
    addCompanionPath(paths, image.getAttribute('src') ?? '', 'link');
  }
  return Array.from(paths).sort(compareUtf8);
}

/**
 * The companion file paths a downloaded SKILL.md declares in its own
 * instructions: inline code spans (including run-command arguments) and
 * Markdown link/image destinations after `marked` resolves definition-style
 * links and balanced parentheses. Fenced code blocks are literal examples and
 * skipped, external destinations are ignored, local images inside links stay
 * companions, and link labels are never turned into local requirements. Sorted
 * and deduplicated with the same rules as
 * {@link readCompanionPaths}, so a standalone preview whose exact bytes name
 * companion files is refused as `missing-companions` rather than offered as one
 * complete file.
 */
function lexMarkdown(text: string): Token[] {
  try {
    return marked.lexer(text);
  } catch {
    return [];
  }
}

function walkMarkdownImages(tokens: Token[], paths: Set<string>): void {
  for (const token of tokens) {
    if (token.type === 'image') {
      addCompanionPath(paths, token.href ?? '', 'link');
      continue;
    }
    if ('tokens' in token) {
      const children = token.tokens;
      if (Array.isArray(children)) walkMarkdownImages(children as Token[], paths);
    }
  }
}

function walkMarkdownTokens(tokens: Token[], paths: Set<string>, depth: number): void {
  for (const token of tokens) {
    switch (token.type) {
      case 'codespan':
        addCodeSpanCompanionPaths(paths, token.text, depth);
        break;
      case 'image':
        addCompanionPath(paths, token.href ?? '', 'link');
        break;
      case 'link':
        addCompanionPath(paths, token.href ?? '', 'link');
        // Local images inside an external link are still companion files; a
        // path-shaped textual label is not.
        walkMarkdownImages(token.tokens ?? [], paths);
        break;
      case 'strong':
      case 'em':
      case 'del':
      case 'paragraph':
      case 'heading':
      case 'blockquote':
      case 'text':
        walkMarkdownTokens(token.tokens ?? [], paths, depth);
        break;
      case 'list':
        for (const item of token.items) walkMarkdownTokens(item.tokens ?? [], paths, depth);
        break;
      case 'table':
        for (const row of [token.header, ...token.rows]) {
          for (const cell of row) walkMarkdownTokens(cell.tokens ?? [], paths, depth);
        }
        break;
      default:
        // Fenced code blocks, link definitions, HTML, spacing: no literal
        // package requirement beyond resolved link destinations.
        break;
    }
  }
}

function readManifestCompanionPaths(body: string): string[] {
  const paths = new Set<string>();
  walkMarkdownTokens(lexMarkdown(body), paths, 0);
  return Array.from(paths).sort(compareUtf8);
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

/** Raw-text elements whose content the HTML tokenizer reads as one text node, never as markup. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'textarea',
  'title',
]);

/**
 * Void elements: a start tag never stays open, so a matching end tag does not
 * close anything; HTML ignores it, except `</br>`, handled below as a `<br>`
 * start tag.
 */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Start tags that close an open p element in button scope (HTML "in body"). */
const P_CLOSING_START_TAGS: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'button',
  'center',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'listing',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'plaintext',
  'pre',
  'section',
  'summary',
  'table',
  'ul',
  'xmp',
]);

/** "Generate implied end tags" elements the tree builder auto-closes. */
const IMPLIED_END_TAGS: ReadonlySet<string> = new Set([
  'dd',
  'dt',
  'li',
  'optgroup',
  'option',
  'p',
  'rb',
  'rp',
  'rt',
  'rtc',
]);

/** HTML formatting elements reconstructed when active but absent from the open stack. */
const FORMATTING_ELEMENTS: ReadonlySet<string> = new Set([
  'a',
  'b',
  'big',
  'code',
  'em',
  'font',
  'i',
  'nobr',
  's',
  'small',
  'strike',
  'strong',
  'tt',
  'u',
]);

/** Elements that stop a button-scope search for an open p (HTML scoping boundaries). */
const SCOPE_BOUNDARY_ELEMENTS: ReadonlySet<string> = new Set([
  'applet',
  'button',
  'caption',
  'html',
  'marquee',
  'object',
  'table',
  'td',
  'th',
]);

/** Start tags that only exist inside a table; outside table context HTML ignores them. */
const HTML_IGNORED_TABLE_ONLY_START_TAGS: ReadonlySet<string> = new Set([
  'caption',
  'col',
  'colgroup',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
]);

/** SVG elements that are HTML integration points: their children parse as HTML. */
const SVG_HTML_INTEGRATION_ELEMENTS: ReadonlySet<string> = new Set(['desc', 'foreignobject', 'title']);

/** MathML text integration points: their children parse as HTML. */
const MATHML_TEXT_INTEGRATION_ELEMENTS: ReadonlySet<string> = new Set(['mi', 'mn', 'mo', 'ms', 'mtext']);

type ElementNamespace = 'html' | 'svg' | 'math';

/** Whether a foreign element is an HTML/MathML integration point. */
const isIntegrationPoint = (tagName: string, namespace: ElementNamespace): boolean =>
  (namespace === 'svg' && SVG_HTML_INTEGRATION_ELEMENTS.has(tagName)) ||
  (namespace === 'math' && (MATHML_TEXT_INTEGRATION_ELEMENTS.has(tagName) || tagName === 'annotation-xml'));

/** HTML start tags that break out of SVG/MathML foreign content (HTML "in foreign content"). */
const FOREIGN_BREAKOUT_START_TAGS: ReadonlySet<string> = new Set([
  'b',
  'big',
  'blockquote',
  'body',
  'br',
  'center',
  'code',
  'dd',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'hr',
  'i',
  'img',
  'li',
  'listing',
  'menu',
  'meta',
  'nobr',
  'ol',
  'p',
  'pre',
  'ruby',
  's',
  'small',
  'span',
  'strong',
  'strike',
  'sub',
  'sup',
  'table',
  'tt',
  'u',
  'ul',
  'var',
]);

/** Table-closure state for one open table, so implicit tbody/tr/colgroup nodes count. */
interface TableContext {
  tbody: boolean;
  tr: boolean;
  colgroup: boolean;
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * ASCII-only lowercase, never `String.prototype.toLowerCase`: `İ` (U+0130)
 * lowercases to two code units, which would shift every later index out of
 * line with the source text the scanner slices.
 */
function asciiLower(value: string): string {
  let lowered = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    lowered += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 0x20 : code);
  }
  return lowered;
}

function isHtmlWhitespaceCode(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d || code === 0x20;
}

/** Whether `index` opens an HTML markup token (`<!`, `<?`, `</` or a start tag) rather than text. */
function isHtmlMarkupStart(html: string, index: number): boolean {
  if (html.charCodeAt(index) !== 0x3c) return false;
  const next = html.charCodeAt(index + 1);
  if (Number.isNaN(next)) return false;
  return next === 0x21 || next === 0x3f || next === 0x2f || isAsciiAlphaCode(next);
}

/**
 * Bounded HTML node count used before jsdom builds a document: tokenizes the
 * source as the HTML tokenizer does (comments, declarations, start/end tags
 * with quoted attribute values, raw-text elements, text runs) and models the
 * nodes the tree builder creates or splits along the way — implicit p closure
 * and stray `</p>`/`</br>`, implicit table `tbody`/`tr`/`colgroup`, void end
 * tags, template content and foreign-content CDATA text — stopping the moment
 * the count passes `maxNodes`. Counts every element, text, comment and doctype
 * node, so a text- or comment-heavy page cannot pass the limit, and returns as
 * soon as the cap is crossed — jsdom never sees an over-limit body. Exported
 * so the spec can prove the pre-parse path itself, rather than only the exact
 * post-DOM walk, rejects an over-limit body.
 */
export function exceedsListingNodeLimit(html: string, maxNodes: number): boolean {
  const length = html.length;
  let lowerHtml: string | null = null;
  const lower = (): string => {
    if (lowerHtml === null) lowerHtml = asciiLower(html);
    return lowerHtml;
  };
  let nodes = 0;
  let mode: 'before-html' | 'before-head' | 'in-document' = 'before-html';
  let textAdjacent = false;
  let sawHtml = false;
  let sawHead = false;
  let sawBody = false;
  let formPointerSet = false;
  const openTags: string[] = [];
  const openTagCounts = new Map<string, number>();
  const openNamespace: ElementNamespace[] = [];
  const openIntegration: boolean[] = [];
  const activeFormatting: string[] = [];
  let formattingDirty = false;
  const tableContexts: TableContext[] = [];
  const currentNamespace = (): ElementNamespace =>
    openNamespace.length === 0 ? 'html' : (openNamespace[openNamespace.length - 1] as ElementNamespace);
  const currentIsIntegration = (): boolean =>
    openIntegration.length > 0 && openIntegration[openIntegration.length - 1] === true;
  const notePushedTag = (tag: string): void => {
    openTagCounts.set(tag, (openTagCounts.get(tag) ?? 0) + 1);
  };
  const notePoppedTag = (tag: string): void => {
    const count = openTagCounts.get(tag) ?? 0;
    if (count <= 1) openTagCounts.delete(tag);
    else openTagCounts.set(tag, count - 1);
    if (FORMATTING_ELEMENTS.has(tag) && activeFormatting.length > 0) formattingDirty = true;
  };
  const popOpenTag = (): string | undefined => {
    openIntegration.pop();
    openNamespace.pop();
    const tag = openTags.pop();
    if (tag !== undefined) notePoppedTag(tag);
    return tag;
  };
  const popOpenTags = (target: number): void => {
    for (let index = openTags.length - 1; index >= target; index -= 1) {
      notePoppedTag(openTags[index] as string);
    }
    openTags.length = target;
    openNamespace.length = target;
    openIntegration.length = target;
  };
  const pInButtonScope = (): number => {
    for (let index = openTags.length - 1; index >= 0; index -= 1) {
      const tag = openTags[index] as string;
      if (tag === 'p') return index;
      if (SCOPE_BOUNDARY_ELEMENTS.has(tag) || openIntegration[index] === true) return -1;
    }
    return -1;
  };
  const exceeded = (): boolean => {
    nodes += 1;
    return nodes > maxNodes;
  };
  // Reconstruct active formatting elements the tree builder still expects
  // (e.g. after `</p>` closed a paragraph that contained an open `<b>`): only
  // after stack changes that could displace active formatting, then each entry
  // beyond the open stack's per-tag multiplicity is re-inserted once before
  // the next text/start token. Counts are maintained on stack changes so the
  // common token loop never rescans the open stack.
  const reconstructFormatting = (): boolean => {
    if (!formattingDirty || activeFormatting.length === 0) return false;
    const used = new Map<string, number>();
    let created = false;
    for (const tag of activeFormatting) {
      const available = openTagCounts.get(tag) ?? 0;
      const usedCount = used.get(tag) ?? 0;
      if (usedCount < available) {
        used.set(tag, usedCount + 1);
        continue;
      }
      if (exceeded()) return true;
      openTags.push(tag);
      openNamespace.push('html');
      openIntegration.push(false);
      notePushedTag(tag);
      used.set(tag, usedCount + 1);
      created = true;
    }
    formattingDirty = false;
    if (created) textAdjacent = false;
    return false;
  };
  let at = 0;
  while (at < length) {
    if (!isHtmlMarkupStart(html, at)) {
      const textStart = at;
      at += 1;
      while (at < length && !isHtmlMarkupStart(html, at)) at += 1;
      let whitespaceOnly = true;
      for (let index = textStart; index < at; index += 1) {
        if (!isHtmlWhitespaceCode(html.charCodeAt(index))) {
          whitespaceOnly = false;
          break;
        }
      }
      // The HTML tree builder ignores whitespace before <html> and before <head>,
      // and merges adjacent text tokens into one node; both only ever lower this
      // tokenizer count, which is settled exactly by listingDomExceedsNodeLimit.
      if (whitespaceOnly && (mode === 'before-html' || mode === 'before-head')) continue;
      if (!whitespaceOnly) mode = 'in-document';
      if (reconstructFormatting()) return true;
      if (!textAdjacent) {
        if (exceeded()) return true;
        textAdjacent = true;
      }
      continue;
    }
    const next = html.charCodeAt(at + 1);
    if (next === 0x21) {
      if (currentNamespace() !== 'html' && asciiLower(html.slice(at, at + 9)) === '<![cdata[') {
        // In SVG/MathML content `<![CDATA[…]]>` is a single text node, not a
        // sequence of HTML elements.
        const close = html.indexOf(']]>', at + 9);
        const contentEnd = close === -1 ? length : close;
        if (contentEnd > at + 9) {
          textAdjacent = false;
          if (exceeded()) return true;
        }
        at = close === -1 ? length : close + 3;
        continue;
      }
      if (html.startsWith('<!--', at)) {
        // `<!-->` and `<!--->` close an empty comment abruptly; otherwise the
        // token runs to the first `-->` or `--!>` (or EOF).
        const first = html.charCodeAt(at + 4);
        if (first === 0x3e) {
          at += 5;
        } else if (first === 0x2d && html.charCodeAt(at + 5) === 0x3e) {
          at += 6;
        } else {
          // Scan forward once to the first closing terminator (`-->` or
          // `--!>`); searching the whole suffix twice per comment is quadratic.
          let cursor = at + 4;
          let end = length;
          while (cursor < length) {
            if (html.charCodeAt(cursor) === 0x2d && html.charCodeAt(cursor + 1) === 0x2d) {
              if (html.charCodeAt(cursor + 2) === 0x3e) {
                end = cursor + 3;
                break;
              }
              if (html.charCodeAt(cursor + 2) === 0x21 && html.charCodeAt(cursor + 3) === 0x3e) {
                end = cursor + 4;
                break;
              }
            }
            cursor += 1;
          }
          at = end;
        }
        textAdjacent = false;
        if (exceeded()) return true;
        continue;
      }
      // `<!…` other than a comment is a doctype or bogus comment; both close
      // at the first `>`. A doctype citation with `>` inside quotes is the
      // only case this ends early, and ending early only over-counts.
      const gt = html.indexOf('>', at + 2);
      at = gt === -1 ? length : gt + 1;
      textAdjacent = false;
      if (exceeded()) return true;
      continue;
    }
    if (next === 0x3f) {
      const gt = html.indexOf('>', at + 2);
      at = gt === -1 ? length : gt + 1;
      textAdjacent = false;
      if (exceeded()) return true;
      continue;
    }
    if (next === 0x2f) {
      const afterSlash = html.charCodeAt(at + 2);
      if (isAsciiAlphaCode(afterSlash)) {
        let nameEnd = at + 2;
        while (nameEnd < length) {
          const code = html.charCodeAt(nameEnd);
          if (isHtmlWhitespaceCode(code) || code === 0x2f || code === 0x3e) break;
          nameEnd += 1;
        }
        const endTag = asciiLower(html.slice(at + 2, nameEnd));
        if (
          (endTag === 'p' || endTag === 'br') &&
          currentNamespace() !== 'html' &&
          !currentIsIntegration()
        ) {
          // In SVG/MathML content `</p>` and `</br>` pop the foreign stack and
          // are then reprocessed with the HTML end-tag rules.
          while (openTags.length > 0 && currentNamespace() !== 'html' && !currentIsIntegration()) {
            popOpenTag();
          }
        }
        if (endTag === 'form' && (currentNamespace() === 'html' || currentIsIntegration())) {
          if (!openTags.includes('template')) {
            while (openTags.length > 0 && IMPLIED_END_TAGS.has(openTags[openTags.length - 1] as string)) {
              popOpenTag();
            }
            formPointerSet = false;
            const formIndex = openTags.lastIndexOf('form');
            if (formIndex !== -1) {
              notePoppedTag(openTags[formIndex] as string);
              openTags.splice(formIndex, 1);
              openNamespace.splice(formIndex, 1);
              openIntegration.splice(formIndex, 1);
            }
            textAdjacent = false;
          }
          const gt = html.indexOf('>', at + 3);
          at = gt === -1 ? length : gt + 1;
          continue;
        }
        if (endTag === 'p') {
          const paragraph = pInButtonScope();
          if (paragraph !== -1) {
            popOpenTags(paragraph);
            textAdjacent = false;
          } else {
            // `</p>` with no p in button scope inserts and closes an empty p.
            textAdjacent = false;
            if (exceeded()) return true;
          }
          const gt = html.indexOf('>', at + 3);
          at = gt === -1 ? length : gt + 1;
          continue;
        }
        const matched = endTag === 'br' ? -1 : openTags.lastIndexOf(endTag);
        if (matched !== -1) {
          popOpenTags(matched);
          if (FORMATTING_ELEMENTS.has(endTag)) {
            const activeIndex = activeFormatting.lastIndexOf(endTag);
            if (activeIndex !== -1) activeFormatting.splice(activeIndex, 1);
            if (activeFormatting.length === 0) formattingDirty = false;
          }
          // A closed element separates text tokens in the parent; closing
          // body/html keeps the trailing whitespace merge HTML performs there.
          if (endTag !== 'body' && endTag !== 'html') textAdjacent = false;
        } else if (endTag === 'br') {
          // `</br>` acts as a <br> start tag — it creates an element node.
          textAdjacent = false;
          if (exceeded()) return true;
        } else if (FORMATTING_ELEMENTS.has(endTag)) {
          // An end tag for an active formatting entry already popped from the
          // open stack retires that entry; it must not be reconstructed later.
          const activeIndex = activeFormatting.lastIndexOf(endTag);
          if (activeIndex !== -1) activeFormatting.splice(activeIndex, 1);
          if (activeFormatting.length === 0) formattingDirty = false;
        }
        if (tableContexts.length > 0) {
          if (endTag === 'table') {
            tableContexts.pop();
          } else {
            const context = tableContexts[tableContexts.length - 1] as TableContext;
            if (endTag === 'tr') {
              context.tr = false;
            } else if (endTag === 'colgroup') {
              context.colgroup = false;
            } else if (endTag === 'tbody' || endTag === 'thead' || endTag === 'tfoot') {
              context.tbody = false;
              context.tr = false;
            }
          }
        }
        const gt = html.indexOf('>', at + 3);
        at = gt === -1 ? length : gt + 1;
        continue;
      }
      if (afterSlash === 0x3e) {
        at += 3;
        continue;
      }
      const gt = html.indexOf('>', at + 2);
      at = gt === -1 ? length : gt + 1;
      textAdjacent = false;
      if (exceeded()) return true;
      continue;
    }

    let cursor = at + 1;
    const nameStart = cursor;
    while (cursor < length) {
      const code = html.charCodeAt(cursor);
      if (isHtmlWhitespaceCode(code) || code === 0x2f || code === 0x3e) break;
      cursor += 1;
    }
    const tagName = asciiLower(html.slice(nameStart, cursor));
    let selfClosing = false;
    let fontBreakoutAttr = false;
    while (cursor < length) {
      let code = html.charCodeAt(cursor);
      if (isHtmlWhitespaceCode(code)) {
        cursor += 1;
        continue;
      }
      if (code === 0x3e) {
        cursor += 1;
        break;
      }
      if (code === 0x2f) {
        if (html.charCodeAt(cursor + 1) === 0x3e) {
          selfClosing = true;
          cursor += 2;
          break;
        }
        cursor += 1;
        continue;
      }
      const attrStart = cursor;
      while (cursor < length) {
        code = html.charCodeAt(cursor);
        if (isHtmlWhitespaceCode(code) || code === 0x3d || code === 0x3e || code === 0x2f) break;
        cursor += 1;
      }
      if (tagName === 'font' && !fontBreakoutAttr) {
        const attrName = asciiLower(html.slice(attrStart, cursor));
        if (attrName === 'color' || attrName === 'face' || attrName === 'size') {
          fontBreakoutAttr = true;
        }
      }
      while (cursor < length && isHtmlWhitespaceCode(html.charCodeAt(cursor))) cursor += 1;
      if (html.charCodeAt(cursor) === 0x3d) {
        cursor += 1;
        while (cursor < length && isHtmlWhitespaceCode(html.charCodeAt(cursor))) cursor += 1;
        const quote = html.charCodeAt(cursor);
        if (quote === 0x22 || quote === 0x27) {
          cursor += 1;
          while (cursor < length && html.charCodeAt(cursor) !== quote) cursor += 1;
          if (cursor < length) cursor += 1;
        } else {
          while (cursor < length) {
            const valueCode = html.charCodeAt(cursor);
            if (isHtmlWhitespaceCode(valueCode) || valueCode === 0x3e) break;
            cursor += 1;
          }
        }
      }
    }
    at = cursor;
    const preTokenNamespace = currentNamespace();
    const inIntegration = currentIsIntegration();
    const preHtmlContext = preTokenNamespace === 'html' || inIntegration;
    if (preHtmlContext) {
      if (tagName === 'form') {
        if (formPointerSet) {
          // A second <form> while the form pointer is set is ignored entirely.
          continue;
        }
        formPointerSet = true;
      }
      if (tagName === 'html' && mode !== 'before-html') continue;
      if (tagName === 'head' && (sawHead || mode === 'in-document')) continue;
      if (tagName === 'body' && (sawBody || mode === 'in-document')) continue;
      if (tableContexts.length === 0 && HTML_IGNORED_TABLE_ONLY_START_TAGS.has(tagName)) continue;
    }
    if (
      preTokenNamespace !== 'html' &&
      !inIntegration &&
      (FOREIGN_BREAKOUT_START_TAGS.has(tagName) || (tagName === 'font' && fontBreakoutAttr))
    ) {
      while (openTags.length > 0 && currentNamespace() !== 'html' && !currentIsIntegration()) {
        popOpenTag();
      }
      textAdjacent = false;
    }
    if ((preHtmlContext || currentNamespace() === 'html') && reconstructFormatting()) return true;
    if (tagName === 'html') sawHtml = true;
    else if (tagName === 'head') sawHead = true;
    else if (tagName === 'body') sawBody = true;
    if (mode === 'before-html') {
      mode = tagName === 'html' ? 'before-head' : 'in-document';
    } else if (mode === 'before-head' && tagName !== 'html') {
      mode = 'in-document';
    }
    if (P_CLOSING_START_TAGS.has(tagName)) {
      const paragraph = pInButtonScope();
      if (paragraph !== -1) {
        popOpenTags(paragraph);
        textAdjacent = false;
      }
    }
    if (tagName === 'table') {
      tableContexts.push({ tbody: false, tr: false, colgroup: false });
    } else if (tableContexts.length > 0) {
      const context = tableContexts[tableContexts.length - 1] as TableContext;
      if (tagName === 'tbody' || tagName === 'thead' || tagName === 'tfoot') {
        context.tbody = true;
        context.tr = false;
      } else if (tagName === 'tr') {
        if (!context.tbody) {
          context.tbody = true;
          if (exceeded()) return true;
        }
        context.tr = true;
      } else if (tagName === 'td' || tagName === 'th') {
        if (!context.tbody) {
          context.tbody = true;
          if (exceeded()) return true;
        }
        if (!context.tr) {
          context.tr = true;
          if (exceeded()) return true;
        }
      } else if (tagName === 'colgroup') {
        context.colgroup = true;
      } else if (tagName === 'col') {
        if (!context.colgroup) {
          context.colgroup = true;
          if (exceeded()) return true;
        }
      }
    }
    const contextNamespace = currentNamespace();
    const htmlContext = contextNamespace === 'html' || currentIsIntegration();
    let createdNamespace: ElementNamespace;
    if (!htmlContext) createdNamespace = contextNamespace;
    else if (tagName === 'svg') createdNamespace = 'svg';
    else if (tagName === 'math') createdNamespace = 'math';
    else createdNamespace = 'html';
    const selfClosed = selfClosing && createdNamespace !== 'html';
    if (!VOID_ELEMENTS.has(tagName) && !selfClosed) {
      openTags.push(tagName);
      notePushedTag(tagName);
      openNamespace.push(createdNamespace);
      openIntegration.push(isIntegrationPoint(tagName, createdNamespace));
      if (createdNamespace === 'html' && FORMATTING_ELEMENTS.has(tagName)) activeFormatting.push(tagName);
    }
    textAdjacent = false;
    if (exceeded()) return true;

    const rawTextEnabled = !selfClosed && createdNamespace === 'html';
    if (tagName === 'plaintext' && rawTextEnabled) {
      if (at < length && exceeded()) return true;
      at = length;
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(tagName) && rawTextEnabled) {
      const needle = `</${tagName}`;
      const lowerSource = lower();
      let end = -1;
      let searchFrom = at;
      for (;;) {
        const found = lowerSource.indexOf(needle, searchFrom);
        if (found === -1) break;
        const after = lowerSource.charCodeAt(found + needle.length);
        if (Number.isNaN(after) || isHtmlWhitespaceCode(after) || after === 0x2f || after === 0x3e) {
          end = found;
          break;
        }
        searchFrom = found + 1;
      }
      const contentEnd = end === -1 ? length : end;
      if (contentEnd > at && exceeded()) return true;
      if (end === -1) {
        at = length;
      } else {
        if (openTags[openTags.length - 1] === tagName) popOpenTag();
        textAdjacent = false;
        const gt = html.indexOf('>', end);
        at = gt === -1 ? length : gt + 1;
      }
    }
  }
  // The tree builder always supplies missing html/head/body elements.
  if (!sawHtml && exceeded()) return true;
  if (!sawHead && exceeded()) return true;
  if (!sawBody && exceeded()) return true;
  return false;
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
  if (exceedsListingNodeLimit(input.html, merged.maxListingNodes)) {
    return failure('limit-exceeded', 'too-many-nodes');
  }

  let document: Document;
  try {
    // jsdom runs no scripts and loads no resources by default: the listing is
    // untrusted HTML.
    const dom = new JSDOM(input.html, { url: locator.value.listingUrl });
    document = dom.window.document;
  } catch {
    return failure('invalid-source', 'source-malformed');
  }
  if (listingDomExceedsNodeLimit(document, merged.maxListingNodes)) {
    return failure('limit-exceeded', 'too-many-nodes');
  }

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
  const declared = new Set<string>(expected.companionPaths);
  for (const path of readManifestCompanionPaths(pkg.skill.body)) declared.add(path);
  if (declared.size > 0) {
    const present = new Set(pkg.manifest.files.map((file) => file.path));
    for (const path of declared) {
      if (!present.has(path)) return failure('invalid-source', 'missing-companions');
    }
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
  const now = context?.now ?? Date.now;
  const deadlineAt = now() + (context?.limits?.totalDeadlineMs ?? GITHUB_SKILL_LIMITS.totalDeadlineMs);
  const budget: ResolveBudget = { now, remainingMs: () => deadlineAt - now() };
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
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
  const mismatch = validateFetchedPackage(pkg, {
    skillName: choice.skillName,
    companionPaths: choice.companionPaths,
  });
  if (mismatch !== null) return mismatch;
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
  const nowMs = budget.now();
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

  let selectedPath: string;
  if (sourceLocator.value.path !== null) {
    if (found.candidates.length !== 1) return failure('invalid-source', 'skill-not-found');
    selectedPath = (found.candidates[0] as GitHubSkillCandidate).path;
  } else {
    const wanted = listing.skillName ?? locator.slug;
    const matches = found.candidates.filter((candidate) => candidate.name === wanted);
    if (matches.length === 0) return failure('invalid-source', 'skill-not-found');
    if (matches.length > 1) {
      matches.sort((a, b) => compareUtf8(a.path, b.path));
      return {
        ok: true,
        value: {
          status: 'choices',
          slug: locator.slug,
          listingUrl: locator.listingUrl,
          advertisedVersion: listing.advertisedVersion,
          repository: found.repository,
          requestedRef: found.requestedRef,
          ref: found.ref,
          sha: found.sha,
          skillName: listing.skillName,
          companionPaths: listing.companionPaths,
          candidates: matches,
        },
      };
    }
    selectedPath = (matches[0] as GitHubSkillCandidate).path;
  }

  const fetchContext = budgetedGitHubContext(context, budget);
  if (fetchContext === null) return failure('limit-exceeded', 'timeout');
  const fetched = await fetchGitHubSkill(
    {
      repository: `${found.repository.owner}/${found.repository.repo}`,
      sha: found.sha,
      path: selectedPath,
    },
    fetchContext,
  );
  if (!fetched.ok) return fetched;
  if (budget.remainingMs() <= 0) return failure('limit-exceeded', 'timeout');
  const pkg = fetched.value;
  const mismatch = validateFetchedPackage(pkg, {
    skillName: listing.skillName,
    companionPaths: listing.companionPaths,
  });
  if (mismatch !== null) return mismatch;
  const nowMs = budget.now();
  return {
    ok: true,
    value: {
      status: 'resolved',
      slug: locator.slug,
      listingUrl: locator.listingUrl,
      advertisedVersion: listing.advertisedVersion,
      repository: pkg.repository,
      requestedRef: found.requestedRef,
      ref: found.ref,
      sha: found.sha,
      path: pkg.path,
      name: pkg.skill.metadata.name,
      entries: pkg.entries,
      manifest: pkg.manifest,
      digest: pkg.digest,
      skill: pkg.skill,
      provenance: {
        source: 'skills-hub',
        locator: locator.listingUrl,
        revision: found.sha,
        root: pkg.path,
        fetchedAt: new Date(nowMs).toISOString(),
      },
    },
  };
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
  const now = context?.now ?? Date.now;
  const deadlineAt = now() + (context?.limits?.totalDeadlineMs ?? GITHUB_SKILL_LIMITS.totalDeadlineMs);
  const budget: ResolveBudget = { now, remainingMs: () => deadlineAt - now() };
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
  if (readManifestCompanionPaths(parsed.manifest.body).length > 0) {
    return failure('invalid-source', 'missing-companions');
  }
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
