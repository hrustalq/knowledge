/**
 * Skills Hub review regressions (#1962). Compare rendered listings, standalone
 * previews and pinned packages, and verify parser limits before JSDOM runs.
 */
import { describe, expect, it, vi } from 'vitest';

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
  parseSkillsHubListing,
  resolveSkillsHubChoice,
  resolveSkillsHubSkill,
  type SkillsHubResolveValue,
} from '../src/skill-packages/skill-skills-hub.js';
import type { GitHubSkillSourceResult } from '../src/skill-packages/skill-github.js';
import {
  REPO_API_PREFIX,
  CLOCK,
  MULTI_SLUG,
  MULTI_LISTING_URL,
  STANDALONE_SLUG,
  STANDALONE_LISTING_URL,
  utf8,
  readHubFixture,
  type RepoFile,
  skillMdText,
  syntheticSkill,
  selfContainedSkillMd,
  type FakeApi,
  jsonResponse,
  htmlResponse,
  createApi,
  githubRequests,
  requestPaths,
  expectSuccess,
  expectFailure,
  listingRoute,
  listingFixtureRoute,
  standalonePermalinkPath,
  multiSkillRepo,
  multiSkillRepoMissing,
  ambiguousRepo,
  ambiguousRepoMissingBeta,
  repoWithSkillMd,
  skillMdWith,
  standaloneSkillMd,
  fixContext,
} from './skill-skills-hub.fixtures.js';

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

describe('Skills Hub package completeness across instruction formats', () => {
  it.each([
    ['bash <scripts/build.sh', ['scripts/build.sh']],
    ['bash < scripts/build.sh', ['scripts/build.sh']],
    ['python3 -m tool --input=assets/input.json', ['assets/input.json']],
    ['python3 -m tool --input assets/input.json', ['assets/input.json']],
    ['python3 -m tool --output assets/result.txt', []],
    ['python3 scripts/format.py>assets/result.txt', ['scripts/format.py']],
    ['python3 scripts/format.py&>assets/result.txt', ['scripts/format.py']],
    ['python3 scripts/format.py 2>assets/result.txt', ['scripts/format.py']],
    ['scripts/format.py --input=assets/input.json>>assets/out', ['assets/input.json', 'scripts/format.py']],
    ['./scripts/build assets/source.txt', ['assets/source.txt', 'scripts/build']],
    ['./scripts/build release', ['scripts/build']],
    ['references/python guide.md', ['references/python guide.md']],
    ['python3 scripts/format.py "assets/a>b.txt"', ['assets/a>b.txt', 'scripts/format.py']],
  ] as const)('checks %s in the listing, standalone file and repository', async (command, paths) => {
    const text = command.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const html = renderedListing(`<p><code>${text}</code></p>`);
    const listing = expectSuccess(parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }));
    expect(listing.companionPaths).toEqual(paths);
    const body = 'Use `' + command + '`.';
    const preview = await resolveStandaloneContent(standaloneSkillMd(body));
    if (paths.length === 0) expect(expectSuccess(preview).status).toBe('standalone-preview');
    else expectFailure(preview, 'invalid-source', 'missing-companions');
    const extras = paths.filter((path) => path !== 'scripts/format.py').map((path) => ({
      path: 'skills/a/' + path,
      executable: path.startsWith('scripts/'),
      bytes: utf8('content'),
    }));
    if (extras.length > 0) {
      expectFailure((await resolveRepoBody(body)).result, 'invalid-source', 'missing-companions');
    }
    expect(expectSuccess((await resolveRepoBody(body, extras)).result).status).toBe('resolved');
  });

  it.each([
    '<img src="assets/icon.png">',
    'Read <a href="assets/icon.png">the diagram</a>.',
    '<a href="https://example.org"><img src="assets/icon.png"></a>',
    '<div><code>assets/icon.png</code></div>',
  ])('checks embedded HTML %s in downloaded instructions', async (body) => {
    expectFailure(await resolveStandaloneContent(standaloneSkillMd(body)), 'invalid-source', 'missing-companions');
    expectFailure((await resolveRepoBody(body)).result, 'invalid-source', 'missing-companions');
    const present = await resolveRepoBody(body, [{ path: 'skills/a/assets/icon.png', bytes: utf8('icon') }]);
    expect(expectSuccess(present.result).status).toBe('resolved');
  });

  it.each([
    '<pre><code>assets/example.png</code></pre>',
    '<a href="https://example.org"><code>assets/icon.png</code></a>',
    'Example: `<img src="assets/example.png">`.',
    '```html\n<img src="assets/example.png">\n```',
  ])('ignores example markup and external labels in %s', async (body) => {
    const preview = await resolveStandaloneContent(standaloneSkillMd(body));
    expect(expectSuccess(preview).status).toBe('standalone-preview');
  });

  it('bounds HTML in downloaded instructions before constructing another DOM', async () => {
    jsdomCalls.count = 0;
    const preview = await resolveStandaloneContent(standaloneSkillMd('<br>'.repeat(20_001)));
    expectFailure(preview, 'limit-exceeded', 'too-many-nodes');
    expect(jsdomCalls.count).toBe(1); // Only the listing.
  });

  it('charges final validation to the unique-match deadline', async () => {
    const { repo } = multiSkillRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    // Request 18 completes the pinned fetch. The next clock read is still
    // in budget, then the clock crosses the deadline during validation.
    let afterFetch = false;
    const now = () => {
      if (afterFetch) return CLOCK + 61_000;
      if (api.requests.length === 18) afterFetch = true;
      return CLOCK;
    };
    const result = await resolveSkillsHubSkill({ slug: MULTI_SLUG }, fixContext(api, { now }));
    expectFailure(result, 'limit-exceeded', 'timeout');
  });
});

describe('Skills Hub pre-parse boundaries', () => {
  it.each([
    ['saved standalone listing', readHubFixture('standalone-skill.html')],
    ['reconstructed bold', '<p><b>one</p><p>two</p><p>three</p>'],
    ['empty paragraph', '<p><b>one</p><p></p>'],
    ['foreign declaration', '<svg><![cdata[x]><rect/><rect/></svg>'],
    ['adjacent text', '<svg><![CDATA[x]]>y</svg>'],
    ['noscript', '<body><noscript><b>x</b></noscript>'],
    ['table boundary', '<table><tr><td><b>x</td><td>y</td></tr></table>'],
  ])('matches JSDOM for %s and refuses before construction', async (_, html) => {
    const { JSDOM } = await vi.importActual<typeof import('jsdom')>('jsdom');
    const { document } = new JSDOM(html).window;
    const walker = document.createTreeWalker(document);
    let count = 0;
    while (walker.nextNode()) count += 1;
    expect(exceedsListingNodeLimit(html, count)).toBe(false);
    jsdomCalls.count = 0;
    const result = parseSkillsHubListing({ html, listingUrl: STANDALONE_LISTING_URL }, { maxListingNodes: count - 1 });
    expectFailure(result, 'limit-exceeded', 'too-many-nodes');
    expect(jsdomCalls.count).toBe(0);
  });

  it('does not rescan all active formatting for each inline sibling', () => {
    const depth = 3000;
    const html = '<b>'.repeat(depth) + '<i>x</i>'.repeat(depth) + '</b>'.repeat(depth);
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      expect(exceedsListingNodeLimit(html, 20_000)).toBe(false);
      return performance.now() - start;
    });
    expect(times.sort((a, b) => a - b)[2]).toBeLessThan(60);
  });
});
