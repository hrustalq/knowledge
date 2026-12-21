/**
 * Consolidated review reproducer corpus for SKILLS HUB PR #1962 (issue #1911).
 *
 * Every reproducer from review passes 1-6 is recorded here as an input ->
 * expected verdict row so a later heuristic fix cannot silently regress an
 * earlier round. Groups:
 *   - rendered HTML companion extraction table (parseSkillsHubListing)
 *   - downloaded standalone SKILL.md table (resolveSkillsHubSkill)
 *   - resolver behaviour rows (choice, deadlines, registry records, locators)
 *   - HTML node pre-pass boundary table + construction spy + performance
 *
 * Pass 6 root-cause controls: double-bold reconstruction stays as the positive
 * control; local executables outrank interpreter basenames; command dot
 * segments normalize like links; spaced document filenames stay whole; equals
 * input flags and both redirect spellings are parsed; active-formatting counts
 * are maintained on stack changes.
 */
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
  parseSkillsHubListing,
  resolveSkillsHubChoice,
  resolveSkillsHubSkill,
  type SkillsHubResolveContext,
  type SkillsHubResolveValue,
} from '../src/skill-packages/skill-skills-hub.js';
import {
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
const REPO_API_PREFIX = `/repos/${OWNER}/${REPO}`;

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const HUB_FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'skills-hub');

/** Fixed deadline clock: every resolve reports this as `provenance.fetchedAt`. */
const CLOCK = 1_767_225_600_000;

const MULTI_SLUG = 'alirezarezvani-release-notes';
const MULTI_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${MULTI_SLUG}`;
const STANDALONE_SLUG = 'release-notes-standalone';
const STANDALONE_LISTING_URL = `${SKILLS_HUB_DEFAULT_ORIGIN}/skills/${STANDALONE_SLUG}`;

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: Array<{ path: string; executable: boolean; size: number; sha256: string }> }>;
}

const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;

const encoder = new TextEncoder();

function utf8(value: string): Uint8Array {
  return encoder.encode(value);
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

/**
 * Asserts every request stayed on the hosts this scenario may reach, over
 * https with no credentials or port, carried the fixed anonymous headers of
 * its host — and never an authorization, cookie or proxy-authorization header.
 */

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


function fixContext(api: FakeApi, extra?: Partial<SkillsHubResolveContext>): SkillsHubResolveContext {
  return { fetchImpl: api.fetchImpl, now: () => CLOCK, ...extra };
}


// ---------------------------------------------------------------------------
// Corpus helpers
// ---------------------------------------------------------------------------

async function resolveStandaloneContent(
  content: string | Uint8Array,
  listingHtml?: string,
): Promise<GitHubSkillSourceResult<SkillsHubResolveValue>> {
  const permalink = standalonePermalinkPath(STANDALONE_SLUG, '0.4.0');
  const tools = createApi({
    hub: (url) => {
      if (url.pathname === `/skills/${STANDALONE_SLUG}`) {
        return htmlResponse(listingHtml ?? readHubFixture('standalone-skill.html'));
      }
      if (url.pathname === permalink) {
        return jsonResponse({
          relativePath: 'SKILL.md',
          content: typeof content === 'string' ? content : Buffer.from(content).toString('utf8'),
        });
      }
      return undefined;
    },
  });
  return resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(tools));
}

async function resolveRepoBody(
  extraMarkdown: string,
  extraFiles: RepoFile[] = [],
): Promise<{ result: GitHubSkillSourceResult<SkillsHubResolveValue>; api: FakeApi }> {
  const { repo } = repoWithSkillMd(skillMdWith(extraMarkdown), extraFiles);
  const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
  const result = await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api));
  return { result, api };
}

const CORPUS_PARAGRAPH =
  '<p>Write release notes from a merged change list; run with <code>--dry-run</code> to preview.</p>';

function renderedListing(instructionHtml: string): string {
  return readHubFixture('standalone-skill.html').replace(CORPUS_PARAGRAPH, instructionHtml);
}

// ---------------------------------------------------------------------------
// Passes 1-6: rendered HTML companion extraction table
// ---------------------------------------------------------------------------

describe('Skills Hub review corpus: rendered HTML companion extraction', () => {
  const rows: Array<{ pass: string; comment: string; instruction: string; expected: string[] }> = [
    // Pass 4: relative links, run commands, external labels, local control.
    { pass: '4', comment: '5003938082 ./ link', instruction: '<p><a href="./references/absent.md">guide</a></p>', expected: ['references/absent.md'] },
    { pass: '4', comment: '5003938097 interpreter command', instruction: '<p>Run <code>python3 scripts/build.py</code>.</p>', expected: ['scripts/build.py'] },
    { pass: '4', comment: '5003938128 external label', instruction: '<p><a href="https://example.org/docs">references/guide.md</a></p>', expected: [] },
    { pass: '4', comment: '5003938128 external nested code label', instruction: '<p><a href="https://example.org/docs"><code>references/guide.md</code></a></p>', expected: [] },
    { pass: '4', comment: '5003938128 local link control', instruction: '<p><a href="references/guide.md">references/guide.md</a></p>', expected: ['references/guide.md'] },
    // Pass 5: direct commands, dot segments, images, pre blocks, output operands.
    { pass: '5', comment: '5005744926 direct ./ script --help', instruction: '<p>Run <code>./scripts/build.py --help</code>.</p>', expected: ['scripts/build.py'] },
    { pass: '5', comment: '5005744936 link ./ segment', instruction: '<p><a href="references/./release-checklist.md">checklist</a></p>', expected: ['references/release-checklist.md'] },
    { pass: '5', comment: '5005744936 link parent segment', instruction: '<p><a href="references/sub/../absent.md">guide</a></p>', expected: ['references/absent.md'] },
    { pass: '5', comment: '5005744936 consecutive dots filename', instruction: '<p><a href="references/release..notes.md">notes</a></p>', expected: ['references/release..notes.md'] },
    { pass: '5', comment: '5005744936 escape rejected', instruction: '<p><a href="../references/absent.md">outside</a></p>', expected: [] },
    { pass: '5', comment: '5005744951 image in external link', instruction: '<p><a href="https://example.org/docs"><img src="assets/icon.png" alt="badge"></a></p>', expected: ['assets/icon.png'] },
    { pass: '5', comment: '5005744951 external image ignored', instruction: '<p><img src="https://example.org/icon.png" alt="badge"></p>', expected: [] },
    { pass: '5', comment: '5005744959 pre code skipped', instruction: '<pre><code>python3 scripts/example.py</code></pre>', expected: [] },
    { pass: '5', comment: '5005744959 mixed pre plus inline', instruction: '<pre><code>python3 scripts/example.py</code></pre><p>Run <code>python3 scripts/build.py</code>.</p>', expected: ['scripts/build.py'] },
    { pass: '5', comment: '5005744969 output flag separate', instruction: '<p>Run <code>python3 scripts/format.py --output assets/result.txt</code>.</p>', expected: ['scripts/format.py'] },
    { pass: '5', comment: '5005744969 output flag equals', instruction: '<p>Run <code>scripts/format.py --output=assets/result.txt</code>.</p>', expected: ['scripts/format.py'] },
    // Pass 6: local executable precedence, command dot segments, spaced docs, input flags, redirects.
    { pass: '6', comment: '5006068238 local uv executable', instruction: '<p>Run <code>scripts/uv</code>.</p>', expected: ['scripts/uv'] },
    { pass: '6', comment: '5006068238 local python executable --help', instruction: '<p>Run <code>./scripts/python --help</code>.</p>', expected: ['scripts/python'] },
    { pass: '6', comment: '5006068246 command dot segment', instruction: '<p>Run <code>bash -e ./scripts/./build.sh</code>.</p>', expected: ['scripts/build.sh'] },
    { pass: '6', comment: '5006068252 spaced ./ document', instruction: '<p>Read <code>./references/guide v1.md</code>.</p>', expected: ['references/guide v1.md'] },
    { pass: '6', comment: '5006068252 spaced hyphen document', instruction: '<p>Read <code>references/guide - v1.md</code>.</p>', expected: ['references/guide - v1.md'] },
    { pass: '6', comment: '5006068271 input flag equals', instruction: '<p>Run <code>scripts/format.py --input=assets/missing.json</code>.</p>', expected: ['assets/missing.json', 'scripts/format.py'] },
    { pass: '6', comment: '5006068271 input flag space', instruction: '<p>Run <code>scripts/format.py --input assets/missing.json</code>.</p>', expected: ['assets/missing.json', 'scripts/format.py'] },
    { pass: '6', comment: '5006068281 output redirect spaced', instruction: '<p>Run <code>python3 scripts/format.py &gt; assets/result.txt</code>.</p>', expected: ['scripts/format.py'] },
    { pass: '6', comment: '5006068281 output redirect attached', instruction: '<p>Run <code>python3 scripts/format.py &gt;assets/result.txt</code>.</p>', expected: ['scripts/format.py'] },
    { pass: '6', comment: '5006068281 input redirect attached', instruction: '<p>Run <code>python3 scripts/format.py &lt;assets/source.txt</code>.</p>', expected: ['assets/source.txt', 'scripts/format.py'] },
    { pass: '6', comment: '5006068281 input redirect spaced', instruction: '<p>Run <code>python3 scripts/format.py &lt; assets/source.txt</code>.</p>', expected: ['assets/source.txt', 'scripts/format.py'] },
  ];
  it.each(rows)('pass $pass $comment -> $expected', ({ instruction, expected }) => {
    const listed = expectSuccess(
      parseSkillsHubListing({ html: renderedListing(instruction), listingUrl: STANDALONE_LISTING_URL }),
    );
    expect(listed.companionPaths).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Passes 1-6: downloaded standalone SKILL.md verdicts
// ---------------------------------------------------------------------------

describe('Skills Hub review corpus: downloaded standalone SKILL.md', () => {
  const rows: Array<{ pass: string; comment: string; body: string; verdict: 'preview' | 'missing-companions' }> = [
    { pass: '1', comment: '5001187026 downloaded v1 declares companions', body: skillMdText('v1'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938082 ./ link', body: standaloneSkillMd('Read [guide](./references/absent.md).'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938097 interpreter command', body: standaloneSkillMd('Run `python3 scripts/build.py`.'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938113 reference link', body: standaloneSkillMd('[guide][g]\n\n[g]: references/absent.md'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938113 angle link', body: standaloneSkillMd('See [guide](<references/angle.md>).'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938113 balanced parens missing', body: standaloneSkillMd('See [guide](references/guide(v1).md).'), verdict: 'missing-companions' },
    { pass: '4', comment: '5003938113 fenced example skipped', body: standaloneSkillMd('```md\n[guide](references/fenced.md)\n```\n\nKeep it short.'), verdict: 'preview' },
    { pass: '4', comment: '5003938128 external Markdown label ignored', body: standaloneSkillMd('[references/guide.md](https://example.org/docs)'), verdict: 'preview' },
    { pass: '4', comment: '5003938128 local Markdown link control', body: standaloneSkillMd('[guide](references/guide.md)'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744926 direct script --help', body: standaloneSkillMd('Run `./scripts/build.py --help`.'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744936 parent segment', body: standaloneSkillMd('See [guide](references/sub/../absent.md).'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744936 consecutive dots filename', body: standaloneSkillMd('See [notes](references/release..notes.md).'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744936 escape rejected', body: standaloneSkillMd('See [outside](../references/absent.md).'), verdict: 'preview' },
    { pass: '5', comment: '5005744936 nested escape rejected', body: standaloneSkillMd('See [outside](references/../../absent.md).'), verdict: 'preview' },
    { pass: '5', comment: '5005744951 image in external link', body: standaloneSkillMd('[![badge](assets/icon.png)](https://example.org/docs)'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744951 external image ignored', body: standaloneSkillMd('![badge](https://example.org/icon.png)'), verdict: 'preview' },
    { pass: '5', comment: '5005744969 output flag', body: standaloneSkillMd('Run `python3 scripts/format.py --output assets/result.txt`.'), verdict: 'missing-companions' },
    { pass: '5', comment: '5005744969 double-bold control untouched', body: standaloneSkillMd('Keep this short.'), verdict: 'preview' },
    { pass: '6', comment: '5006068238 local uv executable', body: standaloneSkillMd('Run `scripts/uv`.'), verdict: 'missing-companions' },
    { pass: '6', comment: '5006068238 local python executable', body: standaloneSkillMd('Run `./scripts/python --help`.'), verdict: 'missing-companions' },
    { pass: '6', comment: '5006068246 command dot segment', body: standaloneSkillMd('Run `bash -e ./scripts/./build.sh`.'), verdict: 'missing-companions' },
    { pass: '6', comment: '5006068252 spaced ./ document', body: standaloneSkillMd('Read `./references/guide v1.md`.'), verdict: 'missing-companions' },
    { pass: '6', comment: '5006068252 spaced hyphen document', body: standaloneSkillMd('Read `references/guide - v1.md`.'), verdict: 'missing-companions' },
    { pass: '6', comment: '5006068271 input flag equals', body: standaloneSkillMd('Run `scripts/format.py --input=assets/missing.json`.'), verdict: 'missing-companions' },
  ];
  it.each(rows)('pass $pass $comment -> $verdict', async ({ body, verdict }) => {
    const result = await resolveStandaloneContent(body);
    if (verdict === 'preview') {
      const value = expectSuccess(result);
      expect(value.status).toBe('standalone-preview');
    } else {
      expectFailure(result, 'invalid-source', 'missing-companions');
    }
  });

  it('pass 1 5001187026 self-contained bytes still preview', async () => {
    const value = expectSuccess(await resolveStandaloneContent(selfContainedSkillMd()));
    expect(value.status).toBe('standalone-preview');
  });
});

// ---------------------------------------------------------------------------
// Passes 1-6: resolver, registry, choice and deadline behaviour
// ---------------------------------------------------------------------------

describe('Skills Hub review corpus: resolver behaviour', () => {
  it('pass 1 5001187019 missing pinned package script -> missing-companions', async () => {
    const { repo } = multiSkillRepoMissing('scripts/format.py');
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    expectFailure(
      await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(api)),
      'invalid-source',
      'missing-companions',
    );
  });

  it('pass 1 5001187033 + pass 4 5003938182 malformed locator rows reject with zero requests', async () => {
    const bad = [
      'https://skills-hub.ai?next=/skills/release-notes',
      'https://skills-hub.ai#foo/skills/release-notes',
      'https://skills-hub.ai\\\\skills\\\\release-notes',
      'https:/skills-hub.ai:443/a/../skills/release-notes?site=https://example.org/skills/release-notes',
    ];
    for (const listingUrl of bad) {
      const api = createApi({});
      expectFailure(
        await resolveSkillsHubSkill({ listingUrl }, fixContext(api)),
        'invalid-source',
        'locator-invalid',
      );
      expect(api.requests).toHaveLength(0);
    }
  });

  it('pass 1 5001187039 shared whole-call deadline across discovery and fetch', async () => {
    const { repo } = multiSkillRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const result = await resolveSkillsHubSkill(
      { listingUrl: MULTI_LISTING_URL },
      fixContext(api, { now: () => CLOCK + api.requests.length * 4000 }),
    );
    expectFailure(result, 'limit-exceeded', 'timeout');
    expect(api.requests.length).toBeLessThanOrEqual(16);
  });

  it('pass 1 5001187045 malformed registry version -> source-malformed, one request', async () => {
    const html = readHubFixture('standalone-skill.html').replace(
      '"softwareVersion":"0.4.0"',
      `"softwareVersion":${JSON.stringify('\ud800')}`,
    );
    const api = createApi({ hub: listingRoute(`/skills/${STANDALONE_SLUG}`, html) });
    expectFailure(
      await resolveSkillsHubSkill({ slug: STANDALONE_SLUG }, fixContext(api)),
      'invalid-source',
      'source-malformed',
    );
    expect(api.requests).toHaveLength(1);
  });

  it('pass 1 conversation name mismatch on direct link and standalone preview', async () => {
    const { repo } = multiSkillRepo();
    const directHtml = readHubFixture('multi-skill-repo.html').replace(
      'href="https://github.com/acme/skills"',
      'href="https://github.com/acme/skills/tree/main/skills/b"',
    );
    const directApi = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, directHtml) });
    expectFailure(
      await resolveSkillsHubSkill({ listingUrl: MULTI_LISTING_URL }, fixContext(directApi)),
      'invalid-source',
      'skill-name-mismatch',
    );
    const standalone = await resolveStandaloneContent(syntheticSkill('other-skill'));
    expectFailure(standalone, 'invalid-source', 'skill-name-mismatch');
  });

  it('pass 1 conversation conflicting source links stop before GitHub', async () => {
    const { repo } = multiSkillRepo();
    const html = readHubFixture('multi-skill-repo.html').replace(
      '<div class="sp-repo">',
      '<div class="sp-repo"><a href="https://github.com/other/repo">Other</a></div><div class="sp-repo">',
    );
    const api = createApi({ repo, hub: listingRoute(`/skills/${MULTI_SLUG}`, html) });
    expectFailure(
      await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)),
      'invalid-source',
      'listing-layout-changed',
    );
    expect(api.requests).toHaveLength(1);
    expect(githubRequests(api)).toHaveLength(0);
  });

  it('pass 2 P1 262144-byte bracket manifest stays bounded', async () => {
    const base = '---\nname: release-notes\ndescription: Bracket bomb.\n---\n\n';
    const body = `${base}${'['.repeat(200_000)}`;
    const started = performance.now();
    const result = await resolveStandaloneContent(body);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    expect(result.ok).toBe(true);
  });

  it('pass 4 5003938064 folder choice validates pinned alpha/beta without branch redrive', async () => {
    const { repo } = ambiguousRepoMissingBeta('scripts/format.py');
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)));
    expect(value.status).toBe('choices');
    if (value.status !== 'choices') return;
    expect(value.companionPaths).toEqual(['references/release-checklist.md', 'scripts/format.py']);
    const picked = createApi({ repo });
    expectSuccess(await resolveSkillsHubChoice(value, 'skills/alpha', fixContext(picked)));
    expectFailure(
      await resolveSkillsHubChoice(value, 'skills/beta', fixContext(picked)),
      'invalid-source',
      'missing-companions',
    );
    expect(requestPaths(picked)).not.toContain(`${REPO_API_PREFIX}/commits/main`);
  });

  it('pass 4 5003938082 + 5003938128 GitHub relative, percent and external-label links', async () => {
    expectFailure(
      (await resolveRepoBody('Read [guide](./references/absent.md).')).result,
      'invalid-source',
      'missing-companions',
    );
    const present = await resolveRepoBody('Read [guide](references/guide%20v1.md).', [
      { path: 'skills/a/references/guide v1.md', bytes: utf8('# Guide\n') },
    ]);
    expect(expectSuccess(present.result).status).toBe('resolved');
    const externalLabel = await resolveRepoBody('See [references/guide.md](https://example.org/docs).');
    expect(expectSuccess(externalLabel.result).status).toBe('resolved');
  });

  it('pass 4 5003938113 + pass 5 5005744936 link destinations against manifest', async () => {
    const balanced = await resolveRepoBody('See [guide](references/guide(v1).md).', [
      { path: 'skills/a/references/guide(v1).md', bytes: utf8('# Guide\n') },
    ]);
    expect(expectSuccess(balanced.result).status).toBe('resolved');
    const dot = await resolveRepoBody('See [checklist](references/./release-checklist.md).');
    expect(expectSuccess(dot.result).status).toBe('resolved');
    const consecutive = await resolveRepoBody('See [notes](references/release..notes.md).', [
      { path: 'skills/a/references/release..notes.md', bytes: utf8('# Notes\n') },
    ]);
    expect(expectSuccess(consecutive.result).status).toBe('resolved');
    const reference = await resolveRepoBody('[guide][g]\n\n[g]: references/absent.md');
    expectFailure(reference.result, 'invalid-source', 'missing-companions');
  });

  it('pass 4 5003938142 conflicting and duplicate registry JSON-LD records', () => {
    const base = readHubFixture('multi-skill-repo.html');
    const marker =
      '<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"release-notes"';
    const start = base.indexOf(marker);
    const end = base.indexOf('</script>', start) + '</script>'.length;
    const record = base.slice(start, end);
    expectSuccess(
      parseSkillsHubListing({ html: base.replace(record, `${record}${record}`), listingUrl: MULTI_LISTING_URL }),
    );
    const conflict = record
      .replace('"name":"release-notes"', '"name":"other-skill"')
      .replace('"softwareVersion":"1.4.2"', '"softwareVersion":"6.0.0"');
    for (const html of [
      base.replace(record, `${conflict}${record}`),
      base.replace(record, `${record}${conflict}`),
    ]) {
      expectFailure(
        parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }),
        'invalid-source',
        'listing-layout-changed',
      );
    }
  });

  it('pass 4 5003938172 many ordinary comments scan linearly', () => {
    const body = `<html><head></head><body>${'<!-- ordinary comment -->'.repeat(4000)}</body></html>`;
    const started = performance.now();
    expect(exceedsListingNodeLimit(body, 20_000)).toBe(false);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it('pass 5 5005744979 choice deadline expires after fetch/validation', async () => {
    const { repo } = ambiguousRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const value = expectSuccess(await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api)));
    expect(value.status).toBe('choices');
    if (value.status !== 'choices') return;
    const picked = createApi({ repo });
    expectFailure(
      await resolveSkillsHubChoice(value, 'skills/alpha', fixContext(picked, { now: () => picked.requests.length * 5715 })),
      'limit-exceeded',
      'timeout',
    );
  });

  it('pass 6 resolver repository cases: local executables, dot commands, spaced docs, input flags, redirects', async () => {
    const presentCases: Array<{ body: string; files: RepoFile[] }> = [
      { body: 'Run `scripts/uv`.', files: [{ path: 'skills/a/scripts/uv', bytes: utf8('#!/bin/sh\n'), executable: true }] },
      { body: 'Run `./scripts/python --help`.', files: [{ path: 'skills/a/scripts/python', bytes: utf8('#!/bin/sh\n'), executable: true }] },
      { body: 'Run `bash -e ./scripts/./build.sh`.', files: [{ path: 'skills/a/scripts/build.sh', bytes: utf8('#!/bin/sh\n'), executable: true }] },
      { body: 'Read `./references/guide v1.md`.', files: [{ path: 'skills/a/references/guide v1.md', bytes: utf8('# Guide\n') }] },
      { body: 'Read `references/guide - v1.md`.', files: [{ path: 'skills/a/references/guide - v1.md', bytes: utf8('# Guide\n') }] },
      { body: 'Run `scripts/format.py --input=assets/input.json`.', files: [{ path: 'skills/a/assets/input.json', bytes: utf8('{}\n') }] },
      { body: 'Run `python3 scripts/format.py > assets/result.txt`.', files: [] },
      { body: 'Run `python3 scripts/format.py >assets/result.txt`.', files: [] },
      { body: 'Run `python3 scripts/format.py <assets/source.txt`.', files: [{ path: 'skills/a/assets/source.txt', bytes: utf8('source\n') }] },
      { body: 'Run `python3 scripts/format.py < assets/source.txt`.', files: [{ path: 'skills/a/assets/source.txt', bytes: utf8('source\n') }] },
    ];
    for (const row of presentCases) {
      const { result } = await resolveRepoBody(row.body, row.files);
      expect(expectSuccess(result).status).toBe('resolved');
    }
    const missingCases = [
      'Run `scripts/uv`.',
      'Run `./scripts/python --help`.',
      'Run `bash -e ./scripts/./build.sh`.',
      'Read `./references/guide v1.md`.',
      'Read `references/guide - v1.md`.',
      'Run `scripts/format.py --input=assets/missing.json`.',
      'Run `python3 scripts/format.py <assets/missing.txt`.',
    ];
    for (const body of missingCases) {
      const { result } = await resolveRepoBody(body);
      expectFailure(result, 'invalid-source', 'missing-companions');
    }
  });
});

// ---------------------------------------------------------------------------
// Node pre-pass table, construction spy and performance
// ---------------------------------------------------------------------------

describe('Skills Hub review corpus: HTML node pre-pass', () => {
  it('pass 2 + 4 + 5 + 6 exact boundary counts match JSDOM (double-bold control)', () => {
    const boundaries: Array<{ pass: string; comment: string; unit: string; repeats: number; nodes: number }> = [
      { pass: '4', comment: '5005306747 single bold', unit: '<p><b>x</p>y</b>', repeats: 12, nodes: 63 },
      { pass: '4', comment: '5005306747 colgroup', unit: '<table><colgroup><col></colgroup><col></table>', repeats: 12, nodes: 63 },
      { pass: '5', comment: '5005744993 double bold control', unit: '<p><b><b>x</p>y</b></b>', repeats: 12, nodes: 87 },
      { pass: '6', comment: '5006068301 paragraph-closed bold retired', unit: '<p><b>x</p></b>y', repeats: 12, nodes: 51 },
    ];
    for (const row of boundaries) {
      const html = row.unit.repeat(row.repeats);
      expect(exceedsListingNodeLimit(html, row.nodes)).toBe(false);
      expect(exceedsListingNodeLimit(html, row.nodes - 1)).toBe(true);
    }
  });

  it('pass 2 + 4 + 5 + 6 over-limit bodies refuse before JSDOM construction', () => {
    const overLimit: Array<{ pass: string; comment: string; html: string; cap: number }> = [
      { pass: '2', comment: '5001187050 pdiv implicit nodes', html: '<p><div></p>'.repeat(10_000), cap: 20_000 },
      { pass: '2', comment: '5001187050 table implicit nodes', html: '<table><td>'.repeat(10_000), cap: 20_000 },
      { pass: '4', comment: '5005306747 single bold cap 51', html: '<p><b>x</p>y</b>'.repeat(12), cap: 51 },
      { pass: '4', comment: '5005306747 colgroup cap 51', html: '<table><colgroup><col></colgroup><col></table>'.repeat(12), cap: 51 },
      { pass: '5', comment: '5005744993 double bold cap 75', html: '<p><b><b>x</p>y</b></b>'.repeat(12), cap: 75 },
      { pass: '6', comment: '5006068301 p3 cap 50', html: '<p><b>x</p></b>y'.repeat(12), cap: 50 },
    ];
    for (const row of overLimit) {
      jsdomCalls.count = 0;
      expect(exceedsListingNodeLimit(row.html, row.cap)).toBe(true);
      expectFailure(
        parseSkillsHubListing({ html: row.html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: row.cap }),
        'limit-exceeded',
        'too-many-nodes',
      );
      expect(jsdomCalls.count).toBe(0);
    }
  });

  it('pass 2 P3 foreign CDATA under the cap is not refused', () => {
    const html = `<svg><![CDATA[${'<b></b>'.repeat(25_000)}]]></svg>`;
    expect(exceedsListingNodeLimit(html, 20_000)).toBe(false);
  });

  it('pass 1 5001187050 early termination with tiny cap', () => {
    jsdomCalls.count = 0;
    const html = '<div>x</div>'.repeat(5000);
    expect(exceedsListingNodeLimit(html, 100)).toBe(true);
    expectFailure(
      parseSkillsHubListing({ html, listingUrl: MULTI_LISTING_URL }, { maxListingNodes: 100 }),
      'limit-exceeded',
      'too-many-nodes',
    );
    expect(jsdomCalls.count).toBe(0);
  });

  it('pass 6 5006068290 one bold around nested spans stays linear', () => {
    const times: number[] = [];
    const html = `<b>${'<span>'.repeat(4000)}${'</span>'.repeat(4000)}</b>`;
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      expect(exceedsListingNodeLimit(html, 20_000)).toBe(false);
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    expect(times[2]).toBeLessThan(30);
  });
});
