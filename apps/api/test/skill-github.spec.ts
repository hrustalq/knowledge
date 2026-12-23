import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import {
  discoverGitHubSkill,
  fetchGitHubSkill,
  GITHUB_SKILL_API_ORIGIN,
  GITHUB_SKILL_LIMITS,
  parseSkillGitHubLocator,
  type GitHubFetch,
  type GitHubSkillContext,
  type GitHubSkillDiscovery,
  type GitHubSkillSourceResult,
  type FetchedGitHubSkill,
  type ParsedGitHubLocator,
} from '../src/skill-packages/skill-github.js';
import { SKILL_MD_MAX_BYTES } from '../src/skill-packages/skill-manifest.js';
import { SKILL_TREE_MAX_FILE_BYTES } from '../src/skill-packages/skill-tree.js';

/**
 * Acceptance spec for the GitHub Agent Skill source adapter (#1909, milestone
 * 17 "Install and reuse Agent Skills across Knowledge agents", Phase 2).
 *
 * Every network call goes through a fake `fetchImpl` backed by an in-memory
 * repository: real git blob SHA-1s, content-derived tree SHAs, base64 blob
 * documents and commit refs. No test touches the network, the database or
 * Docker. Each request is checked to stay on `https://api.github.com` and to
 * carry no credential header.
 */

const OWNER = 'acme';
const REPO = 'skills';
const SLUG = `${OWNER}/${REPO}`;
const REPO_URL = `https://github.com/${OWNER}/${REPO}`;
const REPO_API_PREFIX = `/repos/${OWNER}/${REPO}`;

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';
const V2_DIGEST = '8e29112139ba0043b8ffcd9cb5aa894c4088b479a8b56f04fd8c1f4a796c9d2d';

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

// ---------------------------------------------------------------------------
// Fixture helpers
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

function syntheticSkill(name: string): Uint8Array {
  return utf8(`---\nname: ${name}\ndescription: Synthetic skill for the GitHub source adapter spec.\n---\n# ${name}\n`);
}

// ---------------------------------------------------------------------------
// In-memory GitHub repository and fake HTTP transport
// ---------------------------------------------------------------------------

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
  /** Repo-relative directory (`''` = root) → tree SHA. */
  treeShaByDir: Map<string, string>;
  /** Repo-relative file path → blob SHA. */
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

/**
 * Adds one commit-tree version built from `files`: blobs (git SHA-1 over the
 * bytes), a flat listing and a recursive listing per directory, and a
 * content-derived tree SHA per directory. Returns the commit SHA and the
 * lookup maps so a test can assert exactly which tree/blob SHAs were requested.
 */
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

  // Deepest directories first so a parent's flat listing can carry child tree SHAs.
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

function editEntries(
  repo: FakeRepo,
  match: (entry: FakeTreeEntry) => boolean,
  patch: Partial<FakeTreeEntry>,
): void {
  const maps = [repo.flatTrees, repo.recursiveTrees];
  for (const map of maps) {
    for (const entries of map.values()) {
      for (const entry of entries) {
        if (match(entry)) Object.assign(entry, patch);
      }
    }
  }
}

function appendRecursiveEntry(repo: FakeRepo, treeSha: string, entry: FakeTreeEntry): void {
  const entries = repo.recursiveTrees.get(treeSha);
  if (entries === undefined) throw new Error(`no recursive listing for tree ${treeSha}`);
  entries.push(entry);
}

interface FakeRequest {
  url: string;
  headers: Headers;
  init: RequestInit;
}

type Intercept = (url: URL, request: FakeRequest) => Response | Promise<Response> | undefined;

interface FakeApi {
  repo: FakeRepo;
  requests: FakeRequest[];
  fetchImpl: GitHubFetch;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** GitHub's real 422 for an unknown ref on a commit endpoint. */
function missingCommitResponse(ref: string): Response {
  return jsonResponse(
    {
      message: `No commit found for SHA: ${ref}`,
      documentation_url: 'https://docs.github.com/rest/commits/commits#get-a-commit',
    },
    422,
  );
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

function createFakeApi(repo: FakeRepo, intercept?: Intercept): FakeApi {
  const requests: FakeRequest[] = [];
  const fetchImpl: GitHubFetch = async (url, init) => {
    const parsed = new URL(url);
    const request: FakeRequest = { url, headers: new Headers(init.headers), init };
    requests.push(request);
    if (intercept !== undefined) {
      const intercepted = intercept(parsed, request);
      if (intercepted !== undefined) return await intercepted;
    }
    return defaultResponse(repo, parsed);
  };
  return { repo, requests, fetchImpl };
}

function expectSafeRequests(api: FakeApi): void {
  for (const request of api.requests) {
    const url = new URL(request.url);
    expect(url.origin).toBe(GITHUB_SKILL_API_ORIGIN);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('api.github.com');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(url.port).toBe('');
    expect(request.headers.get('accept')).toBe('application/vnd.github+json');
    expect(request.headers.get('x-github-api-version')).toBe('2022-11-28');
    expect(request.headers.get('user-agent')).toBe('knowledge-skill-source');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('proxy-authorization')).toBeNull();
  }
}

function requestPathWithQuery(request: FakeRequest): string {
  const url = new URL(request.url);
  return `${url.pathname}${url.search}`;
}

function requestPaths(api: FakeApi): string[] {
  return api.requests.map(requestPathWithQuery);
}

type ExtraContext = Partial<Omit<GitHubSkillContext, 'fetchImpl'>>;

async function discover(
  api: FakeApi,
  input: { repository: string; ref?: string; path?: string },
  extra?: ExtraContext,
): Promise<GitHubSkillSourceResult<GitHubSkillDiscovery>> {
  const result = await discoverGitHubSkill(input, { fetchImpl: api.fetchImpl, ...extra });
  expectSafeRequests(api);
  return result;
}

async function fetchPinned(
  api: FakeApi,
  input: { repository: string; sha: string; path: string },
  extra?: ExtraContext,
): Promise<GitHubSkillSourceResult<FetchedGitHubSkill>> {
  const result = await fetchGitHubSkill(input, { fetchImpl: api.fetchImpl, ...extra });
  expectSafeRequests(api);
  return result;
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

function expectLocator(input: { repository: string; ref?: string; path?: string }): ParsedGitHubLocator {
  const result = parseSkillGitHubLocator(input);
  if (!result.ok) throw new Error(`expected a locator, got ${result.code} / ${result.reason}`);
  return result.value;
}

function fixtureEntries(version: 'v1' | 'v2'): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (const descriptor of expected.versions[version].files) {
    map.set(descriptor.path, fixtureBytes(version, descriptor.path));
  }
  return map;
}

/** Repo with the shared fixture at the repository root, on `main`. */
function rootRepo(version: 'v1' | 'v2' = 'v1'): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const built = addVersion(repo, fixtureFiles(version, ''), `root-${version}`);
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with the v1 package at `skills/a` and a synthetic skill at `skills/b`. */
function monorepoRepo(): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/a'),
    { path: 'skills/b/SKILL.md', bytes: syntheticSkill('other-skill') },
    { path: 'skills/b/references/notes.md', bytes: utf8('# Notes\n') },
  ];
  const built = addVersion(repo, files, 'monorepo');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

// ---------------------------------------------------------------------------
// Constants and locator parsing
// ---------------------------------------------------------------------------

describe('GitHub skill source constants', () => {
  it('pins the API origin and the default limits', () => {
    expect(GITHUB_SKILL_API_ORIGIN).toBe('https://api.github.com');
    expect(GITHUB_SKILL_LIMITS).toEqual({
      responseBytes: 4_194_304,
      maxRequests: 1200,
      timeoutMs: 15_000,
      totalDeadlineMs: 60_000,
      maxTreeEntries: 20_000,
      maxCandidates: 20,
    });
  });
});

describe('parseSkillGitHubLocator', () => {
  it('accepts owner/repo, repository URLs, .git suffix, trailing slash and www host, preserving case', () => {
    expect(expectLocator({ repository: 'Acme/Skills' })).toEqual({
      owner: 'Acme',
      repo: 'Skills',
      requestedRef: null,
      path: null,
    });
    expect(expectLocator({ repository: REPO_URL })).toEqual({ owner: OWNER, repo: REPO, requestedRef: null, path: null });
    expect(expectLocator({ repository: `${REPO_URL}/` })).toEqual({ owner: OWNER, repo: REPO, requestedRef: null, path: null });
    expect(expectLocator({ repository: `${REPO_URL}.git` })).toEqual({ owner: OWNER, repo: REPO, requestedRef: null, path: null });
    expect(expectLocator({ repository: `https://www.github.com/${OWNER}/${REPO}` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: null,
      path: null,
    });
    // The `.git` suffix is stripped on URL forms only; a slug names its repo literally.
    expect(expectLocator({ repository: 'acme/skills.git' })).toEqual({
      owner: 'acme',
      repo: 'skills.git',
      requestedRef: null,
      path: null,
    });
    // Repository names validate separately from owners, so dot-prefixed names parse.
    expect(expectLocator({ repository: 'github/.github' })).toEqual({
      owner: 'github',
      repo: '.github',
      requestedRef: null,
      path: null,
    });
    expect(expectLocator({ repository: 'https://github.com/github/.github' })).toEqual({
      owner: 'github',
      repo: '.github',
      requestedRef: null,
      path: null,
    });
    expect(expectLocator({ repository: 'https://github.com/github/.github.git' })).toEqual({
      owner: 'github',
      repo: '.github',
      requestedRef: null,
      path: null,
    });
  });

  it('parses tree links into the ref and nested path, and a ref-only link to the root', () => {
    expect(expectLocator({ repository: `${REPO_URL}/tree/main/skills/a` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: `${REPO_URL}/tree/main` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: '',
    });
  });

  it('parses blob SKILL.md links into the containing directory, root included', () => {
    expect(expectLocator({ repository: `${REPO_URL}/blob/main/skills/a/SKILL.md` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: `${REPO_URL}/blob/main/SKILL.md` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: '',
    });
  });

  it('ignores query and fragment on repository links', () => {
    expect(expectLocator({ repository: `${REPO_URL}/tree/main/skills/a?tab=readme#top` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: `${REPO_URL}.git?ref=main#readme` })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: null,
      path: null,
    });
  });

  it('accepts explicit ref and path and normalizes leading/trailing slashes on the path', () => {
    expect(expectLocator({ repository: SLUG, ref: 'main', path: '/skills/a/' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'main',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: SLUG, path: '/' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: null,
      path: '',
    });
    expect(expectLocator({ repository: SLUG, ref: 'feature/x', path: '' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'feature/x',
      path: '',
    });
  });

  it('accepts a slash-containing link ref when explicit ref and path pin the split', () => {
    expect(
      expectLocator({ repository: `${REPO_URL}/tree/feature/x/skills/a`, ref: 'feature/x', path: 'skills/a' }),
    ).toEqual({ owner: OWNER, repo: REPO, requestedRef: 'feature/x', path: 'skills/a' });
    expect(
      expectLocator({ repository: `${REPO_URL}/blob/feature/x/skills/a/SKILL.md`, ref: 'feature/x', path: 'skills/a' }),
    ).toEqual({ owner: OWNER, repo: REPO, requestedRef: 'feature/x', path: 'skills/a' });
  });

  it('derives the ref from an explicit path on a tree or blob link', () => {
    expect(expectLocator({ repository: `${REPO_URL}/tree/feature/x/skills/a`, path: 'skills/a' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'feature/x',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: `${REPO_URL}/blob/feature/x/skills/a/SKILL.md`, path: 'skills/a' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'feature/x',
      path: 'skills/a',
    });
    expect(expectLocator({ repository: `${REPO_URL}/tree/feature/x`, path: '' })).toEqual({
      owner: OWNER,
      repo: REPO,
      requestedRef: 'feature/x',
      path: '',
    });
  });

  it('rejects non-https schemes, other hosts, credentials, ports and malformed slugs', () => {
    const cases: Array<{ repository: string; reason: string }> = [
      { repository: `http://github.com/${SLUG}`, reason: 'host-not-allowed' },
      { repository: `https://gitlab.com/${SLUG}`, reason: 'host-not-allowed' },
      { repository: `ssh://github.com/${SLUG}`, reason: 'host-not-allowed' },
      { repository: `https://user:pass@github.com/${SLUG}`, reason: 'repository-invalid' },
      { repository: `https://github.com:8443/${SLUG}`, reason: 'repository-invalid' },
      { repository: `https://github.com:443/${SLUG}`, reason: 'repository-invalid' },
      { repository: 'acme', reason: 'repository-invalid' },
      { repository: 'acme/', reason: 'repository-invalid' },
      { repository: 'acme/skills/extra', reason: 'repository-invalid' },
      { repository: '-bad/skills', reason: 'repository-invalid' },
      { repository: 'acme/..', reason: 'repository-invalid' },
      { repository: 'acme/.', reason: 'repository-invalid' },
      { repository: 'https://github.com/acme', reason: 'repository-invalid' },
      { repository: `https://github.com/${SLUG}/issues`, reason: 'locator-invalid' },
      { repository: 'git@github.com:acme/skills.git', reason: 'repository-invalid' },
    ];
    for (const item of cases) {
      const result = parseSkillGitHubLocator({ repository: item.repository });
      expectFailure(result, 'invalid-source', item.reason);
    }
  });

  it('rejects blob links that do not address SKILL.md and malformed tree links', () => {
    const cases = [
      `${REPO_URL}/blob/main/skills/a/other.md`,
      `${REPO_URL}/blob/main/skills/a/SKILL.md.bak`,
      `${REPO_URL}/tree`,
      `${REPO_URL}/tree/`,
      `${REPO_URL}/blob/main/SKILL.md/`,
    ];
    for (const repository of cases) {
      expectFailure(parseSkillGitHubLocator({ repository }), 'invalid-source', 'locator-invalid');
    }
  });

  it('rejects invalid explicit refs and paths', () => {
    const badRefs = [
      '',
      'has space',
      'tab\tref',
      'line\nref',
      'nul\u0000ref',
      'a..b',
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdc00),
      `a${String.fromCharCode(0xd800)}b`,
    ];
    for (const ref of badRefs) {
      expectFailure(parseSkillGitHubLocator({ repository: SLUG, ref }), 'invalid-source', 'ref-invalid');
    }
    const emojiRef = 'feature/\u{1F600}';
    expect(expectLocator({ repository: SLUG, ref: emojiRef }).requestedRef).toBe(emojiRef);
    const badPaths = [
      'skills/../a',
      'skills/./a',
      'skills//a',
      'skills\\a',
      'bad\u0000path',
      'a'.repeat(256),
      'a/b/c/d/e/f/g/h/i/j/k/l/m',
    ];
    for (const path of badPaths) {
      expectFailure(parseSkillGitHubLocator({ repository: SLUG, path }), 'invalid-source', 'path-invalid');
    }
    expect(expectLocator({ repository: SLUG, path: 'a/b/c/d/e/f/g/h/i/j/k/l' }).path).toBe('a/b/c/d/e/f/g/h/i/j/k/l');
  });

  it('rejects disagreements between explicit inputs and the link', () => {
    expectFailure(
      parseSkillGitHubLocator({ repository: `${REPO_URL}/tree/main/skills/a`, ref: 'dev' }),
      'invalid-source',
      'ref-conflict',
    );
    expectFailure(
      parseSkillGitHubLocator({ repository: `${REPO_URL}/tree/main/skills/a`, ref: 'main', path: 'skills/b' }),
      'invalid-source',
      'path-conflict',
    );
    expectFailure(
      parseSkillGitHubLocator({ repository: `${REPO_URL}/blob/main/skills/a/SKILL.md`, path: 'skills/b' }),
      'invalid-source',
      'path-conflict',
    );
    expectFailure(
      parseSkillGitHubLocator({ repository: `${REPO_URL}/blob/main/skills/a/SKILL.md`, ref: 'dev' }),
      'invalid-source',
      'ref-conflict',
    );
  });
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('discoverGitHubSkill', () => {
  it('returns the root candidate for a root-level package pinned to the default branch', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG }));

    expect(result.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(result.requestedRef).toBeNull();
    expect(result.ref).toBe('main');
    expect(result.sha).toBe(built.commitSha);
    expect(result.candidates).toEqual([{ path: '', name: 'release-notes', reason: null }]);

    const skillMdSha = built.blobShaByPath.get('SKILL.md') as string;
    expect(requestPaths(api)).toEqual([
      REPO_API_PREFIX,
      `${REPO_API_PREFIX}/commits/main`,
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      `${REPO_API_PREFIX}/git/blobs/${skillMdSha}`,
    ]);
  });

  it('resolves an explicit ref without asking the repository endpoint', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG, ref: 'main' }));

    expect(result.requestedRef).toBe('main');
    expect(result.ref).toBe('main');
    expect(result.sha).toBe(built.commitSha);
    expect(api.requests.some((request) => new URL(request.url).pathname === REPO_API_PREFIX)).toBe(false);
    expect(requestPaths(api)[0]).toBe(`${REPO_API_PREFIX}/commits/main`);
  });

  it('discovers in a dot-prefixed repository', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: 'github/.github', ref: 'main' }));

    expect(result.repository).toEqual({ owner: 'github', repo: '.github' });
    expect(result.sha).toBe(built.commitSha);
    expect(requestPaths(api)[0]).toBe('/repos/github/.github/commits/main');
  });

  it('uses the repository default branch when no ref was given', async () => {
    const { repo, built } = rootRepo('v1');
    repo.defaultBranch = 'trunk';
    repo.refs.set('trunk', built.commitSha);
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG }));

    expect(result.requestedRef).toBeNull();
    expect(result.ref).toBe('trunk');
    expect(result.sha).toBe(built.commitSha);
    expect(requestPaths(api)).toContain(`${REPO_API_PREFIX}/commits/trunk`);
  });

  it('lists monorepo candidates sorted by path and fetches only their SKILL.md blobs', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG }));

    expect(result.candidates).toEqual([
      { path: 'skills/a', name: 'release-notes', reason: null },
      { path: 'skills/b', name: 'other-skill', reason: null },
    ]);
    const blobPaths = requestPaths(api).filter((path) => path.includes('/git/blobs/'));
    expect(blobPaths).toEqual([
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/a/SKILL.md') as string}`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/b/SKILL.md') as string}`,
    ]);
    expect(api.requests).toHaveLength(6);
  });

  it('sorts candidates by path even when the tree listing arrives unsorted', async () => {
    const { repo } = monorepoRepo();
    const api = createFakeApi(repo, (url) => {
      if (url.searchParams.get('recursive') !== '1') return undefined;
      const sha = url.pathname.split('/').pop() as string;
      const entries = repo.recursiveTrees.get(sha);
      if (entries === undefined) return undefined;
      return jsonResponse({ sha, tree: [...entries].reverse(), truncated: false });
    });
    const result = expectSuccess(await discover(api, { repository: SLUG }));
    expect(result.candidates.map((candidate) => candidate.path)).toEqual(['skills/a', 'skills/b']);
  });

  it('selects exactly one candidate when a path is given', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: REPO_URL, path: 'skills/b' }));

    expect(result.requestedRef).toBeNull();
    expect(result.ref).toBe('main');
    expect(result.candidates).toEqual([{ path: 'skills/b', name: 'other-skill', reason: null }]);
    const blobPaths = requestPaths(api).filter((path) => path.includes('/git/blobs/'));
    expect(blobPaths).toEqual([`${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/b/SKILL.md') as string}`]);
  });

  it('reports missing-skill-md when the repository has no SKILL.md', async () => {
    const repo = newFakeRepo();
    const built = addVersion(repo, [{ path: 'README.md', bytes: utf8('# Readme\n') }], 'readme-only');
    repo.refs.set('main', built.commitSha);
    const api = createFakeApi(repo);
    expectFailure(await discover(api, { repository: SLUG }), 'missing-skill-md', 'skill-md-missing');
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('reports missing-skill-md when the chosen path has no SKILL.md', async () => {
    const { repo } = monorepoRepo();
    const api = createFakeApi(repo);
    expectFailure(await discover(api, { repository: SLUG, path: 'skills/zzz' }), 'missing-skill-md', 'skill-md-missing');
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('ignores a symlinked SKILL.md when looking for candidates', async () => {
    const repo = newFakeRepo();
    const built = addVersion(repo, [{ path: 'skills/link/SKILL.md', bytes: utf8('/etc/passwd') }], 'symlink-md');
    repo.refs.set('main', built.commitSha);
    editEntries(
      repo,
      (entry) => entry.type === 'blob' && entry.path.endsWith('SKILL.md'),
      { mode: '120000' },
    );
    const api = createFakeApi(repo);
    expectFailure(await discover(api, { repository: SLUG }), 'missing-skill-md', 'skill-md-missing');
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('keeps an invalid-manifest candidate listed with the parser reason', async () => {
    const repo = newFakeRepo();
    const built = addVersion(
      repo,
      [
        { path: 'skills/bad/SKILL.md', bytes: utf8('no frontmatter here\n') },
        { path: 'skills/good/SKILL.md', bytes: syntheticSkill('good-skill') },
      ],
      'bad-manifest',
    );
    repo.refs.set('main', built.commitSha);
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG }));

    expect(result.candidates).toEqual([
      { path: 'skills/bad', name: null, reason: 'frontmatter-missing' },
      { path: 'skills/good', name: 'good-skill', reason: null },
    ]);
  });

  it('refuses a slash-containing link ref when two split prefixes resolve to commits', async () => {
    const { repo, built } = monorepoRepo();
    repo.refs.set('feature', built.commitSha);
    repo.refs.set('feature/x', built.commitSha);
    const api = createFakeApi(repo);
    const result = await discover(api, { repository: `${REPO_URL}/tree/feature/x/skills/a` });

    expectFailure(result, 'invalid-source', 'ambiguous-ref');
    expect(requestPaths(api)).toEqual([
      `${REPO_API_PREFIX}/commits/feature%2Fx%2Fskills%2Fa`,
      `${REPO_API_PREFIX}/commits/feature%2Fx%2Fskills`,
      `${REPO_API_PREFIX}/commits/feature%2Fx`,
      `${REPO_API_PREFIX}/commits/feature`,
    ]);
  });

  it('resolves a slash-containing link ref when exactly one split prefix resolves', async () => {
    const { repo, built } = monorepoRepo();
    repo.refs.delete('main');
    repo.refs.set('feature/x', built.commitSha);
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: `${REPO_URL}/tree/feature/x/skills/a` }));

    expect(result.requestedRef).toBe('feature/x');
    expect(result.ref).toBe('feature/x');
    expect(result.sha).toBe(built.commitSha);
    expect(result.candidates).toEqual([{ path: 'skills/a', name: 'release-notes', reason: null }]);
    expect(requestPaths(api)).toContain(`${REPO_API_PREFIX}/commits/feature%2Fx`);
    // The probe answered with the commit, so no second commits lookup is sent for the resolved ref.
    const probePaths = requestPaths(api).filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`));
    expect(probePaths).toHaveLength(4);
  });

  it('resolves a blob link carrying a slash-containing ref by probing', async () => {
    const { repo, built } = monorepoRepo();
    repo.refs.delete('main');
    repo.refs.set('feature/x', built.commitSha);
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: `${REPO_URL}/blob/feature/x/skills/a/SKILL.md` }));

    expect(result.requestedRef).toBe('feature/x');
    expect(result.ref).toBe('feature/x');
    expect(result.candidates).toEqual([{ path: 'skills/a', name: 'release-notes', reason: null }]);
    expect(requestPaths(api)).toContain(`${REPO_API_PREFIX}/commits/feature%2Fx`);
  });

  it('resolves a root SKILL.md blob link to the repository root candidate', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: `${REPO_URL}/blob/main/SKILL.md` }));

    expect(result.requestedRef).toBe('main');
    expect(result.ref).toBe('main');
    expect(result.sha).toBe(built.commitSha);
    expect(result.candidates).toEqual([{ path: '', name: 'release-notes', reason: null }]);
    expect(api.requests.some((request) => new URL(request.url).pathname === REPO_API_PREFIX)).toBe(false);
  });

  it('reports missing-skill-md when the root tree link selects a root with no SKILL.md', async () => {
    const { repo } = monorepoRepo();
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: `${REPO_URL}/tree/main` }),
      'missing-skill-md',
      'skill-md-missing',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('does not probe when an explicit ref pins a slash-containing link', async () => {
    const { repo, built } = monorepoRepo();
    repo.refs.delete('main');
    repo.refs.set('feature/x', built.commitSha);
    const api = createFakeApi(repo);
    const result = expectSuccess(
      await discover(api, {
        repository: `${REPO_URL}/tree/feature/x/skills/a`,
        ref: 'feature/x',
      }),
    );

    expect(result.requestedRef).toBe('feature/x');
    expect(result.ref).toBe('feature/x');
    expect(result.candidates).toEqual([{ path: 'skills/a', name: 'release-notes', reason: null }]);
    const commitPaths = requestPaths(api).filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`));
    expect(commitPaths).toEqual([`${REPO_API_PREFIX}/commits/feature%2Fx`]);
  });

  it('reports ref-not-found when no split of a link ref resolves', async () => {
    const { repo } = monorepoRepo();
    repo.refs.delete('main');
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: `${REPO_URL}/tree/missing/skills/a` }),
      'invalid-source',
      'ref-not-found',
    );
    expect(api.requests).toHaveLength(3);
  });

  it('probes past the GitHub 422 unknown-commit refusal on a tree link', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main%2Fskills%2Fa`) {
        return missingCommitResponse('main/skills/a');
      }
      if (url.pathname === `${REPO_API_PREFIX}/commits/main%2Fskills`) {
        return missingCommitResponse('main/skills');
      }
      return undefined;
    });
    const result = expectSuccess(await discover(api, { repository: `${REPO_URL}/tree/main/skills/a` }));

    expect(result.requestedRef).toBe('main');
    expect(result.ref).toBe('main');
    expect(result.sha).toBe(built.commitSha);
    expect(result.candidates).toEqual([{ path: 'skills/a', name: 'release-notes', reason: null }]);
    const commitPaths = requestPaths(api).filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`));
    expect(commitPaths).toEqual([
      `${REPO_API_PREFIX}/commits/main%2Fskills%2Fa`,
      `${REPO_API_PREFIX}/commits/main%2Fskills`,
      `${REPO_API_PREFIX}/commits/main`,
    ]);
  });

  it('probes past the GitHub 422 unknown-commit refusal on a blob link', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main%2Fskills%2Fa`) {
        return missingCommitResponse('main/skills/a');
      }
      if (url.pathname === `${REPO_API_PREFIX}/commits/main%2Fskills`) {
        return missingCommitResponse('main/skills');
      }
      return undefined;
    });
    const result = expectSuccess(
      await discover(api, { repository: `${REPO_URL}/blob/main/skills/a/SKILL.md` }),
    );

    expect(result.requestedRef).toBe('main');
    expect(result.ref).toBe('main');
    expect(result.sha).toBe(built.commitSha);
    expect(result.candidates).toEqual([{ path: 'skills/a', name: 'release-notes', reason: null }]);
    const commitPaths = requestPaths(api).filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`));
    expect(commitPaths).toEqual([
      `${REPO_API_PREFIX}/commits/main%2Fskills%2Fa`,
      `${REPO_API_PREFIX}/commits/main%2Fskills`,
      `${REPO_API_PREFIX}/commits/main`,
    ]);
  });

  it('reports ref-not-found when every probe split gets the 422 unknown-commit refusal', async () => {
    const { repo } = monorepoRepo();
    repo.refs.delete('main');
    const api = createFakeApi(repo, (url) => {
      if (url.pathname.startsWith(`${REPO_API_PREFIX}/commits/`)) {
        const raw = url.pathname.slice(`${REPO_API_PREFIX}/commits/`.length);
        return missingCommitResponse(decodeURIComponent(raw));
      }
      return undefined;
    });
    expectFailure(
      await discover(api, { repository: `${REPO_URL}/tree/missing/skills/a` }),
      'invalid-source',
      'ref-not-found',
    );
    expect(api.requests).toHaveLength(3);
  });

  it('preserves other 422 refusals on commit and non-commit endpoints', async () => {
    const { repo } = rootRepo('v1');
    const validationApi = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
        return jsonResponse(
          { message: 'Validation Failed', errors: [{ resource: 'Commit', field: 'sha' }] },
          422,
        );
      }
      return undefined;
    });
    expectFailure(
      await discover(validationApi, { repository: SLUG, ref: 'main' }),
      'invalid-source',
      'source-refused-422',
    );

    const { repo: treeRepo } = rootRepo('v1');
    const treeApi = createFakeApi(treeRepo, (url) => {
      if (url.pathname.startsWith(`${REPO_API_PREFIX}/git/trees/`)) {
        return missingCommitResponse('main');
      }
      return undefined;
    });
    expectFailure(
      await discover(treeApi, { repository: SLUG, ref: 'main' }),
      'invalid-source',
      'source-refused-422',
    );
  });

  it('refuses a malformed Unicode explicit ref with zero requests', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: SLUG, ref: String.fromCharCode(0xd800) }),
      'invalid-source',
      'ref-invalid',
    );
    expect(api.requests).toHaveLength(0);
  });

  it('reports an oversized manifest candidate without fetching it and keeps valid siblings', async () => {
    const repo = newFakeRepo();
    const built = addVersion(
      repo,
      [
        { path: 'skills/bad/SKILL.md', bytes: syntheticSkill('bad-skill') },
        { path: 'skills/good/SKILL.md', bytes: syntheticSkill('good-skill') },
      ],
      'oversized-manifest',
    );
    repo.refs.set('main', built.commitSha);
    // 4 MiB: over the 256 KiB manifest cap, and its base64 would exceed the 4 MiB body cap.
    editEntries(repo, (entry) => entry.path === 'skills/bad/SKILL.md', { size: SKILL_MD_MAX_BYTES * 16 });
    const api = createFakeApi(repo);
    const result = expectSuccess(await discover(api, { repository: SLUG }));

    expect(result.candidates).toEqual([
      { path: 'skills/bad', name: null, reason: 'skill-md-too-large' },
      { path: 'skills/good', name: 'good-skill', reason: null },
    ]);
    const blobPaths = requestPaths(api).filter((path) => path.includes('/git/blobs/'));
    expect(blobPaths).toEqual([
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/good/SKILL.md') as string}`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Discovery transport, redirects, status mapping and caps
// ---------------------------------------------------------------------------

describe('discoverGitHubSkill transport', () => {
  it('follows a safe redirect within the API origin using only the fixed headers', async () => {
    const { repo, built } = rootRepo('v1');
    repo.refs.set('main-moved', built.commitSha);
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
        return new Response(null, {
          status: 302,
          headers: { location: `${GITHUB_SKILL_API_ORIGIN}/repos/${OWNER}/${REPO}/commits/main-moved` },
        });
      }
      return undefined;
    });
    const result = expectSuccess(await discover(api, { repository: SLUG, ref: 'main' }));
    expect(result.sha).toBe(built.commitSha);
    expect(requestPaths(api)[0]).toBe(`${REPO_API_PREFIX}/commits/main`);
    expect(requestPaths(api)[1]).toBe(`${REPO_API_PREFIX}/commits/main-moved`);
    const hop = api.requests.find((request) => request.url.endsWith('/commits/main-moved'));
    if (hop === undefined) throw new Error('expected the redirect hop request');
    expect(hop.headers.get('accept')).toBe('application/vnd.github+json');
    expect(hop.headers.get('x-github-api-version')).toBe('2022-11-28');
    expect(hop.headers.get('user-agent')).toBe('knowledge-skill-source');
    expect(hop.headers.get('authorization')).toBeNull();
    expect(hop.headers.get('cookie')).toBeNull();
  });

  it('refuses redirects that leave the API origin without requesting the target', async () => {
    const locations = [
      'https://evil.example/steal',
      `http://api.github.com/repos/${OWNER}/${REPO}/commits/main`,
      `https://user:pass@api.github.com/repos/${OWNER}/${REPO}/commits/main`,
      `https://api.github.com:8443/repos/${OWNER}/${REPO}/commits/main`,
    ];
    for (const location of locations) {
      const { repo } = rootRepo('v1');
      const api = createFakeApi(repo, (url) => {
        if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
          return new Response(null, { status: 302, headers: { location } });
        }
        return undefined;
      });
      const result = await discover(api, { repository: SLUG, ref: 'main' });
      expectFailure(result, 'invalid-source', 'unsafe-redirect');
      expect(api.requests).toHaveLength(1);
      expect(api.requests.some((request) => request.url.includes('evil.example'))).toBe(false);
    }
  });

  it('refuses a redirect without a Location header as unsafe-redirect', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
        return new Response(null, { status: 302 });
      }
      return undefined;
    });
    expectFailure(await discover(api, { repository: SLUG, ref: 'main' }), 'invalid-source', 'unsafe-redirect');
    expect(api.requests).toHaveLength(1);
  });

  it('refuses more than three redirect hops', async () => {
    const { repo } = rootRepo('v1');
    const loop = `${GITHUB_SKILL_API_ORIGIN}/repos/${OWNER}/${REPO}/commits/loop`;
    const api = createFakeApi(repo, (url) => {
      if (url.pathname.endsWith('/commits/main') || url.pathname.endsWith('/commits/loop')) {
        return new Response(null, { status: 302, headers: { location: loop } });
      }
      return undefined;
    });
    const result = await discover(api, { repository: SLUG, ref: 'main' });
    expectFailure(result, 'invalid-source', 'too-many-redirects');
    expect(api.requests).toHaveLength(4);
  });

  it('maps 404 on the repository endpoint to repository-not-found', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === REPO_API_PREFIX) return jsonResponse({ message: 'Not Found' }, 404);
      return undefined;
    });
    expectFailure(await discover(api, { repository: SLUG }), 'invalid-source', 'repository-not-found');
  });

  it('maps 404 on the commit endpoint to ref-not-found', async () => {
    const { repo } = rootRepo('v1');
    repo.refs.delete('main');
    const api = createFakeApi(repo);
    expectFailure(await discover(api, { repository: SLUG, ref: 'main' }), 'invalid-source', 'ref-not-found');
  });

  it('maps rate-limit responses to limit-exceeded rate-limited', async () => {
    const cases: Array<{ name: string; build: () => Response }> = [
      {
        name: '403 with x-ratelimit-remaining: 0',
        build: () => jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }),
      },
      {
        name: '429',
        build: () => jsonResponse({ message: 'Too Many Requests' }, 429),
      },
      {
        name: '403 with a rate-limit body',
        build: () =>
          jsonResponse({ message: 'You have exceeded a secondary rate limit' }, 403, { 'x-ratelimit-remaining': '12' }),
      },
    ];
    for (const item of cases) {
      const { repo } = rootRepo('v1');
      const api = createFakeApi(repo, (url) => {
        if (url.pathname === `${REPO_API_PREFIX}/commits/main`) return item.build();
        return undefined;
      });
      expectFailure(await discover(api, { repository: SLUG, ref: 'main' }), 'limit-exceeded', 'rate-limited');
    }
  });

  it('maps a plain 403 to source-refused-403 and a 500 to source-unavailable', async () => {
    const { repo: repoForbidden } = rootRepo('v1');
    const forbiddenApi = createFakeApi(repoForbidden, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
        return jsonResponse({ message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '42' });
      }
      return undefined;
    });
    expectFailure(
      await discover(forbiddenApi, { repository: SLUG, ref: 'main' }),
      'invalid-source',
      'source-refused-403',
    );

    const { repo: repoError } = rootRepo('v1');
    const errorApi = createFakeApi(repoError, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/commits/main`) {
        return jsonResponse({ message: 'Server Error' }, 500);
      }
      return undefined;
    });
    expectFailure(await discover(errorApi, { repository: SLUG, ref: 'main' }), 'invalid-source', 'source-unavailable');
  });

  it('refuses malformed JSON, invalid UTF-8 and a missing commit sha as source-malformed', async () => {
    const bodies: Array<Response> = [
      new Response('not json at all', { status: 200, headers: { 'content-type': 'application/json' } }),
      new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }),
      jsonResponse({ sha: 'not-a-sha' }),
      jsonResponse({}),
    ];
    for (const body of bodies) {
      const { repo } = rootRepo('v1');
      const api = createFakeApi(repo, (url) => {
        if (url.pathname === `${REPO_API_PREFIX}/commits/main`) return body;
        return undefined;
      });
      expectFailure(await discover(api, { repository: SLUG, ref: 'main' }), 'invalid-source', 'source-malformed');
    }
  });

  it('refuses a tree listing marked truncated', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo, (url) => {
      if (url.searchParams.get('recursive') === '1') {
        const sha = url.pathname.split('/').pop() as string;
        return jsonResponse({ sha, tree: [], truncated: true });
      }
      return undefined;
    });
    expectFailure(await discover(api, { repository: SLUG }), 'limit-exceeded', 'tree-truncated');
  });

  it('refuses a tree listing over maxTreeEntries', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: SLUG }, { limits: { maxTreeEntries: 2 } }),
      'limit-exceeded',
      'too-many-entries',
    );
  });

  it('refuses a malformed response body over responseBytes without parsing it', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === REPO_API_PREFIX) {
        return new Response('not json and definitely longer than ten bytes', { status: 200 });
      }
      return undefined;
    });
    expectFailure(
      await discover(api, { repository: SLUG }, { limits: { responseBytes: 10 } }),
      'limit-exceeded',
      'response-too-large',
    );
    expect(api.requests).toHaveLength(1);
  });

  it('refuses more requests than maxRequests', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: SLUG, ref: 'main' }, { limits: { maxRequests: 1 } }),
      'limit-exceeded',
      'too-many-requests',
    );
    expect(api.requests).toHaveLength(1);
  });

  it('refuses more candidates than maxCandidates before fetching any blob', async () => {
    const { repo } = monorepoRepo();
    const api = createFakeApi(repo);
    expectFailure(
      await discover(api, { repository: SLUG }, { limits: { maxCandidates: 1 } }),
      'limit-exceeded',
      'too-many-candidates',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses a discovery blob whose decoded size differs from the listed size', async () => {
    const { repo, built } = rootRepo('v1');
    const skillMdSha = built.blobShaByPath.get('SKILL.md') as string;
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/git/blobs/${skillMdSha}`) {
        return jsonResponse({ sha: skillMdSha, encoding: 'base64', content: Buffer.from('short').toString('base64') });
      }
      return undefined;
    });
    expectFailure(await discover(api, { repository: SLUG }), 'invalid-source', 'source-malformed');
  });

  it('refuses a discovery blob carrying invalid base64', async () => {
    const { repo, built } = rootRepo('v1');
    const skillMdSha = built.blobShaByPath.get('SKILL.md') as string;
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/git/blobs/${skillMdSha}`) {
        return jsonResponse({ sha: skillMdSha, encoding: 'base64', content: '!!!not-base64!!!' });
      }
      return undefined;
    });
    expectFailure(await discover(api, { repository: SLUG }), 'invalid-source', 'source-malformed');
  });

  it('times out a request that never answers', async () => {
    const recorded: FakeRequest[] = [];
    const hangingFetch: GitHubFetch = (url, init) => {
      recorded.push({ url, headers: new Headers(init.headers), init });
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    };
    const result = await discoverGitHubSkill(
      { repository: SLUG, ref: 'main' },
      { fetchImpl: hangingFetch, limits: { timeoutMs: 10 } },
    );
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(recorded).toHaveLength(1);
    expectSafeRequests({ repo: newFakeRepo(), requests: recorded, fetchImpl: hangingFetch });
  });

  it('enforces the whole-call deadline through the injected clock', async () => {
    const { repo } = rootRepo('v1');
    let clock = 0;
    const api = createFakeApi(repo, () => {
      clock += 120_000;
      return undefined;
    });
    const result = await discover(api, { repository: SLUG, ref: 'main' }, { now: () => clock });
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests).toHaveLength(1);
  });

  it('treats a caller abort as source-unavailable', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo);
    const controller = new AbortController();
    controller.abort();
    const result = await discover(api, { repository: SLUG, ref: 'main' }, { signal: controller.signal });
    expectFailure(result, 'invalid-source', 'source-unavailable');
    expect(api.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Pinned fetch
// ---------------------------------------------------------------------------

describe('fetchGitHubSkill', () => {
  it('fetches the root package with exact bytes, executable flags and the pinned v1 digest', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }));

    expect(value.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(value.sha).toBe(built.commitSha);
    expect(value.path).toBe('');
    expect(value.digest).toBe(V1_DIGEST);
    expect(value.manifest.digest).toBe(V1_DIGEST);
    expect(value.manifest.files).toHaveLength(7);
    expect(value.skill.metadata.name).toBe('release-notes');
    expect(value.skill.folderName).toBeNull();
    expect(value.skill.virtualRoot).toBe('release-notes');
    expect(value.skill.warnings.some((warning) => warning.code === 'folder-name-mismatch')).toBe(false);

    const bytesByPath = fixtureEntries('v1');
    const sortedPaths = [...bytesByPath.keys()].sort(compareUtf8);
    expect(value.entries.map((entry) => entry.path)).toEqual(sortedPaths);
    for (const entry of value.entries) {
      expect(entry.type).toBe('file');
      expect(Buffer.from(entry.bytes as Uint8Array).equals(Buffer.from(bytesByPath.get(entry.path) as Uint8Array))).toBe(
        true,
      );
    }
    const badge = value.entries.find((entry) => entry.path === 'assets/badge.png');
    if (badge === undefined) throw new Error('expected assets/badge.png entry');
    const badgeBytes = badge.bytes as Uint8Array;
    expect(badgeBytes.length).toBe(78);
    expect(Array.from(badgeBytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    for (const descriptor of expected.versions.v1.files) {
      const entry = value.entries.find((item) => item.path === descriptor.path);
      expect(entry?.executable).toBe(descriptor.executable);
    }
    expect(value.entries.find((entry) => entry.path === 'scripts/format.py')?.executable).toBe(true);

    const expectedUrls = [
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      ...sortedPaths.map((path) => `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get(path) as string}`),
    ];
    expect(requestPaths(api)).toEqual(expectedUrls);
    expect(api.requests.some((request) => request.url.includes('/commits/main'))).toBe(false);
    expect(api.requests.some((request) => new URL(request.url).pathname === REPO_API_PREFIX)).toBe(false);
  });

  it('fetches a monorepo selection and requests no tree or blob outside the selected directory', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/a' }));

    expect(value.path).toBe('skills/a');
    expect(value.digest).toBe(V1_DIGEST);
    expect(value.manifest.files).toHaveLength(7);
    const badge = value.entries.find((entry) => entry.path === 'assets/badge.png');
    if (badge === undefined) throw new Error('expected assets/badge.png entry');
    expect(badge.bytes?.length).toBe(78);
    expect(value.skill.metadata.name).toBe('release-notes');
    expect(value.skill.folderName).toBe('a');
    expect(value.skill.virtualRoot).toBe('release-notes');
    const mismatch = value.skill.warnings.find((warning) => warning.code === 'folder-name-mismatch');
    expect(mismatch?.message).toContain('Folder "a" differs from the declared name "release-notes"');

    const paths = requestPaths(api);
    expect(paths[0]).toBe(`${REPO_API_PREFIX}/git/commits/${built.commitSha}`);
    expect(paths[1]).toBe(`${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}`);
    expect(paths[2]).toBe(`${REPO_API_PREFIX}/git/trees/${built.treeShaByDir.get('skills') as string}`);
    expect(paths[3]).toBe(`${REPO_API_PREFIX}/git/trees/${built.treeShaByDir.get('skills/a') as string}?recursive=1`);
    expect(paths).toHaveLength(4 + 7);

    const selectionTreeShas = new Set([
      built.rootTreeSha,
      built.treeShaByDir.get('skills') as string,
      built.treeShaByDir.get('skills/a') as string,
    ]);
    const otherTreeShas = new Set([
      built.treeShaByDir.get('skills/b') as string,
      built.treeShaByDir.get('skills/b/references') as string,
    ]);
    const selectedBlobShas = new Set(
      [...fixtureEntries('v1').keys()].map((path) => built.blobShaByPath.get(`skills/a/${path}`) as string),
    );
    const otherBlobShas = new Set([
      built.blobShaByPath.get('skills/b/SKILL.md') as string,
      built.blobShaByPath.get('skills/b/references/notes.md') as string,
    ]);
    for (const request of api.requests) {
      const pathname = new URL(request.url).pathname;
      for (const sha of otherTreeShas) expect(pathname).not.toContain(sha);
      for (const sha of otherBlobShas) expect(pathname).not.toContain(sha);
      if (pathname.includes('/git/trees/')) {
        const sha = pathname.split('/').pop() as string;
        expect(selectionTreeShas.has(sha)).toBe(true);
      }
      if (pathname.includes('/git/blobs/')) {
        const sha = pathname.split('/').pop() as string;
        expect(selectedBlobShas.has(sha)).toBe(true);
      }
    }
  });

  it('fetches the v2 fixture to its own pinned digest', async () => {
    const { repo, built } = rootRepo('v2');
    const api = createFakeApi(repo);
    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }));

    expect(value.digest).toBe(V2_DIGEST);
    expect(value.manifest.digest).toBe(V2_DIGEST);
    const formatPy = value.entries.find((entry) => entry.path === 'scripts/format.py');
    expect(Buffer.from(formatPy?.bytes as Uint8Array).equals(Buffer.from(fixtureBytes('v2', 'scripts/format.py')))).toBe(
      true,
    );
  });

  it('fetches a non-root candidate selected by path and parses its manifest', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/b' }));

    expect(value.path).toBe('skills/b');
    expect(value.skill.metadata.name).toBe('other-skill');
    expect(value.skill.folderName).toBe('b');
    expect(value.skill.virtualRoot).toBe('other-skill');
    expect(value.skill.warnings.some((warning) => warning.code === 'folder-name-mismatch')).toBe(true);
    expect(value.entries.map((entry) => entry.path)).toEqual(['SKILL.md', 'references/notes.md']);
  });

  it('normalizes leading and trailing slashes on the fetch path', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '/skills/a/' }));
    expect(value.path).toBe('skills/a');
    expect(value.digest).toBe(V1_DIGEST);
    expect(value.skill.folderName).toBe('a');
  });

  it('stays pinned to the commit SHA when the branch moves between discovery and fetch', async () => {
    const repo = newFakeRepo();
    const v1 = addVersion(repo, fixtureFiles('v1', ''), 'v1');
    const v2 = addVersion(repo, fixtureFiles('v2', ''), 'v2');
    repo.refs.set('main', v1.commitSha);
    const api = createFakeApi(repo);

    const discovery = expectSuccess(await discover(api, { repository: SLUG }));
    expect(discovery.sha).toBe(v1.commitSha);
    expect(discovery.ref).toBe('main');
    expect(discovery.requestedRef).toBeNull();

    const beforeFetch = api.requests.length;
    repo.refs.set('main', v2.commitSha);

    const value = expectSuccess(await fetchPinned(api, { repository: SLUG, sha: discovery.sha, path: '' }));
    expect(value.digest).toBe(V1_DIGEST);
    const script = value.entries.find((entry) => entry.path === 'scripts/format.py');
    expect(Buffer.from(script?.bytes as Uint8Array).equals(Buffer.from(fixtureBytes('v1', 'scripts/format.py')))).toBe(
      true,
    );

    const fetchRequests = api.requests.slice(beforeFetch);
    expect(fetchRequests.length).toBeGreaterThan(0);
    const v1Shas = new Set([v1.commitSha, ...v1.treeShaByDir.values(), ...v1.blobShaByPath.values()]);
    const v2OnlyShas = [...new Set([v2.commitSha, ...v2.treeShaByDir.values(), ...v2.blobShaByPath.values()])].filter(
      (sha) => !v1Shas.has(sha),
    );
    expect(v2OnlyShas.length).toBeGreaterThan(0);
    for (const request of fetchRequests) {
      expect(request.url.includes('commits/main')).toBe(false);
      for (const sha of v2OnlyShas) expect(request.url).not.toContain(sha);
    }
    expect(fetchRequests[0]?.url).toBe(`${GITHUB_SKILL_API_ORIGIN}${REPO_API_PREFIX}/git/commits/${v1.commitSha}`);
  });
});

// ---------------------------------------------------------------------------
// Fetch refusals: locator, tree entries, blobs, caps and validators
// ---------------------------------------------------------------------------

describe('fetchGitHubSkill refusals', () => {
  it('refuses an invalid sha without any request', async () => {
    const { repo } = rootRepo('v1');
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: 'deadbeef', path: '' }),
      'invalid-source',
      'sha-invalid',
    );
    expect(api.requests).toHaveLength(0);
  });

  it('refuses tree and blob locator forms', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const forms = [`${REPO_URL}/tree/main`, `${REPO_URL}/blob/main/SKILL.md`];
    for (const repository of forms) {
      expectFailure(
        await fetchPinned(api, { repository, sha: built.commitSha, path: '' }),
        'invalid-source',
        'locator-invalid',
      );
    }
    expect(api.requests).toHaveLength(0);
  });

  it('refuses invalid fetch paths without any request', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    for (const path of ['skills/../a', 'skills\\a', 'skills//a', 'a/b/./c']) {
      expectFailure(
        await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path }),
        'invalid-source',
        'path-invalid',
      );
    }
    expect(api.requests).toHaveLength(0);
  });

  it('reports path-not-found for an absent path segment or a file segment', async () => {
    const { repo, built } = monorepoRepo();
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/zzz' }),
      'invalid-source',
      'path-not-found',
    );
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/a/SKILL.md' }),
      'invalid-source',
      'path-not-found',
    );
  });

  it('refuses a symlink entry in the selected tree before fetching any blob', async () => {
    const { repo, built } = monorepoRepo();
    editEntries(repo, (entry) => entry.path.endsWith('references/release-checklist.md'), { mode: '120000' });
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/a' }),
      'unsupported-entry',
      'entry-symlink',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses a submodule entry in the selected tree', async () => {
    const { repo, built } = rootRepo('v1');
    appendRecursiveEntry(repo, built.rootTreeSha, {
      path: 'vendor',
      mode: '160000',
      type: 'commit',
      sha: 'b'.repeat(40),
    });
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'unsupported-entry',
      'entry-submodule',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses an unknown mode and an unknown entry type in the selected tree', async () => {
    const { repo: modeRepo, built: modeBuilt } = rootRepo('v1');
    editEntries(modeRepo, (entry) => entry.path === 'templates/release-note.md', { mode: '100664' });
    const modeApi = createFakeApi(modeRepo);
    expectFailure(
      await fetchPinned(modeApi, { repository: SLUG, sha: modeBuilt.commitSha, path: '' }),
      'unsupported-entry',
      'entry-mode',
    );
    expect(modeApi.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);

    const { repo: typeRepo, built: typeBuilt } = rootRepo('v1');
    appendRecursiveEntry(typeRepo, typeBuilt.rootTreeSha, {
      path: 'data/blob.bin',
      mode: '100644',
      type: 'weird',
      sha: 'c'.repeat(40),
      size: 4,
    });
    const typeApi = createFakeApi(typeRepo);
    expectFailure(
      await fetchPinned(typeApi, { repository: SLUG, sha: typeBuilt.commitSha, path: '' }),
      'unsupported-entry',
      'entry-type',
    );
    expect(typeApi.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses an unresolved Git LFS pointer file', async () => {
    const repo = newFakeRepo();
    const lfsPointer = utf8(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123456\n`,
    );
    const files: RepoFile[] = [...fixtureFiles('v1', ''), { path: 'assets/model.bin', bytes: lfsPointer }];
    const built = addVersion(repo, files, 'lfs');
    repo.refs.set('main', built.commitSha);
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'unsupported-entry',
      'entry-lfs-pointer',
    );
    const lfsBlobSha = built.blobShaByPath.get('assets/model.bin') as string;
    expect(api.requests.some((request) => request.url.endsWith(`/git/blobs/${lfsBlobSha}`))).toBe(true);
  });

  it('refuses a blob whose response sha differs from the entry sha', async () => {
    const { repo, built } = rootRepo('v1');
    const targetSha = built.blobShaByPath.get('scripts/format.py') as string;
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/git/blobs/${targetSha}`) {
        return jsonResponse({
          sha: 'f'.repeat(40),
          encoding: 'base64',
          content: Buffer.from(fixtureBytes('v1', 'scripts/format.py')).toString('base64'),
        });
      }
      return undefined;
    });
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'digest-mismatch',
      'blob-sha-mismatch',
    );
  });

  it('refuses a blob whose decoded bytes do not hash to the entry sha', async () => {
    const { repo, built } = rootRepo('v1');
    const targetSha = built.blobShaByPath.get('scripts/format.py') as string;
    const tampered = new Uint8Array(fixtureBytes('v1', 'scripts/format.py'));
    tampered[0] = (tampered[0] as number) ^ 0xff;
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/git/blobs/${targetSha}`) {
        return jsonResponse({
          sha: targetSha,
          encoding: 'base64',
          content: Buffer.from(tampered).toString('base64'),
        });
      }
      return undefined;
    });
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'digest-mismatch',
      'blob-sha-mismatch',
    );
  });

  it('refuses a listed file over the per-file cap before fetching blobs', async () => {
    const { repo, built } = rootRepo('v1');
    editEntries(repo, (entry) => entry.path === 'assets/badge.png', { size: SKILL_TREE_MAX_FILE_BYTES + 1 });
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'limit-exceeded',
      'file-too-large',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses a decoded blob over the per-file cap even when the listed size lies', async () => {
    const repo = newFakeRepo();
    const oversized = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES + 1);
    oversized[0] = 7;
    const files: RepoFile[] = [...fixtureFiles('v1', ''), { path: 'assets/huge.bin', bytes: oversized }];
    const built = addVersion(repo, files, 'huge');
    repo.refs.set('main', built.commitSha);
    editEntries(repo, (entry) => entry.path === 'assets/huge.bin', { size: 16 });
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'limit-exceeded',
      'file-too-large',
    );
  });

  it('refuses a lying blob size at decode time and requests no further blobs', async () => {
    const { repo, built } = rootRepo('v1');
    const oversized = new Uint8Array(SKILL_TREE_MAX_FILE_BYTES);
    oversized[0] = 7;
    const hugeSha = gitBlobSha1(oversized);
    for (let index = 0; index < 10; index += 1) {
      appendRecursiveEntry(repo, built.rootTreeSha, {
        path: `A-huge-${index}.bin`,
        mode: '100644',
        type: 'blob',
        sha: hugeSha,
        size: 1,
      });
    }
    const payload = Buffer.from(oversized).toString('base64');
    const api = createFakeApi(repo, (url) => {
      if (url.pathname === `${REPO_API_PREFIX}/git/blobs/${hugeSha}`) {
        return jsonResponse({ sha: hugeSha, encoding: 'base64', content: payload });
      }
      return undefined;
    });
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'invalid-source',
      'source-malformed',
    );
    const blobRequests = requestPaths(api).filter((path) => path.includes('/git/blobs/'));
    expect(blobRequests).toEqual([`${REPO_API_PREFIX}/git/blobs/${hugeSha}`]);
  });

  it('refuses a listing whose total listed size is over the tree total cap', async () => {
    const { repo, built } = rootRepo('v1');
    for (let index = 0; index < 9; index += 1) {
      appendRecursiveEntry(repo, built.rootTreeSha, {
        path: `assets/part-${index}.bin`,
        mode: '100644',
        type: 'blob',
        sha: sha1Hex(`part:${index}`),
        size: SKILL_TREE_MAX_FILE_BYTES,
      });
    }
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'limit-exceeded',
      'total',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses a listing with more files than SKILL_TREE_MAX_FILES', async () => {
    const { repo, built } = rootRepo('v1');
    for (let index = 0; index < 1000; index += 1) {
      appendRecursiveEntry(repo, built.rootTreeSha, {
        path: `extra/file-${index}.md`,
        mode: '100644',
        type: 'blob',
        sha: sha1Hex(`extra:${index}`),
        size: 1,
      });
    }
    const api = createFakeApi(repo);
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'limit-exceeded',
      'too-many-files',
    );
    expect(api.requests.some((request) => request.url.includes('/git/blobs/'))).toBe(false);
  });

  it('refuses a selected tree listing marked truncated', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo, (url) => {
      if (url.searchParams.get('recursive') === '1') {
        const sha = url.pathname.split('/').pop() as string;
        return jsonResponse({ sha, tree: [], truncated: true });
      }
      return undefined;
    });
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: '' }),
      'limit-exceeded',
      'tree-truncated',
    );
  });

  it('returns validateSkillTree refusals unchanged: duplicate and missing SKILL.md', async () => {
    const repo = newFakeRepo();
    const built = addVersion(
      repo,
      [
        { path: 'skills/dup/SKILL.md', bytes: syntheticSkill('dup-skill') },
        { path: 'skills/dup/sub/SKILL.md', bytes: syntheticSkill('dup-skill') },
        { path: 'skills/nomd/references/notes.md', bytes: utf8('# Notes\n') },
      ],
      'validators',
    );
    repo.refs.set('main', built.commitSha);
    const api = createFakeApi(repo);

    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/dup' }),
      'duplicate-skill-md',
      'skill-md-duplicate:sub/SKILL.md',
    );
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/nomd' }),
      'missing-skill-md',
      'skill-md-missing',
    );
  });

  it('returns parseSkillManifest refusals unchanged', async () => {
    const repo = newFakeRepo();
    const built = addVersion(
      repo,
      [
        { path: 'skills/no-name/SKILL.md', bytes: utf8('---\ndescription: Missing the name field.\n---\nBody\n') },
        { path: 'skills/no-fence/SKILL.md', bytes: utf8('# Just a heading\n') },
      ],
      'manifests',
    );
    repo.refs.set('main', built.commitSha);
    const api = createFakeApi(repo);

    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/no-name' }),
      'invalid-name',
      'name-missing',
    );
    expectFailure(
      await fetchPinned(api, { repository: SLUG, sha: built.commitSha, path: 'skills/no-fence' }),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
  });
});

// ---------------------------------------------------------------------------
// Module boundaries
// ---------------------------------------------------------------------------

describe('skill-github module boundaries', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'skill-packages', 'skill-github.ts'), 'utf8');

  it('uses no child process, filesystem, credential or environment reference', () => {
    expect(source).not.toContain('child_process');
    expect(source).not.toContain('node:fs');
    expect(source).not.toContain('authorization');
    expect(source).not.toContain('process.env');
    expect(source).not.toContain('githubusercontent');
    expect(source).not.toContain('codeload');
  });
});
