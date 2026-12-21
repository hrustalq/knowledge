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
//     `href` is `https://github.com/<owner>/<repo>`; the live page never
//     carries a `/tree/<ref>/<path>` or `/blob/<ref>/…/SKILL.md` suffix, but
//     the parser accepts one because `parseSkillGitHubLocator` splits it);
//   * the skill name and the advertised registry version, both as a
//     schema.org `SoftwareApplication` JSON-LD block whose `url` is the
//     listing itself (`name` = `ui-design-system`, `softwareVersion` =
//     `1.0.3`), and again in the visible `h1.sp-title` / `dl.sp-dl` details;
//   * the SKILL.md **body** only, rendered to HTML inside
//     `section.sp-reader .instructions-body` (frontmatter is stripped, so the
//     page never yields a parseable SKILL.md); the only companion files the
//     page declares are the package-relative paths its body mentions in
//     `<code>` spans (`scripts/design_token_generator.py`,
//     `references/component-architecture.md`, …);
//   * a "Download SKILL.md" control in `ul.sp-install-more` whose handler calls
//     the same-host, anonymously readable, documented JSON endpoint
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
// same-host redirects, capped body, deadline) → pure listing parse → either
// the GitHub adapter (discovery pinned to one commit, then a pinned fetch of
// the matched folder; `status: 'resolved'` or `status: 'choices'` when the
// advertised name matches several folders) or an explicit
// `status: 'standalone-preview'` (one file, `completeness-warning`, no digest
// claim). Never splits the slug into an owner/repo guess, never runs the
// vendor CLI, never reuses its trust verdict.
//
// Pure module otherwise: no Nest, no database, no filesystem, no shell, no
// environment read. Production dials through `safeFetch`; specs inject
// `fetchImpl`. Every GitHub request goes through `skill-github.ts` with its
// own `api.github.com`-only rules.
// ---------------------------------------------------------------------------

import { JSDOM } from 'jsdom';
import type { SkillPackageErrorCode, SkillProvenance } from '@knowledge/contracts/ai/skills';
import { readCapped } from '../common/read-capped.js';
import { safeFetch } from '../common/safe-fetch.js';
import {
  discoverGitHubSkill,
  fetchGitHubSkill,
  GITHUB_SKILL_LIMITS,
  parseSkillGitHubLocator,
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
  /** Most elements a listing page may hold before `too-many-nodes`. Default 20 000. */
  maxListingNodes: number;
}

export const SKILLS_HUB_LISTING_LIMITS: SkillsHubListingLimits = {
  listingBytes: 1_048_576,
  listingTimeoutMs: 15_000,
  listingRedirects: 3,
  maxListingNodes: 20_000,
};

/** Fixed anonymous headers; the listing fetch never carries a credential. */
export const SKILLS_HUB_LISTING_ACCEPT = 'text/html, application/xhtml+xml';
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

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const RAW_LISTING_PATH_PATTERN = /^\/skills\/([a-z0-9][a-z0-9-]{0,99})\/?$/;

/** A package-relative companion path: one of the Agent Skills companion directories and a file path. */
const COMPANION_PATH_PATTERN = /^(?:scripts|references|assets|templates|agents)\/[^\s/\\]+(?:\/[^\s/\\]+)*$/;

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
 * URL normalization hides an explicit default port such as `:443`. Null when
 * the text has no `://`.
 */
function rawAuthority(urlText: string): string | null {
  const scheme = urlText.indexOf('://');
  if (scheme === -1) return null;
  const rest = urlText.slice(scheme + 3);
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
 * backslashes are refused before the parser resolves them away.
 */
function rawPath(urlText: string): string | null {
  const scheme = urlText.indexOf('://');
  if (scheme === -1) return null;
  const rest = urlText.slice(scheme + 3);
  const slash = rest.indexOf('/');
  if (slash === -1) return '';
  const afterAuthority = rest.slice(slash);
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
  // The URL parser drops an explicit default port (`:443`), so inspect the raw authority too.
  const authority = rawAuthority(value);
  if (url.port !== '' || (authority !== null && authority.includes(':'))) {
    return failure('invalid-source', 'locator-invalid');
  }

  // The raw path must be exactly `/skills/<slug>` with an optional trailing
  // slash: no `..`, percent-encoding, backslash or extra segment may reach the
  // normalized URL.
  const raw = rawPath(value);
  if (raw === null) return failure('invalid-source', 'locator-invalid');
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
 * timer of `min(listingTimeoutMs, remaining whole-call deadline)`; the body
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
): SkillsHubClient {
  const fetchImpl: GitHubFetch = context?.fetchImpl ?? safeFetch;
  const now = context?.now ?? Date.now;
  const externalSignal = context?.signal;
  const deadlineMs = context?.limits?.totalDeadlineMs ?? GITHUB_SKILL_LIMITS.totalDeadlineMs;
  const startedAt = now();

  async function send(url: string, options: ListingRequestOptions): Promise<GitHubSkillSourceResult<string>> {
    let currentUrl = url;
    for (let hop = 0; hop <= limits.listingRedirects; hop += 1) {
      const remainingMs = deadlineMs - (now() - startedAt);
      if (remainingMs <= 0) return failure('limit-exceeded', 'timeout');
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
      const timeoutMs = Math.max(1, Math.min(limits.listingTimeoutMs, remainingMs));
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
 * Reads the listing's own `SoftwareApplication` JSON-LD block — the record
 * whose `url` names this listing (the page also carries site-wide and
 * vendor-CLI records that share the type). Its `name` is the skill name and
 * `softwareVersion` the advertised registry version. Missing record → null
 * (the caller reports a layout change); a record without either field keeps
 * that field null. Scripts are parsed as JSON, never evaluated, and jsdom runs
 * nothing in the HTML it parses.
 */
function readSkillRecord(document: Document, locator: ParsedSkillsHubLocator): SkillRecord | null {
  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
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
      if (typeof node.softwareVersion === 'string' && node.softwareVersion.length > 0) {
        version = node.softwareVersion;
      }
      return { name, version };
    }
  }
  return null;
}

/**
 * Reads the listing's "Source repository" block (`div.sp-repo`). Absent block
 * → no source (ok, null). Present block without an anchor → layout change. An
 * anchor whose resolved URL is not `github.com` (any other host, a non-http
 * scheme, credentials or a port) → `invalid-source` `source-unsupported`,
 * never fetched. A bare repository URL, a `/tree/<ref>/<path>` link and a
 * `/blob/<ref>/…/SKILL.md` link are all kept as given for the GitHub adapter.
 */
function readSourceUrl(document: Document, listingUrl: string): GitHubSkillSourceResult<string | null> {
  const block = document.querySelector('.sp-repo');
  if (block === null) return { ok: true, value: null };
  const anchor = block.querySelector('a[href]');
  if (anchor === null) return failure('invalid-source', 'listing-layout-changed');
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
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
    return failure('invalid-source', 'source-unsupported');
  }
  if (url.username !== '' || url.password !== '' || url.port !== '') {
    return failure('invalid-source', 'source-unsupported');
  }
  return { ok: true, value: url.href };
}

/**
 * The companion file paths the listing declares: package-relative single-token
 * paths under the Agent Skills companion directories that appear as `<code>`
 * spans in the rendered SKILL.md body (`scripts/…`, `references/…`,
 * `assets/…`, `templates/…`, `agents/…`). Sorted, deduplicated, bounded by
 * path length (`SKILL_TREE_MAX_PATH_LENGTH`). The live listing has no file
 * tree, so this — the published SKILL.md text — is the only place it
 * declares companions.
 */
function readCompanionPaths(instructions: Element): string[] {
  const paths = new Set<string>();
  const codes = Array.from(instructions.querySelectorAll('code'));
  for (const code of codes) {
    const text = (code.textContent ?? '').trim();
    if (text.length === 0 || text.length > SKILL_TREE_MAX_PATH_LENGTH) continue;
    if (text.includes('..') || text.startsWith('./') || text.startsWith('/')) continue;
    if (!COMPANION_PATH_PATTERN.test(text)) continue;
    paths.add(text);
  }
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

/**
 * Parses one public skills-hub.ai listing page into what it declares. Pure:
 * no network. Reads only the documented markers of the live layout — the
 * listing's `SoftwareApplication` JSON-LD record (`name`, `softwareVersion`),
 * `div.sp-repo` (the source repository link), `section.sp-reader
 * .instructions-body` (the rendered SKILL.md body, for declared companion
 * paths) and the `Download SKILL.md` control in `ul.sp-install-more`.
 *
 * Refuses with `invalid-source`: `listing-layout-changed` when a required
 * marker is absent (the listing's JSON-LD record, the reader body, or a
 * `.sp-repo` block without a link) — never a guess from the slug;
 * `source-unsupported` for a source link outside `github.com`;
 * `missing-source` when the page has no source repository and does not offer a
 * standalone SKILL.md. Advertised "verified"/"safe" badges and any trust
 * verdict are ignored — not parsed into the result, never a reason to skip
 * validation. `limit-exceeded` `response-too-large` over `listingBytes` and
 * `too-many-nodes` over `maxListingNodes` bound the parse.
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

  let document: Document;
  try {
    // jsdom runs no scripts and loads no resources by default: the listing is
    // untrusted HTML.
    const dom = new JSDOM(input.html, { url: locator.value.listingUrl });
    document = dom.window.document;
  } catch {
    return failure('invalid-source', 'source-malformed');
  }
  if (document.querySelectorAll('*').length > merged.maxListingNodes) {
    return failure('limit-exceeded', 'too-many-nodes');
  }

  const record = readSkillRecord(document, locator.value);
  if (record === null) return failure('invalid-source', 'listing-layout-changed');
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
 * Resolves a listing that carries a GitHub source link: the source URL goes
 * through `parseSkillGitHubLocator`, discovery pins the ref to one commit,
 * the folder is matched (the source's own path when it carried one, else the
 * candidate whose SKILL.md `name` equals the advertised `skillName ?? slug`
 * exactly — several matches are `status: 'choices'` with no package fetch,
 * none is `invalid-source` `skill-not-found`), and the selected folder is
 * fetched from that same commit with `fetchGitHubSkill`. `advertisedVersion`
 * stays display-only; `provenance.revision` is the commit SHA.
 */
async function resolveFromGitHub(
  locator: ParsedSkillsHubLocator,
  listing: SkillsHubListing,
  sourceUrl: string,
  context: SkillsHubResolveContext | undefined,
): Promise<GitHubSkillSourceResult<SkillsHubResolveValue>> {
  const sourceLocator = parseSkillGitHubLocator({ repository: sourceUrl });
  if (!sourceLocator.ok) return sourceLocator;

  // The source URL itself is handed to discovery: for a /tree/ or /blob/ link
  // the GitHub adapter resolves the ref/path split by probing, while an
  // explicit (ref, path) pair derived from a provisional split would pin the
  // wrong ref when the ref contains a slash.
  const discovery = await discoverGitHubSkill({ repository: sourceUrl }, context);
  if (!discovery.ok) return discovery;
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
          candidates: matches,
        },
      };
    }
    selectedPath = (matches[0] as GitHubSkillCandidate).path;
  }

  const fetched = await fetchGitHubSkill(
    {
      repository: `${found.repository.owner}/${found.repository.repo}`,
      sha: found.sha,
      path: selectedPath,
    },
    context,
  );
  if (!fetched.ok) return fetched;
  const pkg = fetched.value;
  const nowMs = (context?.now ?? Date.now)();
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
 *    and parse it (`parseSkillsHubListing`).
 * 2. With a source repository: discover and fetch through the GitHub adapter,
 *    pinned to the commit discovery resolved — `status: 'resolved'`, or
 *    `status: 'choices'` when the advertised name matches several folders (no
 *    package fetch; the caller re-runs `fetchGitHubSkill` with the chosen
 *    path and the returned `sha`).
 * 3. Without a source repository: a listing declaring companion files the
 *    single file cannot supply is `invalid-source` `missing-companions` (the
 *    API layer turns that into "upload manually"); otherwise the standalone
 *    SKILL.md (in-page bytes when a listing embeds them, else the same-host
 *    file permalink the listing's Download control calls) is parsed with
 *    `parseSkillManifest` (failure returned unchanged) and returned as
 *    `status: 'standalone-preview'` with `warnings: ['completeness-warning']`
 *    and the exact bytes — an explicit preview, never an installable package:
 *    no GitHub fetch, no tree digest, no staging.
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
  const client = createSkillsHubClient(context, limits);
  const html = await client.getText(locator.listingUrl, {
    notFound: 'listing-not-found',
    accept: SKILLS_HUB_LISTING_ACCEPT,
  });
  if (!html.ok) return html;

  const listing = parseSkillsHubListing({ html: html.value, listingUrl: locator.listingUrl }, limits);
  if (!listing.ok) return listing;

  if (listing.value.sourceUrl !== null) {
    return resolveFromGitHub(locator, listing.value, listing.value.sourceUrl, context);
  }

  if (listing.value.companionPaths.length > 0) return failure('invalid-source', 'missing-companions');

  let bytes = listing.value.standaloneSkillMd;
  if (bytes === null) {
    const fetched = await fetchStandaloneSkillMd(client, locator, listing.value.advertisedVersion);
    if (!fetched.ok) return fetched;
    bytes = fetched.value;
  }

  const parsed = parseSkillManifest({ rootName: null, bytes });
  if (!parsed.ok) return failure(parsed.code, parsed.reason);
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
