// ---------------------------------------------------------------------------
// GitHub Agent Skill source adapter (#1909, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents", Phase 2 "Source adapters").
//
// Locate candidate skill folders in a public GitHub repository and fetch one
// chosen folder pinned to an immutable commit. Every request is a GET against
// https://api.github.com through one wrapper: fixed anonymous headers, a
// manual redirect walk that refuses any hop leaving the API origin, capped
// response bodies, a per-request timeout, a whole-call deadline and a request
// count budget. Discovery and fetch are pinned to the commit SHA they
// resolved; a branch that moves between them cannot change what is fetched,
// because a fetch only addresses the commit and its trees and blobs.
//
// Pure module: no Nest, no database, no filesystem, no shell, no environment
// read. Production dials through `safeFetch` (common/safe-fetch.ts) by
// default; specs inject `GitHubSkillContext.fetchImpl`.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type { SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import { readCapped } from '../common/read-capped.js';
import { safeFetch } from '../common/safe-fetch.js';
import { parseSkillManifest, SKILL_MD_MAX_BYTES, type ParsedSkillManifest } from './skill-manifest.js';
import {
  SKILL_TREE_MAX_FILE_BYTES,
  SKILL_TREE_MAX_FILES,
  SKILL_TREE_MAX_PATH_DEPTH,
  SKILL_TREE_MAX_TOTAL_BYTES,
  validateSkillTree,
  type SkillTreeEntry,
  type SkillTreeManifest,
} from './skill-tree.js';

/** Transport seam: production passes `safeFetch`, specs pass a fake. */
export type GitHubFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The one origin this adapter may ever call. */
export const GITHUB_SKILL_API_ORIGIN = 'https://api.github.com';

// Bound the picker and its persisted snapshot independently of the per-manifest network budget.
const MAX_FOLDER_CHOICES = 500;

/** Budgets enforced per discovery or fetch call unless the context overrides them. */
export interface GitHubSkillLimits {
  /** Largest response body read; a body over this is refused as `response-too-large`. Default 4 MiB. */
  responseBytes: number;
  /** Most HTTP requests (redirect hops included) one call may send. Default 1200. */
  maxRequests: number;
  /** Wall-clock timeout for one request, in milliseconds. Default 15 000. */
  timeoutMs: number;
  /** Wall-clock deadline for the whole call, in milliseconds. Default 60 000. */
  totalDeadlineMs: number;
  /** Most entries one git tree listing may carry before `too-many-entries`. Default 20 000. */
  maxTreeEntries: number;
  /** Most manifests a name-based discovery may inspect. Default 20. */
  maxCandidates: number;
}

export const GITHUB_SKILL_LIMITS: GitHubSkillLimits = {
  responseBytes: 4 * 1024 * 1024,
  maxRequests: 1200,
  timeoutMs: 15_000,
  totalDeadlineMs: 60_000,
  maxTreeEntries: 20_000,
  maxCandidates: 20,
};

/** Per-call seams: transport, budget overrides, caller cancellation and the deadline clock. */
export interface GitHubSkillContext {
  /** Test seam only; production uses `safeFetch`. */
  fetchImpl?: GitHubFetch;
  /** Partial override merged over {@link GITHUB_SKILL_LIMITS}. */
  limits?: Partial<GitHubSkillLimits>;
  /** Caller cancellation; an abort that is not our own timeout reads as `source-unavailable`. */
  signal?: AbortSignal;
  /** Millisecond clock for the whole-call deadline; defaults to `Date.now`. */
  now?: () => number;
}

/** The stable refusal shape every operation returns instead of throwing. */
export type GitHubSkillFailure = { ok: false; code: SkillPackageErrorCode; reason: string };

/** Result of one discovery or fetch operation. */
export type GitHubSkillSourceResult<T> = { ok: true; value: T } | GitHubSkillFailure;

/** A parsed GitHub locator: the repository, the ref the caller asked for and the chosen directory. */
export interface ParsedGitHubLocator {
  owner: string;
  repo: string;
  /** Explicit or link-supplied ref as asked; null when none was given (the default branch applies). */
  requestedRef: string | null;
  /** `''` for the repository root explicitly, a normalized directory path, or null when no path was chosen. */
  path: string | null;
}

/** One candidate package root at the pinned commit. */
export interface GitHubSkillCandidate {
  /** Candidate directory relative to the repository root; `''` for the repository root. */
  path: string;
  /** Folder label for folder-only discovery, otherwise the declared name or null on refusal. */
  name: string | null;
  /** Parser reason when `name` is null; null for a valid SKILL.md. */
  reason: string | null;
}

/** Discovery result: repository, refs, the pinned commit SHA and the sorted candidate roots. */
export interface GitHubSkillDiscovery {
  repository: { owner: string; repo: string };
  /** The ref the caller asked for; null when none was given (default branch was used). */
  requestedRef: string | null;
  /** The ref name actually resolved (explicit ref, link ref or the repository's default branch). */
  ref: string;
  /** Full 40-lowercase-hex commit SHA the ref resolved to; selection and fetch are pinned to it. */
  sha: string;
  /** Candidate package roots at the commit sorted by path. */
  candidates: GitHubSkillCandidate[];
}

/** One fetched and validated skill package pinned to a commit. */
export interface FetchedGitHubSkill {
  repository: { owner: string; repo: string };
  sha: string;
  /** Selected directory relative to the repository root; `''` for the repository root. */
  path: string;
  /** Validated tree entries, bytes preserved exactly (binaries included), sorted by path. */
  entries: SkillTreeEntry[];
  /** Manifest produced by {@link validateSkillTree}. */
  manifest: SkillTreeManifest;
  /** The shared tree digest ({@link SkillTreeManifest.digest}). */
  digest: string;
  /** Parsed SKILL.md of the selected package. */
  skill: ParsedSkillManifest;
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

const OWNER_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_PATH_SEGMENT_LENGTH = 255;
const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';

const GITHUB_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'knowledge-skill-source',
};

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 3;

function failure(code: SkillPackageErrorCode, reason: string): GitHubSkillFailure {
  return { ok: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** C0, DEL and C1 controls — never legal in a ref, path or URL segment here. */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function hasWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (/\s/.test(value[index] as string)) return true;
  }
  return false;
}

/**
 * Whether every UTF-16 code unit is part of a valid pair. A lone high or low
 * surrogate cannot be percent-encoded (`encodeURIComponent` throws URIError),
 * so a malformed ref is refused here before it reaches a URL.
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

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Validates the owner segment: `[A-Za-z0-9]` first, then up to 99 of
 * `[A-Za-z0-9._-]`, and never `.` or `..`. Case is preserved.
 */
function isValidOwnerSegment(value: string): boolean {
  if (value === '.' || value === '..') return false;
  return OWNER_SEGMENT_PATTERN.test(value);
}

/**
 * Validates the repository name separately from the owner: 1–100 characters
 * of `[A-Za-z0-9._-]`, so dot-prefixed names such as `.github` are valid,
 * while empty segments, `.` and `..` are still refused. Case is preserved.
 */
function isValidRepoName(value: string): boolean {
  if (value === '.' || value === '..') return false;
  return REPO_NAME_PATTERN.test(value);
}

/**
 * Normalizes an explicit or derived ref: non-empty, well-formed Unicode, no
 * whitespace, no control character (NUL included) and no `..` (git's own ref
 * rule). Returns null when refused; the ref text is never trimmed or
 * rewritten.
 */
function normalizeRefInput(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!isWellFormedUnicode(value) || hasWhitespace(value) || hasControlChar(value)) return null;
  if (value.includes('..')) return null;
  return value;
}

/**
 * Normalizes a package directory path relative to the repository root: leading
 * and trailing slashes are trimmed, `''` means the root, and every remaining
 * segment must be non-empty, not `.`/`..`, at most 255 characters and free of
 * backslash, NUL and control characters; more than
 * {@link SKILL_TREE_MAX_PATH_DEPTH} segments is refused so walking to the
 * selected tree costs at most that many non-recursive tree requests. Returns
 * null when refused.
 */
function normalizePathInput(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (hasControlChar(value) || value.includes('\\')) return null;
  const trimmed = value.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '') return '';
  const segments = trimmed.split('/');
  if (segments.length > SKILL_TREE_MAX_PATH_DEPTH) return null;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.length > MAX_PATH_SEGMENT_LENGTH) return null;
  }
  return segments.join('/');
}

// ---------------------------------------------------------------------------
// Locator parsing (pure)
// ---------------------------------------------------------------------------

type LinkKind = 'repo' | 'tree' | 'blob';
type RefSource = 'pinned' | 'provisional' | 'none';

interface RawRepository {
  owner: string;
  repo: string;
  linkKind: LinkKind;
  /** Decoded `ref` or `ref/path` remainder for `/tree/` and `/blob/` links; null for a repository link. */
  linkRefPath: string | null;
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

interface LocatorDetails {
  locator: ParsedGitHubLocator;
  linkKind: LinkKind;
  linkRefPath: string | null;
  /**
   * `pinned` — requestedRef/path are fixed without probing (explicit ref, or
   * explicit path splitting the link); `provisional` — a tree/blob link with
   * neither, whose first segment is only a guess discovery must probe;
   * `none` — a repository link with no ref (the default branch applies).
   */
  refSource: RefSource;
}

function parseRepositoryInput(repository: string): GitHubSkillSourceResult<RawRepository> {
  if (typeof repository !== 'string' || repository.length === 0) {
    return failure('invalid-source', 'repository-invalid');
  }

  if (repository.includes('://') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(repository)) {
    let url: URL;
    try {
      url = new URL(repository);
    } catch {
      return failure('invalid-source', 'repository-invalid');
    }
    if (url.protocol !== 'https:') return failure('invalid-source', 'host-not-allowed');
    if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
      return failure('invalid-source', 'host-not-allowed');
    }
    if (url.username !== '' || url.password !== '') return failure('invalid-source', 'repository-invalid');
    // The URL parser drops an explicit default port (`:443`), so inspect the raw
    // authority too: D2 refuses any port, default included.
    const authority = rawAuthority(repository);
    if (url.port !== '' || (authority !== null && authority.includes(':'))) {
      return failure('invalid-source', 'repository-invalid');
    }

    const trimmed = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    if (trimmed === '') return failure('invalid-source', 'repository-invalid');
    const rawSegments = trimmed.split('/');
    const segments: string[] = [];
    for (const raw of rawSegments) {
      if (raw === '') return failure('invalid-source', 'repository-invalid');
      let decoded: string;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        return failure('invalid-source', 'locator-invalid');
      }
      if (decoded === '') return failure('invalid-source', 'repository-invalid');
      segments.push(decoded);
    }

    const owner = segments[0] ?? '';
    let repo = segments[1] ?? '';
    if (!isValidOwnerSegment(owner)) return failure('invalid-source', 'repository-invalid');
    if (repo.endsWith('.git')) repo = repo.slice(0, -4);
    if (!isValidRepoName(repo)) return failure('invalid-source', 'repository-invalid');

    if (segments.length === 2) {
      return { ok: true, value: { owner, repo, linkKind: 'repo', linkRefPath: null } };
    }
    const third = segments[2];
    if (third !== 'tree' && third !== 'blob') return failure('invalid-source', 'locator-invalid');
    if (segments.length === 3) return failure('invalid-source', 'locator-invalid');
    if (third === 'blob' && url.pathname.endsWith('/')) {
      return failure('invalid-source', 'locator-invalid');
    }
    const linkRefPath = segments.slice(3).join('/');
    if (linkRefPath === '' || hasControlChar(linkRefPath)) {
      return failure('invalid-source', 'locator-invalid');
    }
    return { ok: true, value: { owner, repo, linkKind: third, linkRefPath } };
  }

  const slugSegments = repository.split('/');
  if (slugSegments.length !== 2) return failure('invalid-source', 'repository-invalid');
  const owner = slugSegments[0] ?? '';
  const repo = slugSegments[1] ?? '';
  if (!isValidOwnerSegment(owner)) return failure('invalid-source', 'repository-invalid');
  if (!isValidRepoName(repo)) return failure('invalid-source', 'repository-invalid');
  return { ok: true, value: { owner, repo, linkKind: 'repo', linkRefPath: null } };
}

/**
 * Parses the repository string plus optional explicit `ref` and `path` into
 * the locator (owner, repo, requestedRef, path) and the extra facts discovery
 * needs. A `/blob/...` link must end in `SKILL.md`; its containing directory
 * becomes the path (`''` for a root SKILL.md link). A `/tree/<ref-and-path>`
 * or `/blob/<ref-and-path>/SKILL.md` link is split by an explicit ref (the
 * remainder must start with `ref/` or equal `ref`), else by an explicit path
 * (the remainder must end with `/<path>`, or the whole remainder is the ref
 * for the root path), else provisionally on the first segment — discovery
 * probes every split against the commits endpoint before trusting it.
 */
function parseLocatorDetails(input: {
  repository: string;
  ref?: string;
  path?: string;
}): GitHubSkillSourceResult<LocatorDetails> {
  let explicitRef: string | null = null;
  if (input.ref !== undefined) {
    explicitRef = normalizeRefInput(input.ref);
    if (explicitRef === null) return failure('invalid-source', 'ref-invalid');
  }
  let explicitPath: string | null = null;
  if (input.path !== undefined) {
    explicitPath = normalizePathInput(input.path);
    if (explicitPath === null) return failure('invalid-source', 'path-invalid');
  }

  const raw = parseRepositoryInput(input.repository);
  if (!raw.ok) return raw;
  const { owner, repo, linkKind, linkRefPath } = raw.value;

  if (linkKind === 'repo') {
    return {
      ok: true,
      value: {
        locator: { owner, repo, requestedRef: explicitRef, path: explicitPath },
        linkKind,
        linkRefPath: null,
        refSource: explicitRef === null ? 'none' : 'pinned',
      },
    };
  }

  if (linkRefPath === null) return failure('invalid-source', 'locator-invalid');
  let refPath: string;
  if (linkKind === 'blob') {
    if (linkRefPath === 'SKILL.md' || !linkRefPath.endsWith('/SKILL.md')) {
      return failure('invalid-source', 'locator-invalid');
    }
    refPath = linkRefPath.slice(0, -'/SKILL.md'.length);
  } else {
    refPath = linkRefPath;
  }
  if (refPath === '') return failure('invalid-source', 'locator-invalid');

  if (explicitRef !== null) {
    let rest: string;
    if (refPath === explicitRef) rest = '';
    else if (refPath.startsWith(`${explicitRef}/`)) rest = refPath.slice(explicitRef.length + 1);
    else return failure('invalid-source', 'ref-conflict');
    const linkPath = normalizePathInput(rest);
    if (linkPath === null) return failure('invalid-source', 'path-invalid');
    if (explicitPath !== null && explicitPath !== linkPath) {
      return failure('invalid-source', 'path-conflict');
    }
    return {
      ok: true,
      value: {
        locator: { owner, repo, requestedRef: explicitRef, path: linkPath },
        linkKind,
        linkRefPath: refPath,
        refSource: 'pinned',
      },
    };
  }

  if (explicitPath !== null) {
    let derivedRef: string;
    if (explicitPath === '') {
      derivedRef = refPath;
    } else {
      const suffix = `/${explicitPath}`;
      if (!refPath.endsWith(suffix)) return failure('invalid-source', 'path-conflict');
      derivedRef = refPath.slice(0, -suffix.length);
      if (derivedRef === '') return failure('invalid-source', 'path-conflict');
    }
    const normalizedRef = normalizeRefInput(derivedRef);
    if (normalizedRef === null) return failure('invalid-source', 'ref-invalid');
    return {
      ok: true,
      value: {
        locator: { owner, repo, requestedRef: normalizedRef, path: explicitPath },
        linkKind,
        linkRefPath: refPath,
        refSource: 'pinned',
      },
    };
  }

  const slash = refPath.indexOf('/');
  const provisionalRef = slash === -1 ? refPath : refPath.slice(0, slash);
  const provisionalPathRaw = slash === -1 ? '' : refPath.slice(slash + 1);
  const normalizedRef = normalizeRefInput(provisionalRef);
  if (normalizedRef === null) return failure('invalid-source', 'ref-invalid');
  const normalizedPath = normalizePathInput(provisionalPathRaw);
  if (normalizedPath === null) return failure('invalid-source', 'path-invalid');
  return {
    ok: true,
    value: {
      locator: { owner, repo, requestedRef: normalizedRef, path: normalizedPath },
      linkKind,
      linkRefPath: refPath,
      refSource: 'provisional',
    },
  };
}

/**
 * Parses `input.repository` — `owner/repo`, `https://github.com/owner/repo`
 * (optional `.git` and trailing slash), a `/tree/<ref-and-path>` link or a
 * `/blob/<ref-and-path>/SKILL.md` link — together with optional explicit
 * `ref` and `path`. Pure: no network and no probing. A link's ref/path split
 * without an explicit `ref` is provisional (its first segment is reported as
 * `requestedRef`); `discoverGitHubSkill` probes the splits before using it.
 * Explicit inputs are validated and normalized; a disagreement with the link
 * is `invalid-source` `ref-conflict` or `path-conflict`.
 */
export function parseSkillGitHubLocator(input: {
  repository: string;
  ref?: string;
  path?: string;
}): GitHubSkillSourceResult<ParsedGitHubLocator> {
  const details = parseLocatorDetails(input);
  if (!details.ok) return details;
  return { ok: true, value: details.value.locator };
}

// ---------------------------------------------------------------------------
// HTTP client: one wrapper for every GitHub API request
// ---------------------------------------------------------------------------

type NotFoundReason = 'repository-not-found' | 'ref-not-found' | 'path-not-found';

interface GitHubJsonOptions {
  /**
   * On a commit endpoint, read GitHub's 422 `No commit found for SHA: …`
   * refusal as the endpoint's not-found reason: an unknown ref comes back as
   * 404 or as this 422 depending on the ref's shape, and both mean "no such
   * commit". Every other 422 stays `source-refused-422`.
   */
  unknownCommit?: boolean;
}

interface GitHubClient {
  readonly limits: GitHubSkillLimits;
  getJson(
    path: string,
    notFound: NotFoundReason,
    options?: GitHubJsonOptions,
  ): Promise<GitHubSkillSourceResult<unknown>>;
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
    // The body is deliberately unread on a redirect; a failed cancel leaves nothing to clean up.
  }
}

/**
 * Resolves a redirect `Location` against the current URL and accepts it only
 * when it stays on `https://api.github.com` with no credentials and no port.
 * Anything else (another scheme, host, port or userinfo) returns null and the
 * caller refuses the hop without fetching it.
 */
function resolveRedirect(currentUrl: string, location: string): string | null {
  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    return null;
  }
  if (next.protocol !== 'https:') return null;
  if (next.hostname !== 'api.github.com') return null;
  if (next.username !== '' || next.password !== '') return null;
  if (next.port !== '') return null;
  if (next.origin !== GITHUB_SKILL_API_ORIGIN) return null;
  next.hash = '';
  return next.href;
}

/**
 * Whether a 403/429 response is a GitHub rate-limit refusal: `429` always is,
 * `403` is when `x-ratelimit-remaining: 0` or the body names a rate limit
 * (primary or secondary).
 */
function isRateLimited(response: Response, bodyText: string): boolean {
  if (response.headers.get('x-ratelimit-remaining') === '0') return true;
  return /rate[\s-]?limit/i.test(bodyText);
}

/**
 * Whether a 422 body is GitHub's unknown-commit refusal:
 * `{"message":"No commit found for SHA: <ref>"}`. Commit endpoints answer an
 * unknown ref this way (a ref containing slashes reaches them as one path
 * segment), so probing reads it as "not this split"; no other 422 body
 * matches and those stay `source-refused-422`.
 */
function isMissingCommitBody(bodyText: string): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return false;
  }
  if (!isRecord(payload) || typeof payload.message !== 'string') return false;
  return payload.message.startsWith('No commit found for SHA:');
}

/**
 * Builds the single HTTP wrapper for one discovery/fetch call. Every request
 * is a GET with the fixed anonymous headers and `redirect: 'manual'`; at most
 * three redirect hops are followed by hand and only within
 * `https://api.github.com`; a redirect to any other destination or without a
 * `Location` is `invalid-source` `unsafe-redirect`. Each hop is a counted
 * request with its own
 * AbortController linked to the caller's signal and a timer of
 * `min(timeoutMs, remaining totalDeadlineMs)`. Bodies are read only through
 * `readCapped`; a partial body is refused as `response-too-large`, never
 * parsed. Status mapping: 404 → the endpoint's not-found reason; on a commit
 * endpoint a 422 whose JSON message is `No commit found for SHA: …` → that
 * same not-found reason; 403/429 rate limit → `limit-exceeded` `rate-limited`,
 * other 4xx → `source-refused-<status>`, 5xx / network failure / caller abort
 * → `source-unavailable`, and our own timeout → `limit-exceeded` `timeout`.
 */
function createClient(context?: GitHubSkillContext): GitHubClient {
  const limits: GitHubSkillLimits = { ...GITHUB_SKILL_LIMITS };
  Object.assign(limits, context?.limits);
  const fetchImpl: GitHubFetch = context?.fetchImpl ?? safeFetch;
  const now = context?.now ?? Date.now;
  const externalSignal = context?.signal;
  const startedAt = now();
  let requestCount = 0;

  async function send(
    url: string,
    notFound: NotFoundReason,
    options?: GitHubJsonOptions,
  ): Promise<GitHubSkillSourceResult<unknown>> {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const remainingMs = limits.totalDeadlineMs - (now() - startedAt);
      if (remainingMs <= 0) return failure('limit-exceeded', 'timeout');
      if (externalSignal?.aborted === true) return failure('invalid-source', 'source-unavailable');

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(currentUrl);
      } catch {
        return failure('invalid-source', 'host-not-allowed');
      }
      if (parsedUrl.origin !== GITHUB_SKILL_API_ORIGIN) return failure('invalid-source', 'host-not-allowed');

      if (requestCount >= limits.maxRequests) return failure('limit-exceeded', 'too-many-requests');
      requestCount += 1;

      const controller = new AbortController();
      let timedOut = false;
      const timeoutMs = Math.max(1, Math.min(limits.timeoutMs, remainingMs));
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
            headers: { ...GITHUB_REQUEST_HEADERS },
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
          const next = resolveRedirect(currentUrl, location);
          if (next === null) return failure('invalid-source', 'unsafe-redirect');
          if (hop === MAX_REDIRECT_HOPS) return failure('invalid-source', 'too-many-redirects');
          currentUrl = next;
          continue;
        }

        let read: { bytes: Uint8Array; whole: boolean };
        try {
          read = await readCapped(response, limits.responseBytes);
        } catch {
          if (timedOut) return failure('limit-exceeded', 'timeout');
          return failure('invalid-source', 'source-unavailable');
        }
        if (!read.whole) return failure('limit-exceeded', 'response-too-large');

        if (response.status === 200) {
          const text = decodeUtf8Strict(read.bytes);
          if (text === null) return failure('invalid-source', 'source-malformed');
          let payload: unknown;
          try {
            payload = JSON.parse(text);
          } catch {
            return failure('invalid-source', 'source-malformed');
          }
          return { ok: true, value: payload };
        }

        const status = response.status;
        const message = decodeTextLenient(read.bytes);
        if (status === 404) return failure('invalid-source', notFound);
        if (status === 403 || status === 429) {
          if (status === 429 || isRateLimited(response, message)) {
            return failure('limit-exceeded', 'rate-limited');
          }
          return failure('invalid-source', `source-refused-${status}`);
        }
        if (status === 422 && options?.unknownCommit === true && isMissingCommitBody(message)) {
          return failure('invalid-source', notFound);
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

  return {
    limits,
    getJson: (path, notFound, options) => send(`${GITHUB_SKILL_API_ORIGIN}${path}`, notFound, options),
  };
}

// ---------------------------------------------------------------------------
// Endpoint readers
// ---------------------------------------------------------------------------

interface TreeListingEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  /** Blob byte size from the listing; null for non-blobs and blobs whose listing omitted it. */
  size: number | null;
}

/**
 * `GET /repos/{owner}/{repo}/commits/{ref}` → the full 40-hex lowercase commit
 * SHA. A 404, or a 422 whose JSON message is `No commit found for SHA: …` for
 * an unknown ref, is `invalid-source` `ref-not-found`; every other 422 stays
 * `source-refused-422`. A missing or non-40-hex `sha` is `invalid-source`
 * `source-malformed`. The ref is percent-encoded, so a ref containing `/`
 * arrives as one path segment (`feature%2Fx`).
 */
async function getCommitSha(
  client: GitHubClient,
  owner: string,
  repo: string,
  ref: string,
): Promise<GitHubSkillSourceResult<string>> {
  const response = await client.getJson(
    `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
    'ref-not-found',
    { unknownCommit: true },
  );
  if (!response.ok) return response;
  if (!isRecord(response.value)) return failure('invalid-source', 'source-malformed');
  const sha = response.value.sha;
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
    return failure('invalid-source', 'source-malformed');
  }
  return { ok: true, value: sha };
}

/**
 * `GET /repos/{owner}/{repo}/git/commits/{sha}` → the commit's root tree SHA.
 * A 404, or a 422 whose JSON message is `No commit found for SHA: …`, is
 * `invalid-source` `ref-not-found`. The response `sha` must echo the requested
 * commit or the result is `digest-mismatch` `commit-sha-mismatch`; a missing
 * or non-40-hex `tree.sha` is `invalid-source` `source-malformed`.
 */
async function getCommitTreeSha(
  client: GitHubClient,
  owner: string,
  repo: string,
  sha: string,
): Promise<GitHubSkillSourceResult<string>> {
  const response = await client.getJson(
    `/repos/${owner}/${repo}/git/commits/${sha}`,
    'ref-not-found',
    { unknownCommit: true },
  );
  if (!response.ok) return response;
  if (!isRecord(response.value)) return failure('invalid-source', 'source-malformed');
  const doc = response.value;
  if (typeof doc.sha !== 'string') return failure('invalid-source', 'source-malformed');
  if (doc.sha !== sha) return failure('digest-mismatch', 'commit-sha-mismatch');
  const tree = doc.tree;
  if (!isRecord(tree) || typeof tree.sha !== 'string' || !SHA_PATTERN.test(tree.sha)) {
    return failure('invalid-source', 'source-malformed');
  }
  return { ok: true, value: tree.sha };
}

/**
 * `GET /repos/{owner}/{repo}/git/trees/{treeSha}` (with `?recursive=1` when
 * `recursive`) → its entries. Refuses with `digest-mismatch`
 * `tree-sha-mismatch` when the response `sha` does not echo the requested
 * tree, `limit-exceeded` `tree-truncated` when GitHub marks the listing
 * `truncated: true` (a partial listing is never used), and `limit-exceeded`
 * `too-many-entries` when the listing exceeds `maxTreeEntries`.
 */
async function listTree(
  client: GitHubClient,
  owner: string,
  repo: string,
  treeSha: string,
  recursive: boolean,
): Promise<GitHubSkillSourceResult<TreeListingEntry[]>> {
  const query = recursive ? '?recursive=1' : '';
  const response = await client.getJson(`/repos/${owner}/${repo}/git/trees/${treeSha}${query}`, 'path-not-found');
  if (!response.ok) return response;
  if (!isRecord(response.value)) return failure('invalid-source', 'source-malformed');
  const doc = response.value;
  if (typeof doc.sha !== 'string') return failure('invalid-source', 'source-malformed');
  if (doc.sha !== treeSha) return failure('digest-mismatch', 'tree-sha-mismatch');
  if (doc.truncated !== undefined && typeof doc.truncated !== 'boolean') {
    return failure('invalid-source', 'source-malformed');
  }
  if (doc.truncated === true) return failure('limit-exceeded', 'tree-truncated');
  if (!Array.isArray(doc.tree)) return failure('invalid-source', 'source-malformed');
  if (doc.tree.length > client.limits.maxTreeEntries) {
    return failure('limit-exceeded', 'too-many-entries');
  }
  const entries: TreeListingEntry[] = [];
  for (const item of doc.tree) {
    if (!isRecord(item)) return failure('invalid-source', 'source-malformed');
    if (typeof item.path !== 'string' || item.path.length === 0) {
      return failure('invalid-source', 'source-malformed');
    }
    if (typeof item.mode !== 'string') return failure('invalid-source', 'source-malformed');
    if (typeof item.type !== 'string') return failure('invalid-source', 'source-malformed');
    if (typeof item.sha !== 'string' || !SHA_PATTERN.test(item.sha)) {
      return failure('invalid-source', 'source-malformed');
    }
    let size: number | null = null;
    if (item.size !== undefined) {
      if (typeof item.size !== 'number' || !Number.isInteger(item.size) || item.size < 0) {
        return failure('invalid-source', 'source-malformed');
      }
      size = item.size;
    } else if (item.type === 'blob') {
      return failure('invalid-source', 'source-malformed');
    }
    entries.push({ path: item.path, mode: item.mode, type: item.type, sha: item.sha, size });
  }
  return { ok: true, value: entries };
}

/**
 * Strict standard-base64 decode: line breaks are ignored (GitHub wraps blob
 * content), every other character must be in the alphabet, the length must be
 * a multiple of four and `=` may only pad the end. Returns null otherwise.
 */
function decodeBase64Strict(content: string): Uint8Array | null {
  const compact = content.replace(/[\r\n]+/g, '');
  if (compact.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return null;
  const buffer = Buffer.from(compact, 'base64');
  return new Uint8Array(buffer);
}

/** The git blob object id: SHA-1 of `blob <byte length>\0<bytes>`, lowercase hex. */
function gitBlobSha1(bytes: Uint8Array): string {
  const hash = createHash('sha1');
  hash.update(`blob ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest('hex');
}

/**
 * `GET /repos/{owner}/{repo}/git/blobs/{blobSha}` → decoded bytes. The
 * response `sha` must equal the requested blob, `encoding` must be `base64`
 * and `content` a strict base64 string, else `invalid-source`
 * `source-malformed`; the decoded bytes' git blob SHA-1 must equal the
 * requested blob or the result is `digest-mismatch` `blob-sha-mismatch`.
 *
 * Two decoded-length guards run before the SHA-1, in this order:
 * `maxDecodedBytes` refuses bytes over a per-file ceiling with
 * `limit-exceeded` `file-too-large` (so a lying listing cannot smuggle an
 * oversized payload), and `expectedSize` refuses a decoded length that
 * differs from the listed byte size with `invalid-source` `source-malformed`.
 */
async function fetchBlobBytes(
  client: GitHubClient,
  owner: string,
  repo: string,
  expectedSha: string,
  expectedSize: number | null,
  maxDecodedBytes: number | null,
): Promise<GitHubSkillSourceResult<Uint8Array>> {
  const response = await client.getJson(`/repos/${owner}/${repo}/git/blobs/${expectedSha}`, 'path-not-found');
  if (!response.ok) return response;
  if (!isRecord(response.value)) return failure('invalid-source', 'source-malformed');
  const doc = response.value;
  if (typeof doc.sha !== 'string') return failure('invalid-source', 'source-malformed');
  if (doc.sha !== expectedSha) return failure('digest-mismatch', 'blob-sha-mismatch');
  if (doc.encoding !== 'base64') return failure('invalid-source', 'source-malformed');
  if (typeof doc.content !== 'string') return failure('invalid-source', 'source-malformed');
  const bytes = decodeBase64Strict(doc.content);
  if (bytes === null) return failure('invalid-source', 'source-malformed');
  if (maxDecodedBytes !== null && bytes.length > maxDecodedBytes) {
    return failure('limit-exceeded', 'file-too-large');
  }
  if (expectedSize !== null && bytes.length !== expectedSize) {
    return failure('invalid-source', 'source-malformed');
  }
  if (gitBlobSha1(bytes) !== expectedSha) return failure('digest-mismatch', 'blob-sha-mismatch');
  return { ok: true, value: bytes };
}

/**
 * Whether `bytes` are an unresolved Git LFS pointer: the first line is exactly
 * `version https://git-lfs.github.com/spec/v1` and the pointer carries both an
 * `oid sha256:<64 hex>` line and a `size <digits>` line. Such a file is a
 * pointer to content the repository did not include, never the file itself.
 */
function isLfsPointer(bytes: Uint8Array): boolean {
  const headerLength = LFS_POINTER_HEADER.length;
  if (bytes.length <= headerLength) return false;
  for (let index = 0; index < headerLength; index += 1) {
    if (bytes[index] !== LFS_POINTER_HEADER.charCodeAt(index)) return false;
  }
  const next = bytes[headerLength];
  if (next !== 0x0a && next !== 0x0d) return false;
  const head = bytes.subarray(0, Math.min(bytes.length, 4096));
  const text = new TextDecoder('utf-8').decode(head);
  const lines = text.split(/\r?\n/);
  if (lines[0] !== LFS_POINTER_HEADER) return false;
  let hasOid = false;
  let hasSize = false;
  for (const line of lines.slice(1)) {
    if (/^oid sha256:[0-9a-f]{64}$/.test(line)) hasOid = true;
    else if (/^size [0-9]+$/.test(line)) hasSize = true;
  }
  return hasOid && hasSize;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

interface ProbedLinkRef {
  ref: string;
  path: string;
  sha: string;
}

/**
 * Resolves the ambiguous `ref/path` split of a `/tree/` or `/blob/` link by
 * probing the commits endpoint for every split of `linkRefPath`, longest
 * prefix first. Exactly one prefix that resolves to a commit wins (and its
 * SHA is reused, so the commit is not fetched twice); zero resolved prefixes
 * is `invalid-source` `ref-not-found`; two or more are `invalid-source`
 * `ambiguous-ref` — the adapter never guesses which prefix is the ref. A
 * probe answer other than a not-found refusal (404, or the commit endpoint's
 * 422 `No commit found for SHA: …`) aborts the probe.
 */
async function probeLinkRef(
  client: GitHubClient,
  owner: string,
  repo: string,
  linkRefPath: string,
): Promise<GitHubSkillSourceResult<ProbedLinkRef>> {
  const segments = linkRefPath.split('/');
  let match: ProbedLinkRef | null = null;
  for (let length = segments.length; length >= 1; length -= 1) {
    const prefix = segments.slice(0, length).join('/');
    const rest = segments.slice(length).join('/');
    const commit = await getCommitSha(client, owner, repo, prefix);
    if (!commit.ok) {
      if (commit.code === 'invalid-source' && commit.reason === 'ref-not-found') continue;
      return commit;
    }
    if (match !== null) return failure('invalid-source', 'ambiguous-ref');
    const normalizedRef = normalizeRefInput(prefix);
    if (normalizedRef === null) return failure('invalid-source', 'ref-invalid');
    const normalizedPath = normalizePathInput(rest);
    if (normalizedPath === null) return failure('invalid-source', 'path-invalid');
    match = { ref: normalizedRef, path: normalizedPath, sha: commit.value };
  }
  if (match === null) return failure('invalid-source', 'ref-not-found');
  return { ok: true, value: match };
}

/**
 * `GET /repos/{owner}/{repo}` → the repository's `default_branch`, used only
 * when the caller gave no ref. A 404 is `invalid-source`
 * `repository-not-found`; a missing or non-ref `default_branch` is
 * `invalid-source` `source-malformed`.
 */
async function resolveDefaultBranch(
  client: GitHubClient,
  owner: string,
  repo: string,
): Promise<GitHubSkillSourceResult<string>> {
  const response = await client.getJson(`/repos/${owner}/${repo}`, 'repository-not-found');
  if (!response.ok) return response;
  if (!isRecord(response.value)) return failure('invalid-source', 'source-malformed');
  const branch = normalizeRefInput(response.value.default_branch);
  if (branch === null) return failure('invalid-source', 'source-malformed');
  return { ok: true, value: branch };
}

/**
 * Lists candidate package roots for a GitHub repository and returns the pinned
 * commit they were read at, without fetching the packages themselves.
 *
 * Steps: parse the locator; resolve the ref (explicit or link ref, probing
 * every split of an ambiguous `/tree/` or `/blob/` link, or the repository's
 * `default_branch` when none was given) to a full commit SHA; read the
 * commit's root tree; list it recursively (refusing a truncated listing or
 * one over `maxTreeEntries`); collect every regular-file `SKILL.md`
 * (`mode` `100644`/`100755`, `type: 'blob'` — trees, symlinks and submodules
 * are ignored) as candidate root = its directory; filter to the locator's
 * path when one was given (`missing-skill-md` when that leaves none); sort by
 * path. The Library lists folders from this tree alone, bounding the stored
 * choices separately from the manifest fetch budget. Registries need declared
 * names, so refuse more than `maxCandidates` and fetch each candidate's
 * SKILL.md blob, verify its base64, listed size and git blob SHA-1, and parse
 * it with `parseSkillManifest`. A candidate the listing already reports over
 * `SKILL_MD_MAX_BYTES` is not fetched: it is reported with `name: null` and
 * `reason: 'skill-md-too-large'`, so one oversized manifest cannot starve the
 * valid siblings behind the transport body cap. A parser refusal keeps the
 * candidate with `name: null` and the parser's `reason`; a malformed or
 * mismatched blob fails the whole call. No other blob is fetched and the
 * selected tree is not snapshotted here.
 */
export async function discoverGitHubSkill(
  input: { repository: string; ref?: string; path?: string; foldersOnly?: boolean },
  context?: GitHubSkillContext,
): Promise<GitHubSkillSourceResult<GitHubSkillDiscovery>> {
  const details = parseLocatorDetails(input);
  if (!details.ok) return details;
  const { locator, linkKind, linkRefPath, refSource } = details.value;
  const { owner, repo } = locator;
  const client = createClient(context);

  let requestedRef = locator.requestedRef;
  let pathFilter = locator.path;
  let ref: string;
  let sha: string | null = null;

  if (linkKind !== 'repo' && refSource === 'provisional' && linkRefPath !== null) {
    const probed = await probeLinkRef(client, owner, repo, linkRefPath);
    if (!probed.ok) return probed;
    ref = probed.value.ref;
    requestedRef = probed.value.ref;
    pathFilter = probed.value.path;
    sha = probed.value.sha;
  } else if (requestedRef !== null) {
    ref = requestedRef;
  } else {
    const branch = await resolveDefaultBranch(client, owner, repo);
    if (!branch.ok) return branch;
    ref = branch.value;
    requestedRef = null;
  }

  if (sha === null) {
    const commit = await getCommitSha(client, owner, repo, ref);
    if (!commit.ok) return commit;
    sha = commit.value;
  }

  const treeSha = await getCommitTreeSha(client, owner, repo, sha);
  if (!treeSha.ok) return treeSha;

  const listing = await listTree(client, owner, repo, treeSha.value, true);
  if (!listing.ok) return listing;

  const candidateEntries = new Map<string, TreeListingEntry>();
  for (const entry of listing.value) {
    if (entry.type !== 'blob') continue;
    if (entry.mode !== '100644' && entry.mode !== '100755') continue;
    let root: string;
    if (entry.path === 'SKILL.md') root = '';
    else if (entry.path.endsWith('/SKILL.md')) root = entry.path.slice(0, -'/SKILL.md'.length);
    else continue;
    if (pathFilter !== null && root !== pathFilter) continue;
    if (input.foldersOnly && normalizePathInput(root) !== root) continue;
    candidateEntries.set(root, entry);
  }
  if (candidateEntries.size === 0) return failure('missing-skill-md', 'skill-md-missing');

  const limit = input.foldersOnly ? MAX_FOLDER_CHOICES : client.limits.maxCandidates;
  if (candidateEntries.size > limit) return failure('limit-exceeded', 'too-many-candidates');

  const candidates: GitHubSkillCandidate[] = [];
  for (const root of [...candidateEntries.keys()].sort(compareUtf8)) {
    if (input.foldersOnly) {
      candidates.push({ path: root, name: root.split('/').at(-1) || repo, reason: null });
      continue;
    }
    const entry = candidateEntries.get(root);
    if (entry === undefined) continue;
    if (entry.size !== null && entry.size > SKILL_MD_MAX_BYTES) {
      candidates.push({ path: root, name: null, reason: 'skill-md-too-large' });
      continue;
    }
    const blob = await fetchBlobBytes(client, owner, repo, entry.sha, entry.size, null);
    if (!blob.ok) return blob;
    const parsed = parseSkillManifest({ rootName: null, bytes: blob.value });
    if (parsed.ok) {
      candidates.push({ path: root, name: parsed.manifest.metadata.name, reason: null });
    } else {
      candidates.push({ path: root, name: null, reason: parsed.reason });
    }
  }

  return {
    ok: true,
    value: {
      repository: { owner, repo },
      requestedRef,
      ref,
      sha,
      candidates,
    },
  };
}

// ---------------------------------------------------------------------------
// Pinned fetch
// ---------------------------------------------------------------------------

/**
 * Fetches one skill package from a GitHub repository, pinned to `input.sha`:
 * a full 40-lowercase-hex commit SHA (else `invalid-source` `sha-invalid`).
 * `input.repository` accepts only `owner/repo` or the repository HTTPS URL
 * forms — tree/blob links are refused as `locator-invalid` — and `input.path`
 * is the selected directory normalized like a locator path (`''` = root).
 *
 * The commit's root tree is walked one segment at a time with non-recursive
 * tree listings until the selected directory's tree is reached
 * (`path-not-found` when a segment is absent), and only that tree is listed
 * recursively. Every entry is inspected before any blob is fetched: submodules
 * (`entry-submodule`), symlinks (`entry-symlink`), unknown modes
 * (`entry-mode`) and unknown types (`entry-type`) are refused; only regular
 * blobs with modes `100644`/`100755` proceed. Count, single-file and total
 * caps are checked against the listing. Each blob is fetched, strict
 * base64-decoded and checked against its listed byte size, the git blob SHA-1
 * and the per-file cap (`file-too-large` from the decoded length, so a lying
 * listing cannot smuggle an oversized payload); an unresolved LFS pointer is
 * `entry-lfs-pointer`, and the decoded running total is re-checked before
 * each entry is kept (`limit-exceeded` `total`). The sorted entries are
 * validated with `validateSkillTree` and their root `SKILL.md` parsed with
 * `parseSkillManifest`, whose physical folder name is the last segment of
 * `path` for a non-root selection (`null` at the repository root) while the
 * returned `path` keeps the full selected directory; a refusal from either is
 * returned unchanged. A branch
 * that moved since discovery cannot change the result: no branch, tag or
 * repository endpoint is requested here.
 */
export async function fetchGitHubSkill(
  input: { repository: string; sha: string; path: string },
  context?: GitHubSkillContext,
): Promise<GitHubSkillSourceResult<FetchedGitHubSkill>> {
  if (typeof input.sha !== 'string' || !SHA_PATTERN.test(input.sha)) {
    return failure('invalid-source', 'sha-invalid');
  }

  const details = parseLocatorDetails({ repository: input.repository });
  if (!details.ok) return details;
  if (details.value.linkKind !== 'repo') return failure('invalid-source', 'locator-invalid');
  const { owner, repo } = details.value.locator;
  const path = normalizePathInput(input.path);
  if (path === null) return failure('invalid-source', 'path-invalid');

  const client = createClient(context);
  const rootTree = await getCommitTreeSha(client, owner, repo, input.sha);
  if (!rootTree.ok) return rootTree;

  let currentTreeSha = rootTree.value;
  const segments = path === '' ? [] : path.split('/');
  for (const segment of segments) {
    const listing = await listTree(client, owner, repo, currentTreeSha, false);
    if (!listing.ok) return listing;
    const matches = listing.value.filter((entry) => entry.path === segment);
    if (matches.length > 1) return failure('invalid-source', 'source-malformed');
    const match = matches[0];
    if (match === undefined || match.type !== 'tree') {
      return failure('invalid-source', 'path-not-found');
    }
    currentTreeSha = match.sha;
  }

  const listing = await listTree(client, owner, repo, currentTreeSha, true);
  if (!listing.ok) return listing;

  const files: Array<{ path: string; sha: string; size: number; executable: boolean }> = [];
  let listedTotal = 0;
  for (const entry of listing.value) {
    if (entry.type === 'tree') continue;
    if (entry.type === 'commit') return failure('unsupported-entry', 'entry-submodule');
    if (entry.mode === '120000') return failure('unsupported-entry', 'entry-symlink');
    if (entry.type !== 'blob') return failure('unsupported-entry', 'entry-type');
    let executable: boolean;
    if (entry.mode === '100644') executable = false;
    else if (entry.mode === '100755') executable = true;
    else return failure('unsupported-entry', 'entry-mode');
    const size = entry.size;
    if (size === null) return failure('invalid-source', 'source-malformed');
    if (files.length + 1 > SKILL_TREE_MAX_FILES) return failure('limit-exceeded', 'too-many-files');
    if (size > SKILL_TREE_MAX_FILE_BYTES) return failure('limit-exceeded', 'file-too-large');
    listedTotal += size;
    if (listedTotal > SKILL_TREE_MAX_TOTAL_BYTES) return failure('limit-exceeded', 'total');
    files.push({ path: entry.path, sha: entry.sha, size, executable });
  }

  files.sort((a, b) => compareUtf8(a.path, b.path));

  const entries: SkillTreeEntry[] = [];
  let decodedTotal = 0;
  for (const file of files) {
    const blob = await fetchBlobBytes(client, owner, repo, file.sha, file.size, SKILL_TREE_MAX_FILE_BYTES);
    if (!blob.ok) return blob;
    const bytes = blob.value;
    if (isLfsPointer(bytes)) return failure('unsupported-entry', 'entry-lfs-pointer');
    decodedTotal += bytes.length;
    if (decodedTotal > SKILL_TREE_MAX_TOTAL_BYTES) return failure('limit-exceeded', 'total');
    entries.push({ path: file.path, type: 'file', bytes, executable: file.executable });
  }

  const validated = validateSkillTree(entries);
  if (!validated.ok) return failure(validated.code, validated.reason);

  const skillMd = entries.find((entry) => entry.path === 'SKILL.md');
  if (skillMd === undefined || skillMd.bytes === undefined) {
    return failure('missing-skill-md', 'skill-md-missing');
  }
  const rootName = path === '' ? null : path.slice(path.lastIndexOf('/') + 1);
  const parsed = parseSkillManifest({ rootName, bytes: skillMd.bytes });
  if (!parsed.ok) return failure(parsed.code, parsed.reason);

  return {
    ok: true,
    value: {
      repository: { owner, repo },
      sha: input.sha,
      path,
      entries,
      manifest: validated.manifest,
      digest: validated.manifest.digest,
      skill: parsed.manifest,
    },
  };
}
