import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import type { SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import { parseSkillsHubLocator, SKILLS_HUB_DEFAULT_ORIGIN, type SkillsHubResolveContext } from '../src/skill-packages/skill-skills-hub.js';
import { GITHUB_SKILL_API_ORIGIN, type GitHubFetch, type GitHubSkillSourceResult } from '../src/skill-packages/skill-github.js';

// Both suites use the same offline transport. Each fake checks all recorded
// requests for approved hosts and anonymous headers when its test finishes.
export const OWNER = 'acme';
export const REPO = 'skills';
export const REPO_SLUG = `${OWNER}/${REPO}`;
export const REPO_API_PREFIX = `/repos/${OWNER}/${REPO}`;

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const HUB_FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'skills-hub');
export const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';

/** Fixed deadline clock: every resolve reports this as `provenance.fetchedAt`. */
export const CLOCK = 1_767_225_600_000;
export const CLOCK_ISO = new Date(CLOCK).toISOString();

export const MULTI_SLUG = 'alirezarezvani-release-notes';
export const MULTI_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${MULTI_SLUG}`;
export const STANDALONE_SLUG = 'release-notes-standalone';
export const STANDALONE_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${STANDALONE_SLUG}`;
export const COMPANIONS_SLUG = 'standalone-with-scripts';
export const COMPANIONS_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${COMPANIONS_SLUG}`;
export const LAYOUT_SLUG = 'redesigned-listing';

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: Array<{ path: string; executable: boolean; size: number; sha256: string }> }>;
}

const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

const encoder = new TextEncoder();

export function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

export function compareUtf8(a: string, b: string): number {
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

export function readHubFixture(name: 'multi-skill-repo.html' | 'standalone-skill.html' | 'missing-companions.html' | 'layout-changed.html'): string {
  return readFileSync(join(HUB_FIXTURE_ROOT, name), 'utf8');
}

// ---------------------------------------------------------------------------
// Shared release-notes fixture bytes and the in-memory GitHub repository
// ---------------------------------------------------------------------------

export interface RepoFile {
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

export function skillMdText(version: 'v1' | 'v2' = 'v1'): string {
  return Buffer.from(fixtureBytes(version, 'SKILL.md')).toString('utf8');
}

export function syntheticSkill(name: string): Uint8Array {
  return utf8(`---\nname: ${name}\ndescription: Synthetic skill for the Skills Hub source adapter spec.\n---\n# ${name}\n`);
}

/** A genuinely self-contained standalone SKILL.md: no instruction names a companion file. */
export function selfContainedSkillMd(): Uint8Array {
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

export function newFakeRepo(): FakeRepo {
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
export function addVersion(repo: FakeRepo, files: readonly RepoFile[], label: string): FakeVersion {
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

export interface RecordedRequest {
  url: string;
  headers: Headers;
  init: RequestInit;
}

export interface FakeApi {
  repo?: FakeRepo;
  requests: RecordedRequest[];
  fetchImpl: GitHubFetch;
}

type HubRoute = (url: URL) => Response | undefined;

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function htmlResponse(html: string): Response {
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
export function createApi(options: { repo?: FakeRepo; hub?: HubRoute } = {}): FakeApi {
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
  const api = { repo: options.repo, requests, fetchImpl };
  const hosts = ['skills-hub.ai', 'www.skills-hub.ai'];
  if (options.repo !== undefined) hosts.push('api.github.com');
  onTestFinished(() => expectSafeRequests(api, hosts));
  return api;
}

const LISTING_ACCEPT = 'text/html';
export const JSON_ACCEPT = 'application/json';

/**
 * Asserts every request stayed on the hosts this scenario may reach, over
 * https with no credentials or port, carried the fixed anonymous headers of
 * its host — and never an authorization, cookie or proxy-authorization header.
 */
export function expectSafeRequests(api: FakeApi, allowedHosts: readonly string[]): void {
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

export function githubRequests(api: FakeApi): RecordedRequest[] {
  return api.requests.filter((request) => new URL(request.url).hostname === 'api.github.com');
}

export function requestPaths(api: FakeApi): string[] {
  return api.requests.map((request) => {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  });
}

export function expectSuccess<T>(result: GitHubSkillSourceResult<T>): T {
  if (!result.ok) throw new Error(`expected success, got ${result.code} / ${result.reason}`);
  return result.value;
}

export function expectFailure<T>(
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

export function expectLocator(input: { listingUrl?: string; slug?: string }): { slug: string; listingUrl: string } {
  const result = parseSkillsHubLocator(input);
  if (!result.ok) throw new Error(`expected a locator, got ${result.code} / ${result.reason}`);
  return result.value;
}

/** A listing route that serves one HTML fixture at `path` and nothing else. */
export function listingRoute(path: string, html: string): HubRoute {
  return (url) => {
    if (url.pathname !== path) return undefined;
    return htmlResponse(html);
  };
}

export function listingFixtureRoute(slug: string, fixture: Parameters<typeof readHubFixture>[0]): HubRoute {
  return listingRoute(`/skills/${slug}`, readHubFixture(fixture));
}

export function standalonePermalinkPath(slug: string, version: string): string {
  return `/api/v1/skills/${slug}/versions/${version}/files/SKILL.md`;
}

/** Repo with `skills/a` = release-notes v1 and `skills/b` = a synthetic skill, on `main`. */
export function multiSkillRepo(): { repo: FakeRepo; built: FakeVersion } {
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
export function multiSkillRepoMissing(relativePath: string): { repo: FakeRepo; built: FakeVersion } {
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
export function ambiguousRepo(): { repo: FakeRepo; built: FakeVersion } {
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
export function ambiguousRepoMissingBeta(relativePath: string): { repo: FakeRepo; built: FakeVersion } {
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
export function repoWithSkillMd(skillBody: string, extraFiles: RepoFile[] = []): { repo: FakeRepo; built: FakeVersion } {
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
export function skillMdWith(extraMarkdown: string): string {
  return `${skillMdText('v1')}\n\n${extraMarkdown}\n`;
}

/** Standalone SKILL.md bytes with the release-notes name/version and an arbitrary body. */
export function standaloneSkillMd(body: string): string {
  return `---\nname: release-notes\ndescription: Standalone companion test body.\n---\n\n${body}\n`;
}

export function fixtureEntries(version: 'v1' | 'v2'): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (const descriptor of expected.versions[version].files) {
    map.set(descriptor.path, fixtureBytes(version, descriptor.path));
  }
  return map;
}

export function fixContext(api: FakeApi, extra?: Partial<SkillsHubResolveContext>): SkillsHubResolveContext {
  return { fetchImpl: api.fetchImpl, now: () => CLOCK, ...extra };
}
