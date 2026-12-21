import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';

/**
 * Counts JSDOM constructions so a case can prove the bounded pre-parse pass
 * rejects an over-limit body before any document is built, not only through
 * the exact post-DOM walk.
 */
const jsdomCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('jsdom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jsdom')>();
  return {
    ...actual,
    JSDOM: class extends actual.JSDOM {
      constructor(...args: ConstructorParameters<typeof actual.JSDOM>) {
        jsdomCalls.count += 1;
        super(...args);
      }
    },
  };
});
import {
  exceedsListingNodeLimit,
  SKILLS_HUB_DEFAULT_ORIGIN,
  SKILLS_HUB_HOSTS,
  SKILLS_HUB_LISTING_LIMITS,
  parseSkillsHubListing,
  parseSkillsHubLocator,
  resolveSkillsHubChoice,
  resolveSkillsHubSkill,
  type SkillsHubListing,
  type SkillsHubResolveContext,
  type SkillsHubResolveValue,
} from '../src/skill-packages/skill-skills-hub.js';
import {
  fetchGitHubSkill,
  GITHUB_SKILL_API_ORIGIN,
  type GitHubFetch,
  type GitHubSkillSourceResult,
} from '../src/skill-packages/skill-github.js';

/**
 * Acceptance spec for the Skills Hub Agent Skill source adapter (#1911,
 * milestone 17 "Install and reuse Agent Skills across Knowledge agents",
 * Phase 2). Every request goes through one recording fake `fetchImpl` that
 * serves skills-hub.ai listing fixtures (and the same-host SKILL.md
 * permalink) plus an in-memory `api.github.com` repository with real git blob
 * SHA-1s, content-derived tree SHAs and commit refs. No test touches the
 * network, the database or Docker; each one asserts the approved hosts it was
 * allowed to call and that no request carried a credential header.
 */

const OWNER = 'acme';
const REPO = 'skills';
const REPO_SLUG = `${OWNER}/${REPO}`;
const REPO_API_PREFIX = `/repos/${OWNER}/${REPO}`;

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const HUB_FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'skills-hub');
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';

/** Fixed deadline clock: every resolve reports this as `provenance.fetchedAt`. */
const CLOCK = 1_767_225_600_000;
const CLOCK_ISO = new Date(CLOCK).toISOString();

const MULTI_SLUG = 'alirezarezvani-release-notes';
const MULTI_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${MULTI_SLUG}`;
const STANDALONE_SLUG = 'release-notes-standalone';
const STANDALONE_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${STANDALONE_SLUG}`;
const COMPANIONS_SLUG = 'standalone-with-scripts';
const COMPANIONS_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${COMPANIONS_SLUG}`;
const LAYOUT_SLUG = 'redesigned-listing';

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: Array<{ path: string; executable: boolean; size: number; sha256: string }> }>;
}

const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

const encoder = new TextEncoder();

function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function sha1Hex(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function gitBlobSha1(bytes: Uint8Array): string {
  const hash = createHash('sha1');
  hash.update(`blob ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest('hex');
}

function readHubFixture(name: 'multi-skill-repo.html' | 'standalone-skill.html' | 'missing-companions.html' | 'layout-changed.html'): string {
  return readFileSync(join(HUB_FIXTURE_ROOT, name), 'utf8');
}

// ---------------------------------------------------------------------------
// Shared release-notes fixture bytes and the in-memory GitHub repository
// ---------------------------------------------------------------------------

interface RepoFile {
  /** Repo-relative path, e.g. `skills/a/SKILL.md`. */
  path: string;
  bytes: Uint8Array;
  executable?: boolean;
}

/** The shared release-notes fixture under an optional package directory prefix. */
function fixtureFiles(version: 'v1' | 'v2', prefix = ''): RepoFile[] {
  const root = join(FIXTURE_ROOT, version, 'release-notes');
  const files: RepoFile[] = [];
  for (const descriptor of expected.versions[version].files) {
    const path = prefix === '' ? descriptor.path : `${prefix}/${descriptor.path}`;
    files.push({ path, bytes: new Uint8Array(readFileSync(join(root, descriptor.path))), executable: descriptor.executable });
  }
  return files;
}

function fixtureBytes(version: 'v1' | 'v2', path: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_ROOT, version, 'release-notes', path)));
}

function skillMdText(version: 'v1' | 'v2' = 'v1'): string {
  return Buffer.from(fixtureBytes(version, 'SKILL.md')).toString('utf8');
}

function syntheticSkill(name: string): Uint8Array {
  return utf8(`---\nname: ${name}\ndescription: Synthetic skill for the Skills Hub source adapter spec.\n---\n# ${name}\n`);
}

/** A genuinely self-contained standalone SKILL.md: no instruction names a companion file. */
function selfContainedSkillMd(): Uint8Array {
  return utf8(
    '---\nname: release-notes\ndescription: Write a short release note from a merged change list with no companion files.\n---\n\n# Release notes\n\nWrite one grouped note from the change list and keep the wording concrete.\n',
  );
}

interface FakeBlobDoc {
  sha: string;
  encoding: string;
  content: string;
  size: number;
}

interface FakeTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

interface FakeVersion {
  commitSha: string;
  rootTreeSha: string;
  treeShaByDir: Map<string, string>;
  blobShaByPath: Map<string, string>;
}

interface FakeRepo {
  defaultBranch: string;
  refs: Map<string, string>;
  commitTrees: Map<string, string>;
  flatTrees: Map<string, FakeTreeEntry[]>;
  recursiveTrees: Map<string, FakeTreeEntry[]>;
  blobs: Map<string, FakeBlobDoc>;
}

function newFakeRepo(): FakeRepo {
  return {
    defaultBranch: 'main',
    refs: new Map(),
    commitTrees: new Map(),
    flatTrees: new Map(),
    recursiveTrees: new Map(),
    blobs: new Map(),
  };
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

function dirDepth(dir: string): number {
  if (dir === '') return 0;
  return dir.split('/').length;
}

function relativeToDir(dir: string, target: string): string | null {
  if (dir === '') return target;
  if (target.startsWith(`${dir}/`)) return target.slice(dir.length + 1);
  return null;
}

/** Adds one commit-tree version built from `files` (same shape as `skill-github.spec.ts`). */
function addVersion(repo: FakeRepo, files: readonly RepoFile[], label: string): FakeVersion {
  const blobShaByPath = new Map<string, string>();
  for (const file of files) {
    const sha = gitBlobSha1(file.bytes);
    blobShaByPath.set(file.path, sha);
    repo.blobs.set(sha, {
      sha,
      encoding: 'base64',
      content: Buffer.from(file.bytes).toString('base64'),
      size: file.bytes.length,
    });
  }

  const dirs = new Set<string>(['']);
  for (const file of files) {
    const segments = file.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      dirs.add(segments.slice(0, index).join('/'));
    }
  }

  const ordered = [...dirs].sort((a, b) => dirDepth(b) - dirDepth(a) || a.localeCompare(b));
  const treeShaByDir = new Map<string, string>();

  for (const dir of ordered) {
    const flat: FakeTreeEntry[] = [];
    for (const child of dirs) {
      if (child === dir || parentDir(child) !== dir) continue;
      const childSha = treeShaByDir.get(child);
      if (childSha === undefined) continue;
      flat.push({ path: baseName(child), mode: '040000', type: 'tree', sha: childSha });
    }
    for (const file of files) {
      if (parentDir(file.path) !== dir) continue;
      const blobSha = blobShaByPath.get(file.path) as string;
      flat.push({
        path: baseName(file.path),
        mode: file.executable === true ? '100755' : '100644',
        type: 'blob',
        sha: blobSha,
        size: file.bytes.length,
      });
    }
    flat.sort((a, b) => a.path.localeCompare(b.path));

    const treeSha = sha1Hex(JSON.stringify(flat));
    treeShaByDir.set(dir, treeSha);
    repo.flatTrees.set(treeSha, flat);

    const recursive: FakeTreeEntry[] = [];
    for (const child of dirs) {
      if (child === dir) continue;
      const relative = relativeToDir(dir, child);
      if (relative === null) continue;
      const childSha = treeShaByDir.get(child);
      if (childSha === undefined) continue;
      recursive.push({ path: relative, mode: '040000', type: 'tree', sha: childSha });
    }
    for (const file of files) {
      const relative = relativeToDir(dir, file.path);
      if (relative === null) continue;
      const blobSha = blobShaByPath.get(file.path) as string;
      recursive.push({
        path: relative,
        mode: file.executable === true ? '100755' : '100644',
        type: 'blob',
        sha: blobSha,
        size: file.bytes.length,
      });
    }
    recursive.sort((a, b) => a.path.localeCompare(b.path));
    repo.recursiveTrees.set(treeSha, recursive);
  }

  const rootTreeSha = treeShaByDir.get('') as string;
  const commitSha = sha1Hex(`commit:${label}`);
  repo.commitTrees.set(commitSha, rootTreeSha);
  return { commitSha, rootTreeSha, treeShaByDir, blobShaByPath };
}

// ---------------------------------------------------------------------------
// Fake HTTP transport: skills-hub.ai listing routes + api.github.com repo
// ---------------------------------------------------------------------------

interface RecordedRequest {
  url: string;
  headers: Headers;
  init: RequestInit;
}

interface FakeApi {
  repo?: FakeRepo;
  requests: RecordedRequest[];
  fetchImpl: GitHubFetch;
}

type HubRoute = (url: URL) => Response | undefined;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function htmlResponse(html: string): Response {
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function defaultResponse(repo: FakeRepo, url: URL): Response {
  const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  if (match === null) return jsonResponse({ message: 'Not Found' }, 404);
  const rest = match[3] ?? '';
  if (rest === '') return jsonResponse({ default_branch: repo.defaultBranch });
  const parts = rest.split('/');

  if (parts[0] === 'commits' && parts.length === 2) {
    const ref = decodeURIComponent(parts[1] as string);
    const sha = repo.refs.get(ref);
    if (sha === undefined) return jsonResponse({ message: 'No commit found for ref' }, 404);
    return jsonResponse({ sha });
  }

  if (parts[0] === 'git' && parts.length === 3) {
    const kind = parts[1];
    const sha = parts[2] as string;
    if (kind === 'commits') {
      const treeSha = repo.commitTrees.get(sha);
      if (treeSha === undefined) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse({ sha, tree: { sha: treeSha } });
    }
    if (kind === 'trees') {
      const recursive = url.searchParams.get('recursive') === '1';
      const entries = recursive ? repo.recursiveTrees.get(sha) : repo.flatTrees.get(sha);
      if (entries === undefined) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse({ sha, tree: entries, truncated: false });
    }
    if (kind === 'blobs') {
      const blob = repo.blobs.get(sha);
      if (blob === undefined) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse(blob);
    }
  }

  return jsonResponse({ message: 'Not Found' }, 404);
}

/**
 * One recording fetch for both approved hosts. An unknown host throws, so a
 * stray request fails the test with the destination it tried to reach.
 */
function createApi(options: { repo?: FakeRepo; hub?: HubRoute } = {}): FakeApi {
  const requests: RecordedRequest[] = [];
  const fetchImpl: GitHubFetch = async (url, init) => {
    const parsed = new URL(url);
    requests.push({ url, headers: new Headers(init.headers), init });
    if (parsed.hostname === 'skills-hub.ai' || parsed.hostname === 'www.skills-hub.ai') {
      const response = options.hub?.(parsed);
      if (response !== undefined) return response;
      return new Response('missing fixture route', { status: 404 });
    }
    if (parsed.origin === GITHUB_SKILL_API_ORIGIN && options.repo !== undefined) {
      return defaultResponse(options.repo, parsed);
    }
    throw new Error(`unexpected host requested: ${parsed.origin}`);
  };
  return { repo: options.repo, requests, fetchImpl };
}

const LISTING_ACCEPT = 'text/html';
const JSON_ACCEPT = 'application/json';

/**
 * Asserts every request stayed on the hosts this scenario may reach, over
 * https with no credentials or port, carried the fixed anonymous headers of
 * its host — and never an authorization, cookie or proxy-authorization header.
 */
function expectSafeRequests(api: FakeApi, allowedHosts: readonly string[]): void {
  for (const request of api.requests) {
    const url = new URL(request.url);
    expect(allowedHosts).toContain(url.hostname);
    expect(url.protocol).toBe('https:');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(url.port).toBe('');
    expect(request.headers.get('user-agent')).toBe('knowledge-skill-source');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('proxy-authorization')).toBeNull();
    if (url.hostname === 'api.github.com') {
      expect(request.headers.get('accept')).toBe('application/vnd.github+json');
      expect(request.headers.get('x-github-api-version')).toBe('2022-11-28');
    } else {
      const accept = request.headers.get('accept');
      expect(accept === LISTING_ACCEPT || accept === JSON_ACCEPT).toBe(true);
    }
  }
}

function githubRequests(api: FakeApi): RecordedRequest[] {
  return api.requests.filter((request) => new URL(request.url).hostname === 'api.github.com');
}

function requestPaths(api: FakeApi): string[] {
  return api.requests.map((request) => {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  });
}

function expectSuccess<T>(result: GitHubSkillSourceResult<T>): T {
  if (!result.ok) throw new Error(`expected success, got ${result.code} / ${result.reason}`);
  return result.value;
}

function expectFailure<T>(
  result: GitHubSkillSourceResult<T>,
  code: SkillPackageErrorCode,
  reason?: string | RegExp,
): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe(code);
  expect(result.reason.length).toBeGreaterThan(0);
  if (typeof reason === 'string') expect(result.reason).toBe(reason);
  else if (reason !== undefined) expect(result.reason).toMatch(reason);
}

function expectLocator(input: { listingUrl?: string; slug?: string }): { slug: string; listingUrl: string } {
  const result = parseSkillsHubLocator(input);
  if (!result.ok) throw new Error(`expected a locator, got ${result.code} / ${result.reason}`);
  return result.value;
}

/** A listing route that serves one HTML fixture at `path` and nothing else. */
function listingRoute(path: string, html: string): HubRoute {
  return (url) => {
    if (url.pathname !== path) return undefined;
    return htmlResponse(html);
  };
}

function listingFixtureRoute(slug: string, fixture: Parameters<typeof readHubFixture>[0]): HubRoute {
  return listingRoute(`/skills/${slug}`, readHubFixture(fixture));
}

function standalonePermalinkPath(slug: string, version: string): string {
  return `/api/v1/skills/${slug}/versions/${version}/files/SKILL.md`;
}

/** Repo with `skills/a` = release-notes v1 and `skills/b` = a synthetic skill, on `main`. */
function multiSkillRepo(): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/a'),
    { path: 'skills/b/SKILL.md', bytes: syntheticSkill('other-skill') },
    { path: 'skills/b/references/notes.md', bytes: utf8('# Notes\n') },
  ];
  const built = addVersion(repo, files, 'multi-skill');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with `skills/a` = release-notes v1 (minus one relative file) and `skills/b` = a synthetic skill, on `main`. */
function multiSkillRepoMissing(relativePath: string): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/a').filter((file) => file.path !== `skills/a/${relativePath}`),
    { path: 'skills/b/SKILL.md', bytes: syntheticSkill('other-skill') },
    { path: 'skills/b/references/notes.md', bytes: utf8('# Notes\n') },
  ];
  const built = addVersion(repo, files, `multi-skill-missing-${relativePath}`);
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with the release-notes package in two folders: an ambiguous listing name. */
function ambiguousRepo(): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/alpha'),
    ...fixtureFiles('v1', 'skills/beta'),
    { path: 'skills/gamma/SKILL.md', bytes: syntheticSkill('unrelated-skill') },
  ];
  const built = addVersion(repo, files, 'ambiguous');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Same ambiguous repo, but `skills/beta` is missing one companion file. */
function ambiguousRepoMissingBeta(relativePath: string): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/alpha'),
    ...fixtureFiles('v1', 'skills/beta').filter((file) => file.path !== `skills/beta/${relativePath}`),
    { path: 'skills/gamma/SKILL.md', bytes: syntheticSkill('unrelated-skill') },
  ];
  const built = addVersion(repo, files, `ambiguous-missing-${relativePath}`);
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with `skills/a` holding a custom SKILL.md body (plus optional extra files) and `skills/b` unrelated. */
function repoWithSkillMd(skillBody: string, extraFiles: RepoFile[] = []): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/a').map((file) =>
      file.path === 'skills/a/SKILL.md' ? { ...file, bytes: utf8(skillBody) } : file,
    ),
    ...extraFiles,
    { path: 'skills/b/SKILL.md', bytes: syntheticSkill('other-skill') },
    { path: 'skills/b/references/notes.md', bytes: utf8('# Notes\n') },
  ];
  const built = addVersion(repo, files, 'custom-skill-md');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** The release-notes v1 SKILL.md body with one extra Markdown block appended. */
function skillMdWith(extraMarkdown: string): string {
  return `${skillMdText('v1')}\n\n${extraMarkdown}\n`;
}

/** Standalone SKILL.md bytes with the release-notes name/version and an arbitrary body. */
function standaloneSkillMd(body: string): string {
  return `---\nname: release-notes\ndescription: Standalone companion test body.\n---\n\n${body}\n`;
}

function fixtureEntries(version: 'v1' | 'v2'): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (const descriptor of expected.versions[version].files) {
    map.set(descriptor.path, fixtureBytes(version, descriptor.path));
  }
  return map;
}

function fixContext(api: FakeApi, extra?: Partial<SkillsHubResolveContext>): SkillsHubResolveContext {
  return { fetchImpl: api.fetchImpl, now: () => CLOCK, ...extra };
}

// ---------------------------------------------------------------------------
// Constants and locator parsing
// ---------------------------------------------------------------------------

describe('Skills Hub source constants', () => {
  it('pins the approved hosts and the default listing limits', () => {
    expect([...SKILLS_HUB_HOSTS]).toEqual(['skills-hub.ai', 'www.skills-hub.ai']);
    expect(SKILLS_HUB_DEFAULT_ORIGIN).toBe('https://skills-hub.ai');
    expect(SKILLS_HUB_LISTING_LIMITS).toEqual({
      listingBytes: 1_048_576,
      listingTimeoutMs: 15_000,
      listingRedirects: 3,
      maxListingNodes: 20_000,
    });
  });
});

describe('parseSkillsHubLocator', () => {
  it('accepts both approved hosts, a trailing slash, query and fragment', () => {
    expect(expectLocator({ listingUrl: MULTI_LISTING_URL })).toEqual({
      slug: MULTI_SLUG,
      listingUrl: MULTI_LISTING_URL,
    });
    expect(expectLocator({ listingUrl: `https://www.skills-hub.ai/skills/${MULTI_SLUG}/` })).toEqual({
      slug: MULTI_SLUG,
      listingUrl: `https://www.skills-hub.ai/skills/${MULTI_SLUG}`,
    });
    expect(expectLocator({ listingUrl: `${MULTI_LISTING_URL}?tab=instructions#overview` })).toEqual({
      slug: MULTI_SLUG,
      listingUrl: MULTI_LISTING_URL,
    });
    expect(expectLocator({ listingUrl: `https://SKILLS-HUB.AI/skills/${MULTI_SLUG}` }).slug).toBe(MULTI_SLUG);
  });

  it('derives the canonical listing URL from a slug alone', () => {
    expect(expectLocator({ slug: MULTI_SLUG })).toEqual({ slug: MULTI_SLUG, listingUrl: MULTI_LISTING_URL });
  });

  it('accepts agreeing inputs and refuses a disagreement as input-conflict', () => {
    expect(expectLocator({ listingUrl: MULTI_LISTING_URL, slug: MULTI_SLUG })).toEqual({
      slug: MULTI_SLUG,
      listingUrl: MULTI_LISTING_URL,
    });
    expect(expectLocator({ listingUrl: `https://www.skills-hub.ai/skills/${MULTI_SLUG}`, slug: MULTI_SLUG }).listingUrl).toBe(
      `https://www.skills-hub.ai/skills/${MULTI_SLUG}`,
    );
    expectFailure(
      parseSkillsHubLocator({ listingUrl: MULTI_LISTING_URL, slug: 'another-skill' }),
      'invalid-source',
      'input-conflict',
    );
  });

  it('refuses malformed slugs and wrong path shapes as locator-invalid', () => {
    const badSlugs = ['', 'UPPER', '-leading', 'a'.repeat(101), '../x', 'a/b', 'a b', 'a_b', 'a.b'];
    for (const slug of badSlugs) {
      expectFailure(parseSkillsHubLocator({ slug }), 'invalid-source', 'locator-invalid');
    }
    const badUrls = [
      'https:/skills-hub.ai:443/a/../skills/release-notes?site=https://example.org/skills/release-notes',
      'https://skills-hub.ai/skills/',
      `https://skills-hub.ai/skills/${MULTI_SLUG}/changelog`,
      'https://skills-hub.ai/skills/../skills/x',
      'https://skills-hub.ai/skills/%2e%2e',
      'https://skills-hub.ai/skills/%61',
      'https://skills-hub.ai/skills/Release-Notes',
      'https://skills-hub.ai/browse',
      'https://skills-hub.ai',
      'https://skills-hub.ai/',
      'https://skills-hub.ai?next=/skills/release-notes',
      'https://skills-hub.ai#foo/skills/release-notes',
      `https://skills-hub.ai\\skills\\${MULTI_SLUG}`,
      `https://skills-hub.ai/skills/${MULTI_SLUG}\\extra`,
      `https://skills-hub.ai/skills/${MULTI_SLUG}\\`,
      `https://skills-hub.ai/skills/${MULTI_SLUG}\u0000`,
      '',
    ];
    for (const listingUrl of badUrls) {
      expectFailure(parseSkillsHubLocator({ listingUrl }), 'invalid-source', 'locator-invalid');
    }
    expectFailure(parseSkillsHubLocator({}), 'invalid-source', 'locator-invalid');
  });

  it('refuses unsupported hosts, schemes, credentials, ports and command strings', () => {
    const hostCases = [
      `https://skills-hub.ai.evil.com/skills/${MULTI_SLUG}`,
      `https://skills-hub.cc/skills/${MULTI_SLUG}`,
      `http://skills-hub.ai/skills/${MULTI_SLUG}`,
      `ftp://skills-hub.ai/skills/${MULTI_SLUG}`,
      `https://example.com/skills/${MULTI_SLUG}`,
    ];
    for (const listingUrl of hostCases) {
      expectFailure(parseSkillsHubLocator({ listingUrl }), 'invalid-source', 'host-not-allowed');
    }
    const invalidCases = [
      `https://user:pass@skills-hub.ai/skills/${MULTI_SLUG}`,
      `https://skills-hub.ai:8443/skills/${MULTI_SLUG}`,
      `https://skills-hub.ai:443/skills/${MULTI_SLUG}`,
      'npx @skills-hub-ai/cli install alirezarezvani-release-notes',
      'rm -rf /',
      'skills-hub.ai/skills/alirezarezvani-release-notes',
    ];
    for (const listingUrl of invalidCases) {
      expectFailure(parseSkillsHubLocator({ listingUrl }), 'invalid-source', 'locator-invalid');
    }
  });

  it('refuses every malformed locator without a single fetch', async () => {
    const api = createApi();
    const inputs: Array<{ listingUrl?: string; slug?: string }> = [
      {},
      { slug: 'UPPER' },
      { listingUrl: `https://skills-hub.ai.evil.com/skills/${MULTI_SLUG}` },
      { listingUrl: `http://skills-hub.ai/skills/${MULTI_SLUG}` },
      { listingUrl: 'npx @skills-hub-ai/cli install alirezarezvani-release-notes' },
      { listingUrl: 'https://skills-hub.ai?next=/skills/release-notes' },
      { listingUrl: 'https://skills-hub.ai#foo/skills/release-notes' },
      {
        listingUrl:
          'https:/skills-hub.ai:443/a/../skills/release-notes?site=https://example.org/skills/release-notes',
      },
      { listingUrl: MULTI_LISTING_URL, slug: 'another-skill' },
    ];
    for (const input of inputs) {
      const result = await resolveSkillsHubSkill(input, fixContext(api));
      expect(result.ok).toBe(false);
    }
    expect(api.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Listing parse (fixtures)
// ---------------------------------------------------------------------------

describe('parseSkillsHubListing', () => {
  it('parses the multi-skill repository listing: source link, advertised name and version, declared companions', () => {
    const result = parseSkillsHubListing({
      html: readHubFixture('multi-skill-repo.html'),
      listingUrl: MULTI_LISTING_URL,
    });
    const listing = expectSuccess<SkillsHubListing>(result);

    expect(listing.sourceUrl).toBe(`https://github.com/${OWNER}/${REPO}`);
    expect(listing.skillName).toBe('release-notes');
    expect(listing.advertisedVersion).toBe('1.4.2');
    expect(listing.companionPaths).toEqual(['references/release-checklist.md', 'scripts/format.py']);
    expect(listing.standaloneSkillMd).toBeNull();
  });

  it('parses a repository-less listing that offers its standalone SKILL.md', () => {
    const listing = expectSuccess(
      parseSkillsHubListing({ html: readHubFixture('standalone-skill.html'), listingUrl: STANDALONE_LISTING_URL }),
    );
    expect(listing.sourceUrl).toBeNull();
    expect(listing.skillName).toBe('release-notes');
    expect(listing.advertisedVersion).toBe('0.4.0');
    expect(listing.companionPaths).toEqual([]);
    expect(listing.standaloneSkillMd).toBeNull();
  });

  it('reads declared companion paths from a repository-less listing', () => {
    const listing = expectSuccess(
      parseSkillsHubListing({ html: readHubFixture('missing-companions.html'), listingUrl: COMPANIONS_LISTING_URL }),
    );
    expect(listing.sourceUrl).toBeNull();
    expect(listing.companionPaths).toEqual(['references/release-checklist.md', 'scripts/format.py']);
  });

  it('refuses a layout change explicitly instead of guessing from the slug', () => {
    const html = readHubFixture('layout-changed.html');
    expect(html).toContain('github.com');
    expectFailure(
      parseSkillsHubListing({ html, listingUrl: `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${LAYOUT_SLUG}` }),
      'invalid-source',
      'listing-layout-changed',
    );
  });

  it('refuses a page with no skill JSON-LD record as listing-layout-changed', () => {
    const html = readHubFixture('multi-skill-repo.html').replace(
      /<script type="application\/ld\+json">\{"@context":"https:\/\/schema\.org","@type":"SoftwareApplication","name":"release-notes"[^<]*<\/script>/,
      '',
    );
    expectFailure(
      parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }),
      'invalid-source',
      'listing-layout-changed',
    );
  });

  it('refuses conflicting matching JSON-LD records in either order and dedupes identical ones', () => {
    const base = readHubFixture('multi-skill-repo.html');
    const marker = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"release-notes"';
    const start = base.indexOf(marker);
    const end = base.indexOf('</script>', start) + '</script>'.length;
    const record = base.slice(start, end);
    const identical = base.replace(record, `${record}${record}`);
    expectSuccess(parseSkillsHubListing({ html: identical, listingUrl: MULTI_LISTING_URL }));
    const conflict = record
      .replace('"name":"release-notes"', '"name":"other-skill"')
      .replace('"softwareVersion":"1.4.2"', '"softwareVersion":"6.0.0"');
    for (const html of [
      base.replace(record, `${conflict}${record}`),
      base.replace(record, `${record}${conflict}`),
    ]) {
      expectFailure(parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }), 'invalid-source', 'listing-layout-changed');
    }
  });

  it('refuses a listing whose source link leaves github.com as source-unsupported', () => {
    for (const href of [
      'https://gitlab.com/acme/skills',
      'https://www.github.com/acme/skills',
      'https://github.com.evil.com/acme/skills',
      'javascript:alert(1)',
    ]) {
      const html = readHubFixture('multi-skill-repo.html').replace(
        'href="https://github.com/acme/skills"',
        `href="${href}"`,
      );
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }),
        'invalid-source',
        'source-unsupported',
      );
    }
  });

  it('refuses a page with neither a source link nor a standalone offer as missing-source', () => {
    const slug = 'alirezarezvani-ui-design-system';
    const html = readHubFixture('standalone-skill.html')
      .replace(/<ul class="sp-install-more">[\s\S]*?<\/ul>/, '')
      .replaceAll(STANDALONE_SLUG, slug);
    expect(html).not.toContain('sp-install-more');
    expectFailure(
      parseSkillsHubListing({
        html,
        listingUrl: `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${slug}`,
      }),
      'invalid-source',
      'missing-source',
    );
  });

  it('bounds the parse by listingBytes and maxListingNodes', () => {
    const html = readHubFixture('multi-skill-repo.html');
    expectFailure(
      parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { listingBytes: 64 }),
      'limit-exceeded',
      'response-too-large',
    );
    expectFailure(
      parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 3 }),
      'limit-exceeded',
      'too-many-nodes',
    );
  });

  it('counts text and comment nodes toward maxListingNodes and stops at the cap on a large body', () => {
    const base = readHubFixture('multi-skill-repo.html');
    expectSuccess(parseSkillsHubListing({ html: base, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 200 }));

    // 60 extra comment nodes push the page over the same cap; elements alone stay far below it.
    const commented = base.replace('</body>', `${'<!--x-->'.repeat(60)}</body>`);
    expectFailure(
      parseSkillsHubListing({ html: commented, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 200 }),
      'limit-exceeded',
      'too-many-nodes',
    );

    // 200 text nodes and 200 comment nodes, no extra elements: an element-only count would pass this page.
    const shortNodes = 'x<!---->'.repeat(200);
    expectFailure(
      parseSkillsHubListing({ html: shortNodes, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 100 }),
      'limit-exceeded',
      'too-many-nodes',
    );

    // 100 000 short sibling elements under the byte cap: the bounded pass stops once the small cap is crossed.
    const manySiblings = '<b></b>'.repeat(100_000);
    expect(manySiblings.length).toBeLessThan(SKILLS_HUB_LISTING_LIMITS.listingBytes);
    expectFailure(
      parseSkillsHubListing({ html: manySiblings, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 64 }),
      'limit-exceeded',
      'too-many-nodes',
    );
  });

  it('rejects over-limit bodies in the bounded pre-parse pass itself, including malformed comment/declaration prefixes', () => {
    const siblings = '<b></b>'.repeat(100_000);
    expect(exceedsListingNodeLimit(siblings, 64)).toBe(true);
    for (const prefix of ['<!-->', '<!--->', '<!foo "', '<? bogus', '<!DOCTYPE html "']) {
      const html = `${prefix}${siblings}`;
      expect(exceedsListingNodeLimit(html, 64)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 64 }),
        'limit-exceeded',
        'too-many-nodes',
      );
    }
    // A non-ASCII lowercase expansion (`İ` → two code units) must not shift
    // tag positions: the script body is one text node, not 1 000 elements.
    const expandedLowercase = `${'İ'.repeat(100)}<script>${'<b></b>'.repeat(1_000)}</script>`;
    expect(exceedsListingNodeLimit(expandedLowercase, 10)).toBe(false);
    expect(exceedsListingNodeLimit('plain text only', 10)).toBe(false);
    // Text after a matched end tag is a new node in the parent, not a merge.
    expect(exceedsListingNodeLimit('<b>x</b>y', 5)).toBe(true);
    expect(exceedsListingNodeLimit('<b>x</b>y', 6)).toBe(false);
    // Stray </p> (empty p) and </br> (br start tag) create a node per repeat.
    for (const stray of ['x</br>', 'x</p>']) {
      const html = stray.repeat(50_000);
      expect(exceedsListingNodeLimit(html, 64)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 64 }),
        'limit-exceeded',
        'too-many-nodes',
      );
    }
    // A void element is never open, so its end tag adds no node or text split:
    // 100 images plus their merged text stay 200 explicit nodes (203 with the
    // implicit html/head/body).
    expect(exceedsListingNodeLimit('<img>x</img>y'.repeat(100), 202)).toBe(true);
    expect(exceedsListingNodeLimit('<img>x</img>y'.repeat(100), 203)).toBe(false);
  });

  it('matches exact tree-builder node counts for p scope, form, table and foreign integration cases', () => {
    for (const [unit, expected] of [
      ['<p><svg><title><div></p>', 28],
      ['<p><svg><desc><div></p>', 28],
      ['<p><math><mi><div></p>', 28],
      ['<svg><title><b></b></title>', 18],
      ['<svg><title><div>x', 23],
      ['<svg><style><b></b></style>', 18],
      ['<svg><script><b><i></i></b></script>', 23],
      ['<svg><style><b><b></b></b></style>', 23],
      ['<svg><textarea><b><i></i></b></textarea>', 23],
      [`<svg></p><![CDATA[${'<b></b>'.repeat(10)}]]>`, 68],
      [`<svg></br><![CDATA[${'<b></b>'.repeat(10)}]]>`, 68],
      ['<form><p></form></p>', 18],
      ['<form><template></form></template>', 9],
      ['<p><td></p>', 8],
      ['<p><caption></p>', 8],
      ['<p><html></p>', 8],
      ['<p><b>x</p>y</b>', 28],
      ['<p><b><b>x</p>y</b></b>', 38],
      ['<table><colgroup><col></colgroup><col></table>', 28],
    ] as const) {
      const html = unit.repeat(5);
      expect(exceedsListingNodeLimit(html, expected - 1)).toBe(true);
      expect(exceedsListingNodeLimit(html, expected)).toBe(false);
    }
  });

  it('counts reconstructed formatting elements and closed colgroup state before jsdom construction', () => {
    jsdomCalls.count = 0;
    for (const unit of ['<p><b>x</p>y</b>', '<table><colgroup><col></colgroup><col></table>']) {
      const html = unit.repeat(12);
      expect(exceedsListingNodeLimit(html, 51)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 51 }),
        'limit-exceeded',
        'too-many-nodes',
      );
    }
    expect(jsdomCalls.count).toBe(0);
    const doubleBold = '<p><b><b>x</p>y</b></b>'.repeat(12);
    expect(exceedsListingNodeLimit(doubleBold, 75)).toBe(true);
    expectFailure(
      parseSkillsHubListing({ html: doubleBold, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 75 }),
      'limit-exceeded',
      'too-many-nodes',
    );
    expect(jsdomCalls.count).toBe(0);
  });

  it('scans many ordinary HTML comments in linear time', () => {
    const body = `<html><head></head><body>${'<!-- ordinary comment -->'.repeat(4000)}</body></html>`;
    const started = performance.now();
    expect(exceedsListingNodeLimit(body, 20_000)).toBe(false);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it('scopes the source lookup to the listing details, dedupes identical links and rejects distinct ones', () => {
    const base = readHubFixture('multi-skill-repo.html');

    const conflictingBlocks = base.replace(
      '<div class="sp-repo">',
      '<div class="sp-repo"><a href="https://github.com/other/repo">Other</a></div><div class="sp-repo">',
    );
    expectFailure(
      parseSkillsHubListing({ html: conflictingBlocks, listingUrl: MULTI_LISTING_URL }),
      'invalid-source',
      'listing-layout-changed',
    );

    const conflictingAnchors = base.replace(
      '<a href="https://github.com/acme/skills"',
      '<a href="https://github.com/other/repo">Other</a><a href="https://github.com/acme/skills"',
    );
    expectFailure(
      parseSkillsHubListing({ html: conflictingAnchors, listingUrl: MULTI_LISTING_URL }),
      'invalid-source',
      'listing-layout-changed',
    );

    const duplicateSource = base.replace(
      '<div class="sp-repo">',
      '<div class="sp-repo"><a href="https://github.com/acme/skills">Dup</a></div><div class="sp-repo">',
    );
    expect(
      expectSuccess(parseSkillsHubListing({ html: duplicateSource, listingUrl: MULTI_LISTING_URL })).sourceUrl,
    ).toBe('https://github.com/acme/skills');

    // A .sp-repo outside the listing details section is ignored, even for another host.
    const outsideDetails = base.replace(
      '<section aria-labelledby="details-title" class="sp-details" id="details">',
      '<div class="sp-repo"><a href="https://gitlab.com/other/repo">Other</a></div><section aria-labelledby="details-title" class="sp-details" id="details">',
    );
    expect(
      expectSuccess(parseSkillsHubListing({ html: outsideDetails, listingUrl: MULTI_LISTING_URL })).sourceUrl,
    ).toBe('https://github.com/acme/skills');
  });

  it('reads declared companion paths from rendered markdown links as well as code spans', () => {
    const html = readHubFixture('standalone-skill.html').replace(
      '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>',
      '<p>Read <a href="references/linked-guide.md">the linked guide</a> before writing.</p>',
    );
    const listing = expectSuccess(parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }));
    expect(listing.companionPaths).toEqual(['references/linked-guide.md']);
  });

  it('does not count markup inside a foreign-content CDATA section as elements', () => {
    const base = readHubFixture('multi-skill-repo.html');
    const injected = base.replace(
      '</body>',
      `<svg><![CDATA[${'<b></b>'.repeat(25_000)}]]></svg></body>`,
    );
    expect(exceedsListingNodeLimit(injected, 20_000)).toBe(false);
    expectSuccess(parseSkillsHubListing({ html: injected, listingUrl: MULTI_LISTING_URL }));
  });

  it('models tree-builder-created p and table nodes and skips jsdom for an over-limit body', () => {
    expect(exceedsListingNodeLimit('', 3)).toBe(false);
    expect(exceedsListingNodeLimit('<p>x</p>', 3)).toBe(true);

    jsdomCalls.count = 0;
    const formHtml = '<p><form></p>'.repeat(10_000);
    expect(exceedsListingNodeLimit(formHtml, 10_004)).toBe(true);
    expect(exceedsListingNodeLimit(formHtml, 10_005)).toBe(false);
    for (const repetition of [
      '<p><div></p>',
      '<p><span></p>',
      '<p><object></p>',
      '<p><applet></p>',
      '<p><marquee></p>',
      '<p><template></p>',
    ]) {
      const html = repetition.repeat(10_000);
      expect(exceedsListingNodeLimit(html, 20_000)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 20_000 }),
        'limit-exceeded',
        'too-many-nodes',
      );
    }
    const table = '<table><td>'.repeat(10_000);
    expect(exceedsListingNodeLimit(table, 20_000)).toBe(true);
    expectFailure(
      parseSkillsHubListing({ html: table, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 20_000 }),
      'limit-exceeded',
      'too-many-nodes',
    );
    const breakout = `<svg><p><![CDATA[${'<b></b>'.repeat(25_000)}]]></svg>`;
    expect(exceedsListingNodeLimit(breakout, 20_000)).toBe(true);
    expectFailure(
      parseSkillsHubListing({ html: breakout, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 20_000 }),
      'limit-exceeded',
      'too-many-nodes',
    );
    const fontBreakout = `<svg><font color="red"><![CDATA[${'<b></b>'.repeat(25_000)}]]></svg>`;
    expect(exceedsListingNodeLimit(fontBreakout, 20_000)).toBe(true);
    for (const prefix of ['<!-->', '<!--->', '<!foo "']) {
      const html = `${prefix}${'<b></b>'.repeat(100_000)}`;
      expect(exceedsListingNodeLimit(html, 64)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 64 }),
        'limit-exceeded',
        'too-many-nodes',
      );
    }
    expect(jsdomCalls.count).toBe(0);

    jsdomCalls.count = 0;
    expectSuccess(parseSkillsHubListing({ html: readHubFixture('multi-skill-repo.html'), listingUrl: MULTI_LISTING_URL }));
    expect(jsdomCalls.count).toBe(1);
  });

  it('returns source-malformed when the listing softwareVersion is not a well-formed single path segment', () => {
    for (const version of ['', String.fromCharCode(0xd800), '..', '1.0.0/2', '1.0.0\\2', '1.0.0 beta']) {
      const html = readHubFixture('standalone-skill.html').replace(
        '"softwareVersion":"0.4.0"',
        `"softwareVersion":${JSON.stringify(version)}`,
      );
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }),
        'invalid-source',
        'source-malformed',
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Resolution through the GitHub adapter
// ---------------------------------------------------------------------------

describe('resolveSkillsHubSkill from a GitHub source', () => {
  it('resolves the folder whose SKILL.md name matches, pinned to the discovered commit', async () => {
    const { repo, built } = multiSkillRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));
    const value = expectSuccess<SkillsHubResolveValue>(result);

    expect(value.status).toBe('resolved');
    if (value.status !== 'resolved') return;
    expect(value.slug).toBe(MULTI_SLUG);
    expect(value.listingUrl).toBe(MULTI_LISTING_URL);
    expect(value.advertisedVersion).toBe('1.4.2');
    expect(value.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(value.requestedRef).toBeNull();
    expect(value.ref).toBe('main');
    expect(value.sha).toBe(built.commitSha);
    expect(value.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(value.sha).not.toBe(value.advertisedVersion);
    expect(value.path).toBe('skills/a');
    expect(value.name).toBe('release-notes');
    expect(value.digest).toBe(V1_DIGEST);
    expect(value.manifest.digest).toBe(V1_DIGEST);
    expect(value.provenance).toEqual({
      source: 'skills-hub',
      locator: MULTI_LISTING_URL,
      revision: built.commitSha,
      root: 'skills/a',
      fetchedAt: CLOCK_ISO,
    });

    // Script, reference, template and asset bytes survive exactly.
    const bytesByPath = fixtureEntries('v1');
    const sortedPaths = [...bytesByPath.keys()].sort(compareUtf8);
    expect(value.entries.map((entry) => entry.path)).toEqual(sortedPaths);
    for (const entry of value.entries) {
      expect(Buffer.from(entry.bytes as Uint8Array).equals(Buffer.from(bytesByPath.get(entry.path) as Uint8Array))).toBe(
        true,
      );
    }
    const script = value.entries.find((entry) => entry.path === 'scripts/format.py');
    expect(script?.executable).toBe(true);

    expect(api.requests[0]?.url).toBe(MULTI_LISTING_URL);
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
    expect(githubRequests(api).length).toBeGreaterThan(0);

    // The digest equals a direct pinned fetch of the same tree at the same commit.
    const directApi = createApi({ repo });
    const direct = expectSuccess(
      await fetchGitHubSkill({ repository: REPO_SLUG, sha: built.commitSha, path: 'skills/a' }, fixContext(directApi)),
    );
    expect(direct.digest).toBe(value.digest);
    expect(directApi.requests.map((request) => request.url)).toEqual(
      githubRequests(api)
        .slice(-directApi.requests.length)
        .map((request) => request.url),
    );
  });

  it('returns choices sorted by path when the advertised name matches two folders, fetching no package', async () => {
    const { repo, built } = ambiguousRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)));

    expect(value.status).toBe('choices');
    if (value.status !== 'choices') return;
    expect(value.skillName).toBe('release-notes');
    expect(value.sha).toBe(built.commitSha);
    expect(value.candidates).toEqual([
      { path: 'skills/alpha', name: 'release-notes', reason: null },
      { path: 'skills/beta', name: 'release-notes', reason: null },
    ]);
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);

    // Discovery only: listing, repository, commits/main, git/commits/{sha}, recursive root tree, three SKILL.md blobs.
    expect(requestPaths(api)).toEqual([
      `/skills/${MULTI_SLUG}`,
      REPO_API_PREFIX,
      `${REPO_API_PREFIX}/commits/main`,
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/alpha/SKILL.md') as string}`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/beta/SKILL.md') as string}`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/gamma/SKILL.md') as string}`,
    ]);
    const selectedTreeShas = [built.treeShaByDir.get('skills/alpha') as string, built.treeShaByDir.get('skills/beta') as string];
    for (const path of requestPaths(api)) {
      for (const treeSha of selectedTreeShas) expect(path).not.toContain(treeSha);
    }

    // The caller-chosen fetch yields the same bytes as a direct GitHub fetch.
    const chosen = createApi({ repo });
    const fetched = expectSuccess(
      await fetchGitHubSkill({ repository: REPO_SLUG, sha: value.sha, path: 'skills/beta' }, fixContext(chosen)),
    );
    expect(fetched.digest).toBe(V1_DIGEST);
    const bytesByPath = fixtureEntries('v1');
    for (const entry of fetched.entries) {
      expect(Buffer.from(entry.bytes as Uint8Array).equals(Buffer.from(bytesByPath.get(entry.path) as Uint8Array))).toBe(
        true,
      );
    }
  });

  it('applies the listing companion completeness check to a chosen folder at the pinned sha', async () => {
    const { repo, built } = ambiguousRepoMissingBeta('scripts/format.py');
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)));

    expect(value.status).toBe('choices');
    if (value.status !== 'choices') return;
    expect(value.companionPaths).toEqual(['references/release-checklist.md', 'scripts/format.py']);
    const picked = createApi({ repo });
    const alpha = expectSuccess(await resolveSkillsHubChoice(value, 'skills/alpha', fixContext(picked)));
    expect(alpha.status).toBe('resolved');
    expect(alpha.path).toBe('skills/alpha');
    expect(alpha.sha).toBe(built.commitSha);
    expectSafeRequests(picked, ['api.github.com']);
    const beta = await resolveSkillsHubChoice(value, 'skills/beta', fixContext(picked));
    expectFailure(beta, 'invalid-source', 'missing-companions');
    expectSafeRequests(picked, ['api.github.com']);
    expect(requestPaths(picked)).not.toContain(`${REPO_API_PREFIX}/commits/main`);
    const invalid = await resolveSkillsHubChoice(value, 'skills/missing', fixContext(picked));
    expectFailure(invalid, 'invalid-source', 'skill-not-found');
    expect(requestPaths(picked).every((path) => !path.includes('skills/missing'))).toBe(true);
  });

  it('enforces its own deadline after a selected folder has been fetched and validated', async () => {
    const { repo } = ambiguousRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)));
    expect(value.status).toBe('choices');
    if (value.status !== 'choices') return;
    const picked = createApi({ repo });
    const result = await resolveSkillsHubChoice(
      value,
      'skills/alpha',
      fixContext(picked, { now: () => picked.requests.length * 5715 }),
    );
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(picked.requests.length).toBeGreaterThanOrEqual(11);
  });

  it('refuses an absent or typo name in a bare-repository source as skill-not-found', async () => {
    const { repo } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      '"name":"release-notes"',
      '"name":"release-note"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));

    expectFailure(result, 'invalid-source', 'skill-not-found');
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
    // No folder was selected, so only discovery's SKILL.md blob reads were sent.
    expect(requestPaths(api).filter((path) => path.includes('/git/blobs/'))).toHaveLength(2);
  });

  it('refuses a sole folder whose name does not match the advertised name as skill-not-found', async () => {
    const repo = newFakeRepo();
    const built = addVersion(repo, [{ path: 'skills/a/SKILL.md', bytes: syntheticSkill('other-skill') }], 'sole');
    repo.refs.set('main', built.commitSha);
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));

    expectFailure(result, 'invalid-source', 'skill-not-found');
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
  });

  it('resolves a /tree/<ref>/<path> source link directly, pinning the ref through discovery', async () => {
    const { repo, built } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/tree/main/skills/a"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const value = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)));

    expect(value.status).toBe('resolved');
    if (value.status !== 'resolved') return;
    expect(value.requestedRef).toBe('main');
    expect(value.ref).toBe('main');
    expect(value.sha).toBe(built.commitSha);
    expect(value.path).toBe('skills/a');
    expect(value.digest).toBe(V1_DIGEST);
    expect(value.provenance.root).toBe('skills/a');
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
    // The link named its ref, so the repository default-branch endpoint is never asked.
    expect(requestPaths(api)).not.toContain(REPO_API_PREFIX);
  });

  it('resolves a /blob/<ref>/…/SKILL.md source link to its containing folder', async () => {
    const { repo, built } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/blob/main/skills/a/SKILL.md"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const value = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)));

    expect(value.status).toBe('resolved');
    if (value.status !== 'resolved') return;
    expect(value.requestedRef).toBe('main');
    expect(value.path).toBe('skills/a');
    expect(value.sha).toBe(built.commitSha);
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
  });

  it('lets discovery probe a slash-containing ref on a /tree/ link instead of pinning a provisional split', async () => {
    const { repo, built } = multiSkillRepo();
    repo.refs.delete('main');
    repo.refs.set('feature/x', built.commitSha);
    const html = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/tree/feature/x/skills/a"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const value = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)));

    expect(value.status).toBe('resolved');
    if (value.status !== 'resolved') return;
    expect(value.requestedRef).toBe('feature/x');
    expect(value.ref).toBe('feature/x');
    expect(value.path).toBe('skills/a');
    expect(value.sha).toBe(built.commitSha);
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
  });

  it('refuses a direct source link whose fetched manifest name differs from the advertised name', async () => {
    const { repo } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/tree/main/skills/b"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));

    expectFailure(result, 'invalid-source', 'skill-name-mismatch');
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
  });

  it('refuses a resolved package that lacks a declared companion as missing-companions', async () => {
    for (const missing of ['scripts/format.py', 'templates/release-note.md']) {
      const { repo } = multiSkillRepoMissing(missing);
      const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
      const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));

      expectFailure(result, 'invalid-source', 'missing-companions');
      expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
    }
  });

  it('normalizes relative link destinations and percent-decoded link paths against the fetched manifest', async () => {
    const missingRepo = repoWithSkillMd(skillMdWith('Read [the guide](./references/absent.md) first.'));
    const missingApi = createApi({
      repo: missingRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    const missingResult = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(missingApi));
    expectFailure(missingResult, 'invalid-source', 'missing-companions');

    const presentRepo = repoWithSkillMd(skillMdWith('Read [the guide](references/guide%20v1.md) first.'), [
      { path: 'skills/a/references/guide v1.md', bytes: utf8('# Guide\n') },
    ]);
    const presentApi = createApi({
      repo: presentRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    const presentResult = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(presentApi)));
    expect(presentResult.status).toBe('resolved');

    const nestedRepo = repoWithSkillMd(skillMdWith('Read [the guide](references/guide(v1).md) first.'), [
      { path: 'skills/a/references/guide(v1).md', bytes: utf8('# Guide\n') },
    ]);
    const nestedApi = createApi({
      repo: nestedRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    const nestedResult = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(nestedApi)));
    expect(nestedResult.status).toBe('resolved');
  });

  it('recognizes companion script paths in run commands and redirects for missing files', async () => {
    const missingRepo = repoWithSkillMd(skillMdWith('Run `python3 scripts/build.py` to build.'));
    const missingApi = createApi({
      repo: missingRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    expectFailure(
      await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(missingApi)),
      'invalid-source',
      'missing-companions',
    );
    const presentRepo = repoWithSkillMd(skillMdWith('Run `python3 scripts/build.py` to build.'), [
      { path: 'skills/a/scripts/build.py', bytes: utf8('print("ok")\n'), executable: true },
    ]);
    const presentApi = createApi({
      repo: presentRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    const present = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(presentApi)));
    expect(present.status).toBe('resolved');
  });

  it('parses direct script invocations and checks the executable operand in both instruction forms', async () => {
    for (const command of ['scripts/format.py --help', './scripts/format.py --help']) {
      const presentRepo = repoWithSkillMd(skillMdWith(`Run \`${command}\` for usage.`));
      const presentApi = createApi({
        repo: presentRepo.repo,
        hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
      });
      const present = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(presentApi)));
      expect(present.status).toBe('resolved');
      const missingRepo = repoWithSkillMd(skillMdWith(`Run \`${command.replace('format.py', 'absent.py')}\` for usage.`));
      const missingApi = createApi({
        repo: missingRepo.repo,
        hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
      });
      expectFailure(
        await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(missingApi)),
        'invalid-source',
        'missing-companions',
      );
    }
  });

  it('does not require generated output operands of run commands', async () => {
    for (const body of [
      'Run `python3 scripts/format.py --output assets/result.txt` to export.',
      'Run `scripts/format.py --output=assets/result.txt` to export.',
    ]) {
      const repo = repoWithSkillMd(skillMdWith(body));
      const api = createApi({ repo: repo.repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
      const value = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)));
      expect(value.status).toBe('resolved');
    }
    const missingRepo = repoWithSkillMd(
      skillMdWith('Run `python3 scripts/missing.py --output assets/result.txt` to export.'),
    );
    const missingApi = createApi({
      repo: missingRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    expectFailure(
      await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(missingApi)),
      'invalid-source',
      'missing-companions',
    );
  });

  it('resolves dot segments and preserves consecutive dots in link destinations', async () => {
    const dotRepo = repoWithSkillMd(skillMdWith('See [checklist](references/./release-checklist.md).'));
    const dotApi = createApi({ repo: dotRepo.repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const dot = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(dotApi)));
    expect(dot.status).toBe('resolved');
    const consecutiveRepo = repoWithSkillMd(
      skillMdWith('See [release notes](references/release..notes.md).'),
      [{ path: 'skills/a/references/release..notes.md', bytes: utf8('# Notes\n') }],
    );
    const consecutiveApi = createApi({
      repo: consecutiveRepo.repo,
      hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html'),
    });
    const consecutive = expectSuccess(
      await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(consecutiveApi)),
    );
    expect(consecutive.status).toBe('resolved');
  });

  it('keeps local images inside external links as companions', async () => {
    const repo = repoWithSkillMd(
      skillMdWith('[![badge](assets/icon.png)](https://example.org/docs)'),
      [{ path: 'skills/a/assets/icon.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
    );
    const api = createApi({ repo: repo.repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)));
    expect(value.status).toBe('resolved');
  });

  it('refuses conflicting source links before any GitHub request', async () => {
    const { repo } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      '<div class="sp-repo">',
      '<div class="sp-repo"><a href="https://github.com/other/repo">Other</a></div><div class="sp-repo">',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const result = await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'listing-layout-changed');
    expect(api.requests).toHaveLength(1);
    expect(githubRequests(api)).toHaveLength(0);
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('returns a GitHub adapter refusal unchanged', async () => {
    const { repo } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/tree/main/skills/missing"',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));

    expectFailure(result, 'missing-skill-md', 'skill-md-missing');
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
    expect(requestPaths(api).some((path) => path.includes('/git/blobs/'))).toBe(false);
  });

  it('never splits a slug-shaped listing into an owner/repo guess', async () => {
    const slug = 'alirezarezvani-ui-design-system';
    const html = readHubFixture('standalone-skill.html')
      .replace(/<ul class="sp-install-more">[\s\S]*?<\/ul>/, '')
      .replaceAll(STANDALONE_SLUG, slug);
    expect(html).not.toContain('sp-install-more');
    const api = createApi({ hub: listingRoute(`/skills/${slug}`, html) });
    const result = await resolveSkillsHubSkill({ listingUrl: `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${slug}` }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-source');
    expect(api.requests).toHaveLength(1);
    expect(requestPaths(api)).toEqual([`/skills/${slug}`]);
    expect(githubRequests(api)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Standalone SKILL.md preview
// ---------------------------------------------------------------------------

describe('resolveSkillsHubSkill for a standalone SKILL.md', () => {
  it('returns an explicit single-file preview with exact bytes and no digest claim', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const standalone = selfContainedSkillMd();
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) {
          return jsonResponse({ relativePath: 'SKILL.md', content: Buffer.from(standalone).toString('utf8') });
        }
        return undefined;
      },
    });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));

    expect(value.status).toBe('standalone-preview');
    if (value.status !== 'standalone-preview') return;
    expect(value.slug).toBe(STANDALONE_SLUG);
    expect(value.listingUrl).toBe(STANDALONE_LISTING_URL);
    expect(value.advertisedVersion).toBe('0.4.0');
    expect(value.skill.metadata.name).toBe('release-notes');
    expect(value.skill.folderName).toBeNull();
    expect(value.warnings).toEqual(['completeness-warning']);
    expect(Buffer.from(value.bytes).equals(Buffer.from(standalone))).toBe(true);
    expect('digest' in value).toBe(false);
    expect('entries' in value).toBe(false);
    expect('provenance' in value).toBe(false);

    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`, permalink]);
    expect(api.requests[1]?.headers.get('accept')).toBe(JSON_ACCEPT);
  });

  it('refuses a standalone SKILL.md whose own instructions declare companions as missing-companions', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content: skillMdText('v1') });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`, permalink]);
  });

  it('refuses a standalone SKILL.md whose manifest name differs from the advertised name', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) {
          return jsonResponse({
            relativePath: 'SKILL.md',
            content: Buffer.from(syntheticSkill('other-skill')).toString('utf8'),
          });
        }
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'skill-name-mismatch');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`, permalink]);
  });

  it('returns source-malformed for a registry version that is not a well-formed single path segment', async () => {
    for (const version of ['', String.fromCharCode(0xd800), '..', '1.0.0/2', '1.0.0\\2', '1.0.0 beta']) {
      const html = readHubFixture('standalone-skill.html').replace(
        '"softwareVersion":"0.4.0"',
        `"softwareVersion":${JSON.stringify(version)}`,
      );
      const api = createApi({ hub: listingRoute(`/skills/${STANDALONE_SLUG}`, html) });
      const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

      expectFailure(result, 'invalid-source', 'source-malformed');
      expect(api.requests).toHaveLength(1);
      expectSafeRequests(api, ['skills-hub.ai']);
    }
  });

  it('extracts companion paths from a punctuation-heavy manifest body in linear time', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content = `---\nname: release-notes\ndescription: Punctuation-heavy body.\n---\n\n${'['.repeat(200_000)}`;
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(262_144);
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const started = performance.now();
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(value.status).toBe('standalone-preview');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('extracts companion paths from a backtick-heavy manifest body in linear time', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content = `---\nname: release-notes\ndescription: Backtick-heavy body.\n---\n\n${'`'.repeat(200_000)}`;
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(262_144);
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const started = performance.now();
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(value.status).toBe('standalone-preview');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('refuses a standalone SKILL.md whose markdown link names a companion as missing-companions', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content =
      '---\nname: release-notes\ndescription: Links to a companion file.\n---\n\nRead [the checklist](references/guide.md#top) first.\n';
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`, permalink]);
  });

  it('reads a companion path inside a double-backtick code span', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content =
      '---\nname: release-notes\ndescription: Double-backtick companion.\n---\n\nRead ``references/guide.md`` first.\n';
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('reads a companion path inside ticks nested in a longer backtick run', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content =
      '---\nname: release-notes\ndescription: Nested ticks companion.\n---\n\nUse `` `references/guide.md` `` to learn.\n';
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('does not treat an unbalanced tick after a double-tick run as a companion span', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content =
      '---\nname: release-notes\ndescription: Unbalanced ticks.\n---\n\nRead ``references/guide.md` first.\n';
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));

    expect(value.status).toBe('standalone-preview');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('normalizes relative links and extracts command arguments from standalone SKILL.md bodies', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    for (const body of [
      'Read [the guide](./references/absent.md) first.',
      'Run `python3 scripts/build.py` to build.',
      '[guide][guide-1]\n\n[guide-1]: references/absent.md',
      'See [the guide](<references/angle.md>).',
      'See [the guide](references/guide(v1).md).',
    ]) {
      const content = standaloneSkillMd(body);
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
          if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
          return undefined;
        },
      });
      expectFailure(
        await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
        'invalid-source',
        'missing-companions',
      );
      expectSafeRequests(api, ['skills-hub.ai']);
    }
  });

  it('ignores link examples inside fenced code blocks in a standalone SKILL.md', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content = standaloneSkillMd('```md\nSee [the guide](references/fenced.md).\n```\n\nKeep it short.');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));

    expect(value.status).toBe('standalone-preview');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('uses link destinations rather than external labels and skips nested code labels', () => {
    const base = readHubFixture('standalone-skill.html');
    const paragraph =
      '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>';
    for (const replacement of [
      '<p><a href="https://example.org/docs">references/guide.md</a></p>',
      '<p><a href="https://example.org/docs"><code>references/guide.md</code></a></p>',
      '<p><a href="https://example.org/docs"><code>python3 scripts/build.py</code></a></p>',
    ]) {
      const listing = expectSuccess(
        parseSkillsHubListing({ html: base.replace(paragraph, replacement), listingUrl: STANDALONE_LISTING_URL }),
      );
      expect(listing.companionPaths).toEqual([]);
    }
    const local = expectSuccess(
      parseSkillsHubListing({
        html: base.replace(paragraph, '<p><a href="references/guide.md">references/guide.md</a></p>'),
        listingUrl: STANDALONE_LISTING_URL,
      }),
    );
    expect(local.companionPaths).toEqual(['references/guide.md']);
    const relative = expectSuccess(
      parseSkillsHubListing({
        html: base.replace(paragraph, '<p><a href="./references/absent.md">the guide</a></p>'),
        listingUrl: STANDALONE_LISTING_URL,
      }),
    );
    expect(relative.companionPaths).toEqual(['references/absent.md']);
  });

  it('extracts companion script paths from run commands rendered in the listing body', async () => {
    const paragraph =
      '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>';
    const html = readHubFixture('standalone-skill.html').replace(
      paragraph,
      '<p>Run <code>python3 scripts/build.py</code> to build.</p>',
    );
    const listing = expectSuccess(parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }));
    expect(listing.companionPaths).toEqual(['scripts/build.py']);
    const api = createApi({ hub: listingRoute(`/skills/${STANDALONE_SLUG}`, html) });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`]);
  });

  it('parses direct script invocations and skips preformatted code blocks in both instruction forms', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const content = standaloneSkillMd('Run `./scripts/build.py --help` for usage.');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
        return undefined;
      },
    });
    expectFailure(
      await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
      'invalid-source',
      'missing-companions',
    );
    expectSafeRequests(api, ['skills-hub.ai']);

    const base = readHubFixture('standalone-skill.html');
    const paragraph =
      '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>';
    const direct = expectSuccess(
      parseSkillsHubListing({
        html: base.replace(paragraph, '<p>Run <code>./scripts/build.py --help</code>.</p>'),
        listingUrl: STANDALONE_LISTING_URL,
      }),
    );
    expect(direct.companionPaths).toEqual(['scripts/build.py']);
    const pre = base.replace(paragraph, '<pre><code>python3 scripts/example.py</code></pre>');
    const fenced = expectSuccess(parseSkillsHubListing({ html: pre, listingUrl: STANDALONE_LISTING_URL }));
    expect(fenced.companionPaths).toEqual([]);
    const mixed = expectSuccess(
      parseSkillsHubListing({
        html: base.replace(
          paragraph,
          '<pre><code>python3 scripts/example.py</code></pre><p>Run <code>python3 scripts/build.py</code>.</p>',
        ),
        listingUrl: STANDALONE_LISTING_URL,
      }),
    );
    expect(mixed.companionPaths).toEqual(['scripts/build.py']);

    const preApi = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(pre);
        if (url.pathname === permalink) {
          return jsonResponse({ relativePath: 'SKILL.md', content: Buffer.from(selfContainedSkillMd()).toString('utf8') });
        }
        return undefined;
      },
    });
    const preview = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(preApi)));
    expect(preview.status).toBe('standalone-preview');
    expectSafeRequests(preApi, ['skills-hub.ai']);
  });

  it('normalizes dot-segment links, preserves consecutive dots and rejects traversal escapes', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    for (const body of [
      'See [the guide](references/sub/../absent.md).',
      'See [the notes](references/release..notes.md).',
    ]) {
      const content = standaloneSkillMd(body);
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
          if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
          return undefined;
        },
      });
      expectFailure(
        await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
        'invalid-source',
        'missing-companions',
      );
      expectSafeRequests(api, ['skills-hub.ai']);
    }
    for (const body of [
      'See [outside](../references/absent.md).',
      'See [outside](references/../../absent.md).',
    ]) {
      const content = standaloneSkillMd(body);
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
          if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
          return undefined;
        },
      });
      const value = expectSuccess(await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)));
      expect(value.status).toBe('standalone-preview');
    }
  });

  it('keeps local image destinations inside external links and rendered bodies as companions', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    for (const body of [
      '[![badge](assets/icon.png)](https://example.org/docs)',
      '![badge](assets/icon.png)',
    ]) {
      const content = standaloneSkillMd(body);
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
          if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content });
          return undefined;
        },
      });
      expectFailure(
        await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
        'invalid-source',
        'missing-companions',
      );
    }
    const base = readHubFixture('standalone-skill.html');
    const paragraph =
      '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>';
    const html = base.replace(
      paragraph,
      '<p><a href="https://example.org/docs"><img src="assets/icon.png" alt="badge"></a></p>',
    );
    const listing = expectSuccess(parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }));
    expect(listing.companionPaths).toEqual(['assets/icon.png']);
    const externalImage = expectSuccess(
      parseSkillsHubListing({
        html: base.replace(paragraph, '<p><img src="https://example.org/icon.png" alt="badge"></p>'),
        listingUrl: STANDALONE_LISTING_URL,
      }),
    );
    expect(externalImage.companionPaths).toEqual([]);
    const api = createApi({ hub: listingRoute(`/skills/${STANDALONE_SLUG}`, html) });
    expectFailure(
      await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
      'invalid-source',
      'missing-companions',
    );
    expect(requestPaths(api)).toEqual([`/skills/${STANDALONE_SLUG}`]);
  });

  it('refuses a listing that declares companion files as missing-companions without any GitHub request', async () => {
    const api = createApi({ hub: listingFixtureRoute(COMPANIONS_SLUG, 'missing-companions.html') });
    const result = await resolveSkillsHubSkill({ listingUrl: COMPANIONS_LISTING_URL }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
    expect(requestPaths(api)).toEqual([`/skills/${COMPANIONS_SLUG}`]);
  });

  it('returns a parseSkillManifest refusal unchanged', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) return jsonResponse({ relativePath: 'SKILL.md', content: '# No frontmatter\n' });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-frontmatter', 'frontmatter-missing');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
  });

  it('refuses a version with no SKILL.md permalink as missing-source', async () => {
    const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${STANDALONE_SLUG}`) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === permalink) {
          return jsonResponse(
            { error: { code: 'SKILL VERSION HAS NO FILE TREE (PRE MULTI FILE SYNC)._NOT_FOUND', message: 'not found' } },
            404,
          );
        }
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-source');
    expectSafeRequests(api, ['skills-hub.ai']);
    expect(githubRequests(api)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Listing transport: redirects, status mapping, caps, timeouts
// ---------------------------------------------------------------------------

describe('resolveSkillsHubSkill listing transport', () => {
  it('refuses redirects that leave the approved hosts or drop https, requesting no target', async () => {
    const locations = [
      'https://evil.example/steal',
      'http://skills-hub.ai/skills/standalone-with-scripts',
      'https://skills-hub.ai.evil.com/skills/standalone-with-scripts',
      'https://user:pass@skills-hub.ai/skills/standalone-with-scripts',
      'https://skills-hub.ai:8443/skills/standalone-with-scripts',
    ];
    for (const location of locations) {
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${COMPANIONS_SLUG}`) {
            return new Response(null, { status: 302, headers: { location } });
          }
          return undefined;
        },
      });
      const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api));
      expectFailure(result, 'invalid-source', 'unsafe-redirect');
      expect(api.requests).toHaveLength(1);
      expect(api.requests.some((request) => request.url.includes('evil.example'))).toBe(false);
    }
  });

  it('refuses a redirect without a Location header as unsafe-redirect', async () => {
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${COMPANIONS_SLUG}`) return new Response(null, { status: 302 });
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api));
    expectFailure(result, 'invalid-source', 'unsafe-redirect');
    expect(api.requests).toHaveLength(1);
  });

  it('follows a safe redirect to the other approved host using only the fixed headers', async () => {
    const api = createApi({
      hub: (url) => {
        if (url.hostname === 'skills-hub.ai' && url.pathname === `/skills/${COMPANIONS_SLUG}`) {
          return new Response(null, {
            status: 302,
            headers: { location: `https://www.skills-hub.ai/skills/${COMPANIONS_SLUG}` },
          });
        }
        if (url.hostname === 'www.skills-hub.ai' && url.pathname === `/skills/${COMPANIONS_SLUG}`) {
          return htmlResponse(readHubFixture('missing-companions.html'));
        }
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'missing-companions');
    expectSafeRequests(api, ['skills-hub.ai', 'www.skills-hub.ai']);
    expect(api.requests).toHaveLength(2);
    expect(new URL(api.requests[1]?.url as string).hostname).toBe('www.skills-hub.ai');
  });

  it('refuses more than three redirect hops', async () => {
    const loop = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${COMPANIONS_SLUG}`;
    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${COMPANIONS_SLUG}`) {
          return new Response(null, { status: 302, headers: { location: loop } });
        }
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api));

    expectFailure(result, 'invalid-source', 'too-many-redirects');
    expect(api.requests).toHaveLength(4);
  });

  it('maps listing statuses: 404, 503, rate limits, other 4xx and refusal', async () => {
    const cases: Array<{ name: string; build: () => Response; code: SkillPackageErrorCode; reason: string | RegExp }> = [
      { name: '404', build: () => jsonResponse({ error: { code: 'NOT_FOUND' } }, 404), code: 'invalid-source', reason: 'listing-not-found' },
      { name: '503', build: () => new Response('unavailable', { status: 503 }), code: 'invalid-source', reason: 'source-unavailable' },
      { name: '500', build: () => new Response('error', { status: 500 }), code: 'invalid-source', reason: 'source-unavailable' },
      { name: '429', build: () => jsonResponse({ message: 'Too Many Requests' }, 429), code: 'limit-exceeded', reason: 'rate-limited' },
      {
        name: '403 with x-ratelimit-remaining: 0',
        build: () => jsonResponse({ message: 'rate limit' }, 403, { 'x-ratelimit-remaining': '0' }),
        code: 'limit-exceeded',
        reason: 'rate-limited',
      },
      {
        name: '403 naming a rate limit in its body',
        build: () => jsonResponse({ message: 'You have exceeded a secondary rate limit' }, 403, { 'x-ratelimit-remaining': '7' }),
        code: 'limit-exceeded',
        reason: 'rate-limited',
      },
      {
        name: 'plain 403',
        build: () => jsonResponse({ message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '7' }),
        code: 'invalid-source',
        reason: 'source-refused-403',
      },
      { name: '400', build: () => new Response('bad', { status: 400 }), code: 'invalid-source', reason: 'source-refused-400' },
    ];
    for (const item of cases) {
      const api = createApi({
        hub: (url) => {
          if (url.pathname === `/skills/${COMPANIONS_SLUG}`) return item.build();
          return undefined;
        },
      });
      const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api));
      expectFailure(result, item.code, item.reason);
      expect(githubRequests(api)).toHaveLength(0);
      expectSafeRequests(api, ['skills-hub.ai']);
    }
  });

  it('maps a network failure to source-unavailable and a non-UTF-8 body to source-malformed', async () => {
    const requests: RecordedRequest[] = [];
    const networkFetch: GitHubFetch = async (url, init) => {
      requests.push({ url, headers: new Headers(init.headers), init });
      throw new Error('connect ECONNREFUSED');
    };
    const failed = await resolveSkillsHubSkill(
      { slug: COMPANIONS_SLUG },
      { fetchImpl: networkFetch, now: () => CLOCK },
    );
    expectFailure(failed, 'invalid-source', 'source-unavailable');
    expectSafeRequests({ requests, fetchImpl: networkFetch }, ['skills-hub.ai']);
    expect(requests).toHaveLength(1);

    const api = createApi({
      hub: (url) => {
        if (url.pathname === `/skills/${COMPANIONS_SLUG}`) return new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 });
        return undefined;
      },
    });
    expectFailure(await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, fixContext(api)), 'invalid-source', 'source-malformed');
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('refuses a listing body over listingBytes without parsing it', async () => {
    const api = createApi({ hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const result = await resolveSkillsHubSkill(
      { slug: MULTI_SLUG },
      fixContext(api, { listingLimits: { listingBytes: 64 } }),
    );
    expectFailure(result, 'limit-exceeded', 'response-too-large');
    expect(api.requests).toHaveLength(1);
    expect(githubRequests(api)).toHaveLength(0);
  });

  it('refuses a listing over maxListingNodes', async () => {
    const api = createApi({ hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const result = await resolveSkillsHubSkill(
      { slug: MULTI_SLUG },
      fixContext(api, { listingLimits: { maxListingNodes: 3 } }),
    );
    expectFailure(result, 'limit-exceeded', 'too-many-nodes');
    expect(githubRequests(api)).toHaveLength(0);
  });

  it('times out a listing request that never answers', async () => {
    const recorded: RecordedRequest[] = [];
    const hangingFetch: GitHubFetch = (url, init) => {
      recorded.push({ url, headers: new Headers(init.headers), init });
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    };
    const result = await resolveSkillsHubSkill(
      { slug: COMPANIONS_SLUG },
      { fetchImpl: hangingFetch, now: () => CLOCK, listingLimits: { listingTimeoutMs: 10 } },
    );
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(recorded).toHaveLength(1);
    expectSafeRequests({ requests: recorded, fetchImpl: hangingFetch }, ['skills-hub.ai']);
  });

  it('enforces the whole-call deadline through the injected clock', async () => {
    let clock = CLOCK;
    const loop = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${COMPANIONS_SLUG}`;
    const api = createApi({
      hub: (url) => {
        clock += 120_000;
        if (url.pathname === `/skills/${COMPANIONS_SLUG}`) {
          return new Response(null, { status: 302, headers: { location: loop } });
        }
        return undefined;
      },
    });
    const result = await resolveSkillsHubSkill({ slug: COMPANIONS_SLUG }, { fetchImpl: api.fetchImpl, now: () => clock });
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests).toHaveLength(1);
    expectSafeRequests(api, ['skills-hub.ai']);
  });

  it('treats a caller abort as source-unavailable without any request', async () => {
    const api = createApi();
    const controller = new AbortController();
    controller.abort();
    const result = await resolveSkillsHubSkill(
      { slug: COMPANIONS_SLUG },
      fixContext(api, { signal: controller.signal }),
    );
    expectFailure(result, 'invalid-source', 'source-unavailable');
    expect(api.requests).toHaveLength(0);
  });

  it('shares one whole-call deadline across listing, discovery and fetch', async () => {
    const { repo } = multiSkillRepo();
    let clock = CLOCK;
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const tickingFetch: GitHubFetch = async (url, init) => {
      clock += 4_000;
      return api.fetchImpl(url, init);
    };
    const result = await resolveSkillsHubSkill(
      { slug: MULTI_SLUG },
      { fetchImpl: tickingFetch, now: () => clock },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests.length).toBeLessThan(18);
    expectSafeRequests(api, ['skills-hub.ai', 'api.github.com']);
  });
});

// ---------------------------------------------------------------------------
// Trust verdicts are ignored
// ---------------------------------------------------------------------------

describe('listing trust verdicts', () => {
  it('ignores a verified badge and a planted script: the package still validates and carries no verdict field', async () => {
    const { repo, built } = multiSkillRepo();
    const planted = readHubFixture('multi-skill-repo.html').replace(
      '</body>',
      `<script>globalThis.__skillsHubPlantedVendorCli = true; throw new Error('planted script ran');</script></body>`,
    );
    expect(planted).toContain('Verified copy');
    expect(planted).toContain('Security scan grade A');
    expect(planted).toContain('__skillsHubPlantedVendorCli');

    const flagged = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, planted) });
    const plain = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const flaggedValue = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(flagged)));
    const plainValue = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(plain)));

    expect(flaggedValue).toEqual(plainValue);
    if (flaggedValue.status !== 'resolved') return;
    expect(flaggedValue.sha).toBe(built.commitSha);
    expect(flaggedValue.digest).toBe(V1_DIGEST);
    expect(flaggedValue.skill.metadata.name).toBe('release-notes');
    // No trust, verified or badge field is parsed into any outcome.
    const keys = Object.keys(flaggedValue);
    for (const forbidden of ['trust', 'trusted', 'verified', 'securityGrade', 'badge']) {
      expect(keys).not.toContain(forbidden);
    }
    // jsdom ran nothing: the planted script never set its flag.
    expect((globalThis as Record<string, unknown>).__skillsHubPlantedVendorCli).toBeUndefined();
    expectSafeRequests(flagged, ['skills-hub.ai', 'api.github.com']);
  });
});

// ---------------------------------------------------------------------------
// Module boundaries
// ---------------------------------------------------------------------------

describe('skill-skills-hub module boundaries', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'skill-packages', 'skill-skills-hub.ts'), 'utf8');
  const lowerSource = source.toLowerCase();

  it('uses no child process, filesystem, credential, environment reference or vendor CLI invocation', () => {
    expect(source).not.toContain('child_process');
    expect(source).not.toContain('node:fs');
    expect(source).not.toContain('process.env');
    expect(lowerSource).not.toContain('authorization');
    expect(lowerSource).not.toContain('cookie');
    expect(lowerSource).not.toContain('npx');
    expect(lowerSource).not.toContain('@skills-hub-ai');
    expect(lowerSource).not.toContain('skills-hub-ai/cli');
    expect(lowerSource).not.toContain('githubusercontent');
    expect(lowerSource).not.toContain('codeload');
    expect(lowerSource).not.toContain('http://');
  });

  it('contains only approved-host URL literals', () => {
    // Every quoted URL in the file (any quote style, any case), comments
    // included: the module may only spell out the approved listing hosts and
    // the template that builds a listing URL from the parsed approved host.
    const urls: string[] = [];
    for (const match of source.matchAll(/(['"`])(https?:\/\/[^'"`\s]*)\1/gi)) {
      urls.push(match[2] as string);
    }
    expect(urls).toContain('https://skills-hub.ai');
    expect(urls).toContain('https://${host}/skills/${slug}');
    for (const url of urls) {
      if (url.toLowerCase().startsWith('https://${host}/')) continue;
      const host = new URL(url).hostname.toLowerCase();
      expect(['skills-hub.ai', 'www.skills-hub.ai']).toContain(host);
    }
    // No other host is named anywhere in the module, scheme or not.
    for (const forbidden of ['api.github.com', 'evil.example', 'gitlab.com']) {
      expect(lowerSource).not.toContain(forbidden);
    }
  });
});
