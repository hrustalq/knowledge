import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillFileDescriptor, SkillFileKind, SkillPackageErrorCode } from '@knowledge/contracts/ai/skills';
import {
  discoverGitHubSkill,
  fetchGitHubSkill,
  type GitHubFetch,
  type GitHubSkillContext,
  type GitHubSkillSourceResult,
} from '../src/skill-packages/skill-github.js';
import {
  parseSkillsShLocator,
  resolveSkillsShSkill,
  type ParsedSkillsShLocator,
  type ResolvedSkillsShSkill,
  type SkillsShResolution,
  type SkillsShResolveResult,
} from '../src/skill-packages/skill-skills-sh.js';
import type { SkillTreeEntry } from '../src/skill-packages/skill-tree.js';

/**
 * Acceptance spec for the skills.sh Agent Skill source resolver (#1910,
 * milestone 17 "Install and reuse Agent Skills across Knowledge agents",
 * Phase 2). Every network call goes through a fake `fetchImpl` backed by an
 * in-memory GitHub repository: real git blob SHA-1s, content-derived tree
 * SHAs, base64 blob documents and commit refs. No test touches the network,
 * the database or Docker. Every recorded request is asserted to stay on
 * `https://api.github.com` (never the listing host or any other host) and to
 * carry no credential header.
 */

const OWNER = 'acme';
const REPO = 'skills';
const SLUG = `${OWNER}/${REPO}`;
const REPO_URL = `https://github.com/${OWNER}/${REPO}`;
const REPO_API_PREFIX = `/repos/${OWNER}/${REPO}`;
const LISTING_URL = `https://skills.sh/${OWNER}/${REPO}/release-notes`;

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const V1_DIGEST = '99af8ad1871e4568eab1405d0e5ebefffa865ed4d872f3bd756b6d03988bc2c5';

interface ExpectedFixture {
  name: string;
  versions: Record<
    'v1' | 'v2',
    {
      files: Array<{
        path: string;
        kind: SkillFileKind;
        size: number;
        sha256: string;
        mediaType: string;
        executable: boolean;
      }>;
    }
  >;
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
    files.push({
      path,
      bytes: new Uint8Array(readFileSync(join(root, descriptor.path))),
      executable: descriptor.executable,
    });
  }
  return files;
}

function fixtureBytes(version: 'v1' | 'v2', path: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_ROOT, version, 'release-notes', path)));
}

/** The validated entries the GitHub adapter returns for the fixture at a package root. */
function expectedEntries(version: 'v1' | 'v2'): SkillTreeEntry[] {
  return [...expected.versions[version].files]
    .sort((a, b) => compareUtf8(a.path, b.path))
    .map((descriptor) => ({
      path: descriptor.path,
      type: 'file' as const,
      bytes: fixtureBytes(version, descriptor.path),
      executable: descriptor.executable,
    }));
}

/** The manifest file descriptors the tree validator produces for the fixture. */
function expectedManifestFiles(version: 'v1' | 'v2'): SkillFileDescriptor[] {
  return [...expected.versions[version].files]
    .sort((a, b) => compareUtf8(a.path, b.path))
    .map((descriptor) => ({
      path: descriptor.path,
      kind: descriptor.kind,
      size: descriptor.size,
      sha256: descriptor.sha256,
      mediaType: descriptor.mediaType,
      executable: descriptor.executable,
    }));
}

function syntheticSkill(name: string): Uint8Array {
  return utf8(`---\nname: ${name}\ndescription: Synthetic skill for the skills.sh resolver spec.\n---\n# ${name}\n`);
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
 * content-derived tree SHA per directory. Returns the commit SHA and lookup
 * maps so a test can assert exactly which tree/blob SHAs were requested.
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

/**
 * Every recorded request must stay on the GitHub API origin: this is also the
 * proof that no request ever reaches skills.sh or any other host.
 */
function expectSafeRequests(api: FakeApi): void {
  for (const request of api.requests) {
    const url = new URL(request.url);
    expect(url.origin).toBe('https://api.github.com');
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('api.github.com');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(url.port).toBe('');
    expect(url.hostname.endsWith('skills.sh')).toBe(false);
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

// ---------------------------------------------------------------------------
// Subject helpers and repositories
// ---------------------------------------------------------------------------

type ExtraContext = Partial<Omit<GitHubSkillContext, 'fetchImpl'>>;

async function resolve(
  api: FakeApi,
  input: { listingUrl?: string; repository?: string; skill?: string },
  extra?: ExtraContext,
): Promise<SkillsShResolveResult> {
  const result = await resolveSkillsShSkill(input, { fetchImpl: api.fetchImpl, ...extra });
  expectSafeRequests(api);
  return result;
}

function expectSuccess<T>(result: GitHubSkillSourceResult<T>): T {
  if (!result.ok) throw new Error(`expected success, got ${result.code} / ${result.reason}`);
  return result.value;
}

function expectFailure(
  result: GitHubSkillSourceResult<unknown>,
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

function expectLocator(input: { listingUrl?: string; repository?: string; skill?: string }): ParsedSkillsShLocator {
  const result = parseSkillsShLocator(input);
  if (!result.ok) throw new Error(`expected a locator, got ${result.code} / ${result.reason}`);
  return result.value;
}

function expectResolved(result: SkillsShResolveResult): ResolvedSkillsShSkill {
  const resolution = expectSuccess<SkillsShResolution>(result);
  if (resolution.status !== 'resolved') throw new Error(`expected a resolved skill, got ${resolution.status}`);
  return resolution.value;
}

function expectChoices(
  result: SkillsShResolveResult,
): Extract<SkillsShResolution, { status: 'choices' }> {
  const resolution = expectSuccess<SkillsShResolution>(result);
  if (resolution.status !== 'choices') throw new Error(`expected candidate choices, got ${resolution.status}`);
  return resolution;
}

/** Repo with the shared v1 fixture at the repository root, on `main`. */
function rootRepo(version: 'v1' | 'v2' = 'v1'): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const built = addVersion(repo, fixtureFiles(version, ''), `root-${version}`);
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with the v1 fixture at `skills/some-dir` — the folder name differs from the declared name. */
function differentFolderRepo(): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const built = addVersion(repo, fixtureFiles('v1', 'skills/some-dir'), 'different-folder');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

/** Repo with two package folders whose SKILL.md both declare `name: release-notes`. */
function ambiguousRepo(): { repo: FakeRepo; built: FakeVersion } {
  const repo = newFakeRepo();
  const files: RepoFile[] = [
    ...fixtureFiles('v1', 'skills/one'),
    { path: 'skills/two/SKILL.md', bytes: syntheticSkill('release-notes') },
    { path: 'skills/two/references/notes.md', bytes: utf8('# Notes\n') },
  ];
  const built = addVersion(repo, files, 'ambiguous');
  repo.refs.set('main', built.commitSha);
  return { repo, built };
}

// ---------------------------------------------------------------------------
// Locator parsing (pure)
// ---------------------------------------------------------------------------

describe('parseSkillsShLocator', () => {
  it('accepts skills.sh and www listing URLs, trailing slash, query and hash, retaining the URL as supplied', () => {
    expect(expectLocator({ listingUrl: LISTING_URL })).toEqual({
      listingUrl: LISTING_URL,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });

    const wwwWithExtras = 'https://www.skills.sh/vercel-labs/agent-skills/vercel-react-best-practices/?tab=install#usage';
    expect(expectLocator({ listingUrl: wwwWithExtras })).toEqual({
      listingUrl: wwwWithExtras,
      owner: 'vercel-labs',
      repo: 'agent-skills',
      skill: 'vercel-react-best-practices',
    });

    const withQueryAndHash = `https://skills.sh/${SLUG}/release-notes?ref=main#readme`;
    const parsed = expectLocator({ listingUrl: withQueryAndHash });
    expect(parsed.listingUrl).toBe(withQueryAndHash);
    expect(parsed.skill).toBe('release-notes');

    // A `://` inside the query must not be read as the authority: the path is still the listing path.
    const queryWithForeignUrl = `https://skills.sh/${SLUG}/release-notes?url=https://example.org/other/repo/second`;
    expect(expectLocator({ listingUrl: queryWithForeignUrl })).toEqual({
      listingUrl: queryWithForeignUrl,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });

    // URL schemes are case-insensitive, so the anchored prefix check accepts an upper-case scheme too.
    const upperScheme = 'HTTPS://skills.sh/acme/skills/release-notes';
    expect(expectLocator({ listingUrl: upperScheme })).toEqual({
      listingUrl: upperScheme,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });

    const withTrailingSlash = `https://skills.sh/${SLUG}/release-notes/`;
    expect(expectLocator({ listingUrl: withTrailingSlash })).toEqual({
      listingUrl: withTrailingSlash,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });

    // WHATWG treats a backslash as a path separator for https, so the aligned raw path is the same three segments.
    const withBackslashPath = 'https://skills.sh\\acme\\skills\\release-notes';
    expect(expectLocator({ listingUrl: withBackslashPath })).toEqual({
      listingUrl: withBackslashPath,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });
  });

  it('preserves repository case from both the listing URL and the repository form', () => {
    expect(expectLocator({ listingUrl: 'https://skills.sh/Acme/Skills/release-notes' })).toEqual({
      listingUrl: 'https://skills.sh/Acme/Skills/release-notes',
      owner: 'Acme',
      repo: 'Skills',
      skill: 'release-notes',
    });
    expect(expectLocator({ repository: 'https://github.com/Acme/Skills.git', skill: 'release-notes' })).toEqual({
      listingUrl: null,
      owner: 'Acme',
      repo: 'Skills',
      skill: 'release-notes',
    });
  });

  it('accepts owner/repo and GitHub repository URLs with skill as one form', () => {
    expect(expectLocator({ repository: SLUG, skill: 'release-notes' })).toEqual({
      listingUrl: null,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });
    const repositoryForms = [
      REPO_URL,
      `${REPO_URL}.git`,
      `${REPO_URL}/`,
      `https://www.github.com/${SLUG}`,
      `https://www.github.com/${SLUG}.git`,
    ];
    for (const repository of repositoryForms) {
      expect(expectLocator({ repository, skill: 'release-notes' })).toEqual({
        listingUrl: null,
        owner: OWNER,
        repo: REPO,
        skill: 'release-notes',
      });
    }
  });

  it('accepts agreeing listing URL and repository form, retaining the listing URL', () => {
    expect(
      expectLocator({ listingUrl: LISTING_URL, repository: `${REPO_URL}.git`, skill: 'release-notes' }),
    ).toEqual({
      listingUrl: LISTING_URL,
      owner: OWNER,
      repo: REPO,
      skill: 'release-notes',
    });
  });

  it('refuses malformed listing slugs and paths with locator-invalid', () => {
    const longSlug = 'a'.repeat(65);
    const cases = [
      'https://skills.sh/acme/skills/Release-Notes',
      'https://skills.sh/acme/skills/release_notes',
      'https://skills.sh/acme/skills/-release-notes',
      'https://skills.sh/acme/skills/release-notes-',
      'https://skills.sh/acme/skills/release--notes',
      `https://skills.sh/acme/skills/${longSlug}`,
      'https://skills.sh/acme/skills/',
      'https://skills.sh/acme//release-notes',
      'https://skills.sh/acme/skills/release-notes/extra',
      'https://skills.sh/acme/skills',
      'https://skills.sh/acme/skills/release-notes//',
      'https://skills.sh',
      'https://skills.sh/',
      'https://skills.sh/acme/../skills/release-notes',
      'https://skills.sh/../acme/skills/release-notes',
      // A backslash ends the authority per WHATWG URL parsing, so the host followed by a backslash and userinfo leaves the userinfo in the path (four segments).
      ['https://skills.sh', '\\', '@evil.com/acme/skills/release-notes'].join(''),
      'https://skills.sh/acme/skills/release%2Fnotes',
      'https://skills.sh/acme/skills/%2e%2e',
      'https://skills.sh/acme/skills/release%00notes',
      'https://skills.sh/acme/skills/release%0Anotes',
      'https://skills.sh/acme/skills/release%5Cnotes',
      'skills.sh/acme/skills/release-notes',
      // A single-slash scheme is not the anchored https:// prefix; the `://` in the query must not become the authority.
      'https:/skills.sh/acme/skills/first?url=https://example.org/other/repo/second',
    ];
    for (const listingUrl of cases) {
      expectFailure(parseSkillsShLocator({ listingUrl }), 'invalid-source', 'locator-invalid');
    }
  });

  it('refuses other hosts, schemes, credentials, ports and command-looking strings', () => {
    const hostCases = [
      'http://skills.sh/acme/skills/release-notes',
      'https://skills.sh.evil.com/acme/skills/release-notes',
      'https://evilskills.sh/acme/skills/release-notes',
      'https://skills.sh./acme/skills/release-notes',
      'https://skills-sh.ai/acme/skills/release-notes',
      'https://skills.sh.evil.com.acme/skills/release-notes',
      'ftp://skills.sh/acme/skills/release-notes',
      // Userinfo naming the allowed host does not turn the actual host into the listing host.
      ['https://skills.sh', '@evil.com/acme/skills/release-notes'].join(''),
    ];
    for (const listingUrl of hostCases) {
      expectFailure(parseSkillsShLocator({ listingUrl }), 'invalid-source', 'host-not-allowed');
    }

    const invalidCases = [
      'https://user:pass@skills.sh/acme/skills/release-notes',
      'https://user@skills.sh/acme/skills/release-notes',
      'https://skills.sh:8443/acme/skills/release-notes',
      'npx skills add vercel-labs/agent-skills',
      'npx skills add https://skills.sh/acme/skills/release-notes',
      ' skills.sh/acme/skills/release-notes',
      'https://skills.sh/acme/skills/release notes',
      'https://skills.sh/acme/skills/release-notes\n',
      'curl https://skills.sh/acme/skills/release-notes',
    ];
    for (const listingUrl of invalidCases) {
      expectFailure(parseSkillsShLocator({ listingUrl }), 'invalid-source', 'locator-invalid');
    }
  });

  it('refuses repository-form misuse: tree/blob links, bad slug, missing pair and bad repository', () => {
    expectFailure(
      parseSkillsShLocator({ repository: `${REPO_URL}/tree/main/skills/some-dir`, skill: 'release-notes' }),
      'invalid-source',
      'locator-invalid',
    );
    expectFailure(
      parseSkillsShLocator({ repository: `${REPO_URL}/blob/main/skills/some-dir/SKILL.md`, skill: 'release-notes' }),
      'invalid-source',
      'locator-invalid',
    );

    const badSlugs = [
      'Release-Notes',
      'release_notes',
      '-release-notes',
      'release-notes-',
      'release--notes',
      '',
      'a'.repeat(65),
    ];
    for (const skill of badSlugs) {
      expectFailure(parseSkillsShLocator({ repository: SLUG, skill }), 'invalid-source', 'locator-invalid');
    }

    expectFailure(parseSkillsShLocator({ repository: SLUG }), 'invalid-source', 'locator-invalid');
    expectFailure(parseSkillsShLocator({ skill: 'release-notes' }), 'invalid-source', 'locator-invalid');
    expectFailure(parseSkillsShLocator({ listingUrl: LISTING_URL, repository: SLUG }), 'invalid-source', 'locator-invalid');
    expectFailure(parseSkillsShLocator({}), 'invalid-source', 'locator-invalid');
    expectFailure(parseSkillsShLocator({ repository: 'acme', skill: 'release-notes' }), 'invalid-source', 'repository-invalid');
    expectFailure(
      parseSkillsShLocator({ repository: 'https://gitlab.com/acme/skills', skill: 'release-notes' }),
      'invalid-source',
      'host-not-allowed',
    );
  });

  it('refuses disagreeing listing URL and repository forms with input-conflict', () => {
    expectFailure(
      parseSkillsShLocator({ listingUrl: LISTING_URL, repository: 'other/skills', skill: 'release-notes' }),
      'invalid-source',
      'input-conflict',
    );
    expectFailure(
      parseSkillsShLocator({ listingUrl: LISTING_URL, repository: SLUG, skill: 'other-skill' }),
      'invalid-source',
      'input-conflict',
    );
    expectFailure(
      parseSkillsShLocator({ listingUrl: LISTING_URL, repository: 'acme/other', skill: 'other-skill' }),
      'invalid-source',
      'input-conflict',
    );
    // The two forms are compared literally: a different typed spelling is a conflict, not a guess.
    expectFailure(
      parseSkillsShLocator({
        listingUrl: 'https://skills.sh/Acme/Skills/release-notes',
        repository: SLUG,
        skill: 'release-notes',
      }),
      'invalid-source',
      'input-conflict',
    );
  });
});

// ---------------------------------------------------------------------------
// Input validation happens before any request
// ---------------------------------------------------------------------------

describe('resolveSkillsShSkill input validation', () => {
  it('refuses invalid locators before any discovery or fetch request', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const cases: Array<{ input: { listingUrl?: string; repository?: string; skill?: string }; reason: string }> = [
      { input: { listingUrl: 'https://skills.sh.evil.com/acme/skills/release-notes' }, reason: 'host-not-allowed' },
      { input: { listingUrl: 'http://skills.sh/acme/skills/release-notes' }, reason: 'host-not-allowed' },
      { input: { listingUrl: 'npx skills add vercel-labs/agent-skills' }, reason: 'locator-invalid' },
      { input: { listingUrl: 'https://skills.sh/acme/skills/Release-Notes' }, reason: 'locator-invalid' },
      { input: { repository: `${REPO_URL}/tree/main/skills/some-dir`, skill: 'release-notes' }, reason: 'locator-invalid' },
      { input: { listingUrl: LISTING_URL, repository: 'other/repo', skill: 'release-notes' }, reason: 'input-conflict' },
      {
        input: { listingUrl: 'https:/skills.sh/acme/skills/first?url=https://example.org/other/repo/second' },
        reason: 'locator-invalid',
      },
      { input: {}, reason: 'locator-invalid' },
    ];
    for (const item of cases) {
      const result = await resolveSkillsShSkill(item.input, { fetchImpl: api.fetchImpl });
      expectFailure(result, 'invalid-source', item.reason);
      expect(api.requests).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

describe('resolveSkillsShSkill', () => {
  it('resolves a slug whose SKILL.md name lives in a differently named folder from the pinned tree', async () => {
    const { repo, built } = differentFolderRepo();
    const api = createFakeApi(repo);
    const resolved = expectResolved(await resolve(api, { listingUrl: LISTING_URL }));

    expect(resolved.listingUrl).toBe(LISTING_URL);
    expect(resolved.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(resolved.sha).toBe(built.commitSha);
    expect(resolved.requestedRef).toBeNull();
    expect(resolved.ref).toBe('main');
    expect(resolved.path).toBe('skills/some-dir');
    expect(resolved.skillSlug).toBe('release-notes');
    expect(resolved.name).toBe('release-notes');
    expect(resolved.digest).toBe(V1_DIGEST);
    expect(resolved.entries).toEqual(expectedEntries('v1'));
    expect(resolved.manifest).toEqual({ files: expectedManifestFiles('v1'), digest: V1_DIGEST });
    expect(resolved.skill.metadata.name).toBe('release-notes');
    expect(resolved.skill.virtualRoot).toBe('release-notes');
    expect(resolved.skill.folderName).toBe('some-dir');
    expect(resolved.skill.warnings.map((warning) => warning.code)).toContain('folder-name-mismatch');

    // References, assets, scripts and agent config came from the selected root.
    expect(resolved.entries.map((entry) => entry.path)).toEqual([
      'LICENSE',
      'SKILL.md',
      'agents/openai.yaml',
      'assets/badge.png',
      'references/release-checklist.md',
      'scripts/format.py',
      'templates/release-note.md',
    ]);

    // The commit was resolved once, from the default branch; fetch used the pinned sha.
    const paths = requestPaths(api);
    expect(paths.filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`))).toEqual([
      `${REPO_API_PREFIX}/commits/main`,
    ]);
    expect(paths).toContain(`${REPO_API_PREFIX}/git/commits/${built.commitSha}`);
  });

  it('accepts the www host with trailing slash, query and fragment and keeps the listing URL verbatim', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const listingUrl = `https://www.skills.sh/${SLUG}/release-notes/?tab=install#usage`;
    const resolved = expectResolved(await resolve(api, { listingUrl }));

    expect(resolved.listingUrl).toBe(listingUrl);
    expect(resolved.path).toBe('skills/some-dir');
    expect(resolved.skillSlug).toBe('release-notes');
    expect(resolved.digest).toBe(V1_DIGEST);
  });

  it('resolves repository+skill input with listingUrl null', async () => {
    const { repo, built } = differentFolderRepo();
    const api = createFakeApi(repo);
    const resolved = expectResolved(
      await resolve(api, { repository: `https://github.com/${SLUG}.git`, skill: 'release-notes' }),
    );

    expect(resolved.listingUrl).toBeNull();
    expect(resolved.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(resolved.sha).toBe(built.commitSha);
    expect(resolved.path).toBe('skills/some-dir');
    expect(resolved.entries).toEqual(expectedEntries('v1'));
    expect(resolved.digest).toBe(V1_DIGEST);
  });

  it('accepts agreeing listing URL and repository form and retains the listing URL', async () => {
    const { repo, built } = differentFolderRepo();
    const api = createFakeApi(repo);
    const resolved = expectResolved(
      await resolve(api, { listingUrl: LISTING_URL, repository: SLUG, skill: 'release-notes' }),
    );

    expect(resolved.listingUrl).toBe(LISTING_URL);
    expect(resolved.sha).toBe(built.commitSha);
    expect(resolved.path).toBe('skills/some-dir');
  });

  it('resolves a repository-root package at path "" and matches the root candidate by declared name', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const resolved = expectResolved(await resolve(api, { listingUrl: LISTING_URL }));

    expect(resolved.path).toBe('');
    expect(resolved.sha).toBe(built.commitSha);
    expect(resolved.skillSlug).toBe('release-notes');
    expect(resolved.name).toBe('release-notes');
    expect(resolved.digest).toBe(V1_DIGEST);
    expect(resolved.entries).toEqual(expectedEntries('v1'));
    expect(resolved.skill.folderName).toBeNull();
    expect(resolved.skill.warnings.map((warning) => warning.code)).not.toContain('folder-name-mismatch');
  });

  it('returns skill-not-found for a wrong slug and stops after discovery with no package fetch', async () => {
    const { repo, built } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(api, { listingUrl: 'https://skills.sh/acme/skills/release-notez' });

    expectFailure(result, 'invalid-source', 'skill-not-found');
    // The refusal carries nothing echoed from the listing text.
    expect(result).toEqual({ ok: false, code: 'invalid-source', reason: 'skill-not-found' });
    expect(requestPaths(api)).toEqual([
      REPO_API_PREFIX,
      `${REPO_API_PREFIX}/commits/main`,
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/some-dir/SKILL.md') as string}`,
    ]);
  });

  it('returns skill-not-found for an explicit wrong skill name against a root-only package', async () => {
    const { repo, built } = rootRepo('v1');
    const api = createFakeApi(repo);
    const result = await resolve(api, { repository: SLUG, skill: 'release-notez' });

    expectFailure(result, 'invalid-source', 'skill-not-found');
    expect(requestPaths(api)).toEqual([
      REPO_API_PREFIX,
      `${REPO_API_PREFIX}/commits/main`,
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('SKILL.md') as string}`,
    ]);
  });

  it('returns choices for two folders declaring the same skill name without fetching either tree', async () => {
    const { repo, built } = ambiguousRepo();
    const api = createFakeApi(repo);
    const choices = expectChoices(await resolve(api, { listingUrl: LISTING_URL }));

    expect(choices.listingUrl).toBe(LISTING_URL);
    expect(choices.repository).toEqual({ owner: OWNER, repo: REPO });
    expect(choices.sha).toBe(built.commitSha);
    expect(choices.requestedRef).toBeNull();
    expect(choices.ref).toBe('main');
    expect(choices.skillSlug).toBe('release-notes');
    expect(choices.candidates).toEqual([
      { path: 'skills/one', name: 'release-notes', reason: null },
      { path: 'skills/two', name: 'release-notes', reason: null },
    ]);
    expect(requestPaths(api)).toEqual([
      REPO_API_PREFIX,
      `${REPO_API_PREFIX}/commits/main`,
      `${REPO_API_PREFIX}/git/commits/${built.commitSha}`,
      `${REPO_API_PREFIX}/git/trees/${built.rootTreeSha}?recursive=1`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/one/SKILL.md') as string}`,
      `${REPO_API_PREFIX}/git/blobs/${built.blobShaByPath.get('skills/two/SKILL.md') as string}`,
    ]);

    // The caller chooses a candidate and fetches it at the pinned sha.
    const fetched = await fetchGitHubSkill(
      { repository: SLUG, sha: choices.sha, path: 'skills/one' },
      { fetchImpl: api.fetchImpl },
    );
    expectSafeRequests(api);
    const chosen = expectSuccess(fetched);
    expect(chosen.path).toBe('skills/one');
    expect(chosen.sha).toBe(built.commitSha);
    expect(chosen.digest).toBe(V1_DIGEST);
    expect(chosen.entries).toEqual(expectedEntries('v1'));
    expect(chosen.skill.metadata.name).toBe('release-notes');
  });

  it('returns the same tree as a direct GitHub import byte for byte', async () => {
    const { repo, built } = differentFolderRepo();
    const skillsApi = createFakeApi(repo);
    const resolved = expectResolved(await resolve(skillsApi, { listingUrl: LISTING_URL }));
    expectSafeRequests(skillsApi);

    const directApi = createFakeApi(repo);
    const discovery = expectSuccess(await discoverGitHubSkill({ repository: SLUG }, { fetchImpl: directApi.fetchImpl }));
    const direct = expectSuccess(
      await fetchGitHubSkill(
        { repository: SLUG, sha: discovery.sha, path: 'skills/some-dir' },
        { fetchImpl: directApi.fetchImpl },
      ),
    );
    expectSafeRequests(directApi);

    expect(discovery.sha).toBe(built.commitSha);
    expect(discovery.candidates).toEqual([{ path: 'skills/some-dir', name: 'release-notes', reason: null }]);
    expect(resolved.sha).toBe(direct.sha);
    expect(resolved.repository).toEqual(direct.repository);
    expect(resolved.path).toBe(direct.path);
    expect(resolved.entries).toEqual(direct.entries);
    expect(resolved.manifest).toEqual(direct.manifest);
    expect(resolved.digest).toBe(direct.digest);
    expect(resolved.digest).toBe(V1_DIGEST);
    expect(resolved.skill).toEqual(direct.skill);
    expect(resolved.entries).toEqual(expectedEntries('v1'));
  });

  it('pins discovery sha once so a branch moving before the fetch cannot change the tree', async () => {
    const repo = newFakeRepo();
    const first = addVersion(repo, fixtureFiles('v1', 'skills/some-dir'), 'pin-v1');
    const second = addVersion(repo, fixtureFiles('v2', 'skills/some-dir'), 'pin-v2');
    repo.refs.set('main', first.commitSha);
    const api = createFakeApi(repo, (url) => {
      // Move the default branch as soon as discovery lists the first commit's tree.
      if (url.pathname === `${REPO_API_PREFIX}/git/trees/${first.rootTreeSha}`) {
        repo.refs.set('main', second.commitSha);
      }
      return undefined;
    });
    const resolved = expectResolved(await resolve(api, { listingUrl: LISTING_URL }));

    // The intercept fired during resolution: the default branch now names the second commit.
    expect(repo.refs.get('main')).toBe(second.commitSha);
    expect(resolved.sha).toBe(first.commitSha);
    expect(resolved.digest).toBe(V1_DIGEST);
    expect(resolved.path).toBe('skills/some-dir');
    expect(resolved.entries).toEqual(expectedEntries('v1'));
    const paths = requestPaths(api);
    expect(paths.filter((path) => path.startsWith(`${REPO_API_PREFIX}/commits/`))).toEqual([
      `${REPO_API_PREFIX}/commits/main`,
    ]);
    expect(paths.some((path) => path.includes(second.commitSha))).toBe(false);
  });

  it('returns limit-exceeded timeout when discovery and fetch together exceed the default deadline', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: LISTING_URL },
      { now: () => api.requests.length * 5000 },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    // The simulated clock reached the 60 s deadline during the pinned fetch: 12 requests, 60 s elapsed.
    expect(api.requests.length).toBe(12);
  });

  it('returns limit-exceeded timeout without starting the pinned fetch when discovery used the whole deadline', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: LISTING_URL },
      { now: () => api.requests.length * 13000 },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    // Discovery sent its five requests and returned at simulated t=65 s; no fetch request follows.
    expect(api.requests.length).toBe(5);
  });

  it('returns limit-exceeded timeout before skill-not-found when discovery consumed the deadline', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: 'https://skills.sh/acme/skills/release-notez' },
      { now: () => api.requests.length * 13000 },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests.length).toBe(5);
  });

  it('honours a caller totalDeadlineMs override across discovery and fetch', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: LISTING_URL },
      { limits: { totalDeadlineMs: 30_000 }, now: () => api.requests.length * 5000 },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests.length).toBe(6);
  });

  it('returns limit-exceeded timeout when the pinned fetch completes after the deadline', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: LISTING_URL },
      { now: () => api.requests.length * 3900 },
    );

    expectFailure(result, 'limit-exceeded', 'timeout');
    // The last of the 16 requests started at 58.5 s; the fetch returned at 62.4 s, past the 60 s budget.
    expect(api.requests.length).toBe(16);
  });

  it('resolves when the pinned fetch returns inside the deadline', async () => {
    const { repo } = differentFolderRepo();
    const api = createFakeApi(repo);
    const result = await resolve(
      api,
      { listingUrl: LISTING_URL },
      { now: () => api.requests.length * 3700 },
    );

    expectResolved(result);
    // The same 16-request resolution returns at 59.2 s, inside the 60 s budget.
    expect(api.requests.length).toBe(16);
  });

  it('returns a discovery refusal unchanged', async () => {
    const repo = newFakeRepo();
    const api = createFakeApi(repo);
    const result = await resolve(api, { listingUrl: LISTING_URL });

    expectFailure(result, 'invalid-source', 'ref-not-found');
    expect(requestPaths(api)).toEqual([REPO_API_PREFIX, `${REPO_API_PREFIX}/commits/main`]);
  });

  it('returns a pinned-fetch refusal unchanged', async () => {
    const { repo } = differentFolderRepo();
    editEntries(
      repo,
      (entry) => entry.type === 'blob' && entry.path.endsWith('release-checklist.md'),
      { mode: '120000' },
    );
    const api = createFakeApi(repo);
    const result = await resolve(api, { listingUrl: LISTING_URL });

    expectFailure(result, 'unsupported-entry', 'entry-symlink');
  });
});

// ---------------------------------------------------------------------------
// Module boundaries
// ---------------------------------------------------------------------------

describe('skill-skills-sh module boundaries', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'skill-packages', 'skill-skills-sh.ts'), 'utf8');

  it('uses no child process, filesystem, environment reference or package-manager invocation', () => {
    expect(source).not.toContain('child_process');
    expect(source).not.toContain('node:fs');
    expect(source).not.toContain('process.env');
    expect(source).not.toMatch(/\bnpx\b/);
    expect(source).not.toMatch(/\bnpm\b/);
    expect(source).not.toMatch(/\bexec(?:Sync|File|FileSync)?\s*\(/);
    expect(source).not.toMatch(/\bspawn(?:Sync)?\s*\(/);
    expect(source).not.toMatch(/\beval\s*\(/);
  });

  it('never fetches a listing-host URL and delegates every request to the GitHub adapter', () => {
    expect(source).not.toMatch(/https:\/\/(?:www\.)?skills\.sh/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toContain('safeFetch');
    expect(source).toContain('discoverGitHubSkill');
    expect(source).toContain('fetchGitHubSkill');
  });
});
