// ---------------------------------------------------------------------------
// skills.sh Agent Skill source resolver (#1910, milestone 17 "Install and
// reuse Agent Skills across Knowledge agents", Phase 2 "Source adapters").
//
// Translates a skills.sh listing locator, or a GitHub repository plus skill
// name, into the GitHub source adapter (#1909). This module is pure: it
// parses the locator, delegates discovery and the pinned fetch to
// ./skill-github.js and never calls the network itself. No request is ever
// sent to the listing host — `skills.sh` and `www.skills.sh` are only
// recognised as locator hosts and retained as supplied; every byte comes from
// the pinned GitHub tree through the GitHub adapter's own transport
// (api.github.com only).
//
// Matching is by the SKILL.md declared name, never by folder name and never
// by position: a slug that names no package is `invalid-source`
// `skill-not-found`, a slug that names more than one folder returns
// `status: 'choices'` with every matching candidate and no package fetch, and
// the commit is resolved exactly once during discovery and reused for the
// fetch so a moving branch cannot change the tree.
// ---------------------------------------------------------------------------

import {
  GITHUB_SKILL_LIMITS,
  discoverGitHubSkill,
  fetchGitHubSkill,
  parseSkillGitHubLocator,
  type GitHubSkillCandidate,
  type GitHubSkillContext,
  type GitHubSkillFailure,
  type GitHubSkillSourceResult,
} from './skill-github.js';
import { isValidSkillName, type ParsedSkillManifest } from './skill-manifest.js';
import type { SkillTreeEntry, SkillTreeManifest } from './skill-tree.js';

/** The two hosts a listing URL may name — an exact match, never a subdomain, suffix or trailing dot. */
const SKILLS_SH_HOSTS: ReadonlySet<string> = new Set(['skills.sh', 'www.skills.sh']);

/** GitHub owner rule copied verbatim from skill-github.ts: alphanumeric first, then `[A-Za-z0-9._-]`, 1–100 chars. */
const OWNER_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

/** GitHub repository rule copied verbatim from skill-github.ts: 1–100 of `[A-Za-z0-9._-]`, dot-prefixed names allowed. */
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** A locator parsed from a skills.sh listing URL or a repository plus skill slug. */
export interface ParsedSkillsShLocator {
  /** The listing URL as supplied (after host/shape validation), or null when only repository+skill were given. */
  listingUrl: string | null;
  /** Canonical owner/repo as typed (case preserved). */
  owner: string;
  repo: string;
  /** The skill slug: the third path segment of the listing URL, or the explicit `skill` input. */
  skill: string;
}

/** One skill resolved from a skills.sh locator to a single pinned GitHub tree. */
export interface ResolvedSkillsShSkill {
  /** The listing URL retained verbatim as supplied, or null when only repository+skill were given. */
  listingUrl: string | null;
  repository: { owner: string; repo: string };
  /** The commit the resolver pinned once in discovery; fetch used this exact sha. */
  sha: string;
  requestedRef: string | null;
  ref: string;
  /** Selected package root (`''` for the repository root). */
  path: string;
  skillSlug: string;
  /** SKILL.md declared name, exact match for the slug. */
  name: string;
  entries: SkillTreeEntry[];
  manifest: SkillTreeManifest;
  digest: string;
  skill: ParsedSkillManifest;
}

/**
 * The resolver's answer: one resolved package, or every candidate root whose
 * SKILL.md declared name matches the slug when there is more than one and the
 * caller must choose. The choices branch carries no package bytes.
 */
export type SkillsShResolution =
  | { status: 'resolved'; value: ResolvedSkillsShSkill }
  | {
      status: 'choices';
      listingUrl: string | null;
      repository: { owner: string; repo: string };
      sha: string;
      requestedRef: string | null;
      ref: string;
      skillSlug: string;
      candidates: GitHubSkillCandidate[];
    };

/** Result of `resolveSkillsShSkill`: a resolution or the unchanged `GitHubSkillFailure` shape. */
export type SkillsShResolveResult = { ok: true; value: SkillsShResolution } | GitHubSkillFailure;

function failure(code: GitHubSkillFailure['code'], reason: string): GitHubSkillFailure {
  return { ok: false, code, reason };
}

/** C0, DEL and C1 controls — never legal in a locator segment or ref. */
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

/** Whether every UTF-16 code unit is part of a valid pair; a lone surrogate cannot be percent-encoded safely. */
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

/** Validates the owner segment: `[A-Za-z0-9]` first, then up to 99 of `[A-Za-z0-9._-]`, and never `.` or `..`. */
function isValidOwnerSegment(value: string): boolean {
  if (value === '.' || value === '..') return false;
  return OWNER_SEGMENT_PATTERN.test(value);
}

/** Validates the repository name: 1–100 characters of `[A-Za-z0-9._-]`, never `.` or `..`; case is preserved. */
function isValidRepoName(value: string): boolean {
  if (value === '.' || value === '..') return false;
  return REPO_NAME_PATTERN.test(value);
}

/**
 * The raw path text of a URL (`/...` before any `?` or `#`), read from the
 * input string before the URL parser can collapse `.`/`..` segments. Mirrors
 * the WHATWG special-scheme rules the URL parser uses: the text must start
 * with the `https://` scheme (matched case-insensitively, as URL schemes
 * are), so a `://` inside a query or fragment can never be mistaken for the
 * authority; leading `/` and `\` after the scheme are skipped, the authority
 * ends at the first `/`, `\`, `?` or `#` (so a backslash after the host keeps
 * the following `@evil.com` in the path instead of reading past it), and
 * backslashes inside the path act as `/`. Returns `''` when the text lacks
 * that prefix or has no path.
 */
function rawPathOf(urlText: string): string {
  if (urlText.slice(0, 8).toLowerCase() !== 'https://') return '';
  let authorityStart = 8;
  while (authorityStart < urlText.length) {
    const char = urlText[authorityStart];
    if (char !== '/' && char !== '\\') break;
    authorityStart += 1;
  }
  let authorityEnd = urlText.length;
  for (const delimiter of ['/', '\\', '?', '#']) {
    const found = urlText.indexOf(delimiter, authorityStart);
    if (found !== -1 && found < authorityEnd) authorityEnd = found;
  }
  const afterAuthority = urlText.slice(authorityEnd);
  let pathEnd = afterAuthority.length;
  for (const delimiter of ['?', '#']) {
    const found = afterAuthority.indexOf(delimiter);
    if (found !== -1 && found < pathEnd) pathEnd = found;
  }
  return afterAuthority.slice(0, pathEnd).replace(/\\/g, '/');
}

/**
 * Splits the raw listing path into exactly three decoded segments, or null
 * when the shape is refused. One optional trailing slash is allowed; an empty
 * path, an empty segment, a `.` or `..` segment (raw or percent-encoded), a
 * percent-encoded slash or backslash, and a percent-encoded or raw control
 * character are all refused.
 */
function splitListingPath(rawPath: string): string[] | null {
  if (rawPath === '') return null;
  const withoutLeading = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  const withoutTrailing = withoutLeading.endsWith('/') ? withoutLeading.slice(0, -1) : withoutLeading;
  if (withoutTrailing === '') return null;
  const rawSegments = withoutTrailing.split('/');
  if (rawSegments.length !== 3) return null;
  const decoded: string[] = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment === '') return null;
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.includes('/') || segment.includes('\\') || hasControlChar(segment)) return null;
    decoded.push(segment);
  }
  return decoded;
}

/**
 * Parses one skills.sh listing URL. Accepts only an https URL whose host is
 * exactly `skills.sh` or `www.skills.sh` and whose path is exactly
 * `<owner>/<repo>/<skill>` (one optional trailing slash; query and fragment
 * ignored). Any other scheme or host is `host-not-allowed`; credentials, a
 * port, a non-three-segment or empty/`..` path, percent-encoded slashes or
 * control characters, and any segment breaking the GitHub owner/repository
 * rule or the SKILL.md slug rule are `locator-invalid`. Pure: nothing is
 * fetched and no host is contacted.
 */
function parseListingUrl(raw: string): GitHubSkillSourceResult<{ owner: string; repo: string; skill: string }> {
  if (typeof raw !== 'string' || raw.length === 0) return failure('invalid-source', 'locator-invalid');
  if (!isWellFormedUnicode(raw) || hasWhitespace(raw) || hasControlChar(raw)) {
    return failure('invalid-source', 'locator-invalid');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return failure('invalid-source', 'locator-invalid');
  }
  if (url.protocol !== 'https:') return failure('invalid-source', 'host-not-allowed');
  if (!SKILLS_SH_HOSTS.has(url.hostname)) return failure('invalid-source', 'host-not-allowed');
  if (url.username !== '' || url.password !== '') return failure('invalid-source', 'locator-invalid');
  // `url.port` is empty for the default https port (443) and non-empty for any other port.
  if (url.port !== '') return failure('invalid-source', 'locator-invalid');

  const segments = splitListingPath(rawPathOf(raw));
  if (segments === null) return failure('invalid-source', 'locator-invalid');
  const owner = segments[0] ?? '';
  const repo = segments[1] ?? '';
  const skill = segments[2] ?? '';
  if (!isValidOwnerSegment(owner) || !isValidRepoName(repo) || !isValidSkillName(skill)) {
    return failure('invalid-source', 'locator-invalid');
  }
  return { ok: true, value: { owner, repo, skill } };
}

/**
 * Parses the `repository` + `skill` form. The repository follows
 * `parseSkillGitHubLocator`'s exact rules (`owner/repo`, or an https
 * github.com repository URL with optional `.git`) — a tree or blob link is
 * refused as `locator-invalid` — and its refusal is returned unchanged. The
 * slug must satisfy the SKILL.md name rule (lowercase `[a-z0-9-]`, 1–64
 * characters, no leading/trailing or repeated hyphen), else `locator-invalid`.
 */
function parseRepositoryForm(
  repository: string,
  skill: string,
): GitHubSkillSourceResult<{ owner: string; repo: string; skill: string }> {
  const locator = parseSkillGitHubLocator({ repository });
  if (!locator.ok) return locator;
  if (locator.value.requestedRef !== null || locator.value.path !== null) {
    return failure('invalid-source', 'locator-invalid');
  }
  if (!isValidSkillName(skill)) return failure('invalid-source', 'locator-invalid');
  return { ok: true, value: { owner: locator.value.owner, repo: locator.value.repo, skill } };
}

/**
 * Parses a skills.sh locator into its GitHub repository and skill slug
 * without touching the network. Exactly one complete form must be supplied: a
 * listing URL, or `repository` plus `skill`.
 *
 * - `listingUrl` must be an https URL on `skills.sh` or `www.skills.sh` with
 *   exactly three path segments (`owner/repo/skill`), an optional trailing
 *   slash, and any query or fragment ignored. The URL is retained verbatim as
 *   supplied. Another scheme or host is `invalid-source` `host-not-allowed`;
 *   credentials, a port, a wrong segment count, empty or `.`/`..` segments,
 *   percent-encoded slashes or control characters, a malformed slug and
 *   command-looking strings are `invalid-source` `locator-invalid`.
 * - The repository form accepts `owner/repo` or an
 *   `https://github.com/<owner>/<repo>[.git]` URL exactly as
 *   `parseSkillGitHubLocator` does (a tree/blob link is `locator-invalid`),
 *   with `skill` as the SKILL.md slug rule; both fields are required together.
 * - Supplying both forms is accepted only when they agree on owner, repo and
 *   slug; any disagreement is `invalid-source` `input-conflict`. Supplying
 *   neither, or only one repository-form field, is `invalid-source`
 *   `locator-invalid`.
 *
 * Pure and side-effect free: no repository probe, no branch resolution, no
 * request of any kind.
 */
export function parseSkillsShLocator(input: {
  listingUrl?: string;
  repository?: string;
  skill?: string;
}): GitHubSkillSourceResult<ParsedSkillsShLocator> {
  const listingInput = input.listingUrl;
  const repositoryInput = input.repository;
  const skillInput = input.skill;
  const hasListing = listingInput !== undefined;
  const hasRepository = repositoryInput !== undefined;
  const hasSkill = skillInput !== undefined;

  if (!hasListing && !hasRepository && !hasSkill) return failure('invalid-source', 'locator-invalid');
  if (hasRepository !== hasSkill) return failure('invalid-source', 'locator-invalid');

  let listing: { owner: string; repo: string; skill: string } | null = null;
  if (hasListing && listingInput !== undefined) {
    const parsed = parseListingUrl(listingInput);
    if (!parsed.ok) return parsed;
    listing = parsed.value;
  }

  let repoForm: { owner: string; repo: string; skill: string } | null = null;
  if (repositoryInput !== undefined && skillInput !== undefined) {
    const parsed = parseRepositoryForm(repositoryInput, skillInput);
    if (!parsed.ok) return parsed;
    repoForm = parsed.value;
  }

  if (listing !== null && repoForm !== null) {
    if (listing.owner !== repoForm.owner || listing.repo !== repoForm.repo || listing.skill !== repoForm.skill) {
      return failure('invalid-source', 'input-conflict');
    }
    return {
      ok: true,
      value: {
        listingUrl: listingInput as string,
        owner: listing.owner,
        repo: listing.repo,
        skill: listing.skill,
      },
    };
  }
  if (listing !== null) {
    return {
      ok: true,
      value: {
        listingUrl: listingInput as string,
        owner: listing.owner,
        repo: listing.repo,
        skill: listing.skill,
      },
    };
  }
  if (repoForm !== null) {
    return {
      ok: true,
      value: { listingUrl: null, owner: repoForm.owner, repo: repoForm.repo, skill: repoForm.skill },
    };
  }
  return failure('invalid-source', 'locator-invalid');
}

/**
 * Resolves a skills.sh listing or a named GitHub skill to one pinned GitHub
 * tree through the GitHub source adapter. `input` is parsed with
 * {@link parseSkillsShLocator} and a refusal is returned unchanged; discovery
 * then runs once against the repository's default branch, pinning one commit
 * SHA, and candidates are matched only by their exact SKILL.md declared `name`
 * — never by folder name and never by position.
 *
 * - No candidate matches: `invalid-source` `skill-not-found`, carrying
 *   nothing echoed from the listing text.
 * - Two or more candidates match: `{ status: 'choices', ... }` with every
 *   matching candidate sorted by path, the pinned sha/ref and the repository;
 *   the caller must choose and no package tree or blob is fetched.
 * - Exactly one matches: `fetchGitHubSkill` fetches that candidate at the
 *   same sha discovery pinned (so a branch that moved in between cannot
 *   change the tree) and returns `{ status: 'resolved', value }` with the
 *   retained listing URL, repository, sha/ref, selected root path, slug,
 *   declared name, validated entries, manifest, tree digest and parsed
 *   SKILL.md.
 *
 * Every HTTP request goes only through `context.fetchImpl`, and therefore to
 * the GitHub adapter's api.github.com origin; this module never addresses the
 * listing host, never reads listing text as content and runs no shell,
 * package manager or executable command.
 *
 * One `totalDeadlineMs` deadline (the caller's `context.limits` override or
 * the GitHub adapter default) spans discovery and the pinned fetch; if
 * discovery leaves no time, the resolver returns `limit-exceeded` `timeout`
 * without starting the fetch, and a fetch that returns after the expiry is
 * reported as `limit-exceeded` `timeout` instead of `resolved`.
 */
export async function resolveSkillsShSkill(
  input: { listingUrl?: string; repository?: string; skill?: string },
  context?: GitHubSkillContext,
): Promise<SkillsShResolveResult> {
  const parsed = parseSkillsShLocator(input);
  if (!parsed.ok) return parsed;
  const { listingUrl, owner, repo, skill } = parsed.value;
  const repositorySlug = `${owner}/${repo}`;

  // Discovery and the pinned fetch each build their own GitHub client, so one
  // expiry is computed here and the remaining budget handed to both legs; a
  // fresh totalDeadlineMs per leg would let the whole resolution overrun it.
  const now = context?.now ?? Date.now;
  const expiry = now() + (context?.limits?.totalDeadlineMs ?? GITHUB_SKILL_LIMITS.totalDeadlineMs);

  const discovery = await discoverGitHubSkill(
    { repository: repositorySlug },
    { ...context, limits: { ...context?.limits, totalDeadlineMs: expiry - now() } },
  );
  if (!discovery.ok) return discovery;

  const remainingMs = expiry - now();
  if (remainingMs <= 0) return failure('limit-exceeded', 'timeout');

  const matches: GitHubSkillCandidate[] = [];
  for (const candidate of discovery.value.candidates) {
    if (candidate.name !== skill) continue;
    matches.push({ path: candidate.path, name: candidate.name, reason: candidate.reason });
  }
  if (matches.length === 0) return failure('invalid-source', 'skill-not-found');

  const sorted = matches.sort((a, b) => compareUtf8(a.path, b.path));
  const repository = { owner, repo };
  if (sorted.length > 1) {
    return {
      ok: true,
      value: {
        status: 'choices',
        listingUrl,
        repository,
        sha: discovery.value.sha,
        requestedRef: discovery.value.requestedRef,
        ref: discovery.value.ref,
        skillSlug: skill,
        candidates: sorted,
      },
    };
  }

  const selected = sorted[0];
  if (selected === undefined) return failure('invalid-source', 'skill-not-found');
  const fetched = await fetchGitHubSkill(
    { repository: repositorySlug, sha: discovery.value.sha, path: selected.path },
    { ...context, limits: { ...context?.limits, totalDeadlineMs: remainingMs } },
  );
  if (!fetched.ok) return fetched;
  if (expiry - now() <= 0) return failure('limit-exceeded', 'timeout');

  const value: ResolvedSkillsShSkill = {
    listingUrl,
    repository,
    sha: discovery.value.sha,
    requestedRef: discovery.value.requestedRef,
    ref: discovery.value.ref,
    path: fetched.value.path,
    skillSlug: skill,
    name: fetched.value.skill.metadata.name,
    entries: fetched.value.entries,
    manifest: fetched.value.manifest,
    digest: fetched.value.digest,
    skill: fetched.value.skill,
  };
  return { ok: true, value: { status: 'resolved', value } };
}
