import { describe, expect, it, vi } from 'vitest';
import type { Queue } from 'bullmq';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { remoteSource, resolvePreview } from '../src/skill-packages/skill-preview.js';
import { SkillPreviewProducer } from '../src/skill-packages/skill-preview.producer.js';
import {
  addVersion,
  ambiguousRepo,
  ambiguousRepoMissingBeta,
  createApi,
  expectSuccess,
  fixContext,
  htmlResponse,
  jsonResponse,
  listingFixtureRoute,
  MULTI_LISTING_URL,
  MULTI_SLUG,
  multiSkillRepo,
  newFakeRepo,
  requestPaths,
  syntheticSkill,
  readHubFixture,
  REPO_SLUG,
  selfContainedSkillMd,
  STANDALONE_LISTING_URL,
  STANDALONE_SLUG,
  standalonePermalinkPath,
  V1_DIGEST,
} from './skill-skills-hub.fixtures.js';

describe('skill preview outbox and source projections', () => {
  it('recovers after queue failure with the same IDs and no source data', async () => {
    const due = [
      { id: 'one', previewState: 'queued' },
      { id: 'two', previewState: 'selected' },
    ];
    const findMany = vi.fn().mockResolvedValue(due);
    const addBulk = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    const producer = new SkillPreviewProducer(
      { skillImportJob: { findMany } } as unknown as PrismaService,
      { addBulk } as unknown as Queue,
    );
    await producer.sweep();
    await producer.sweep();
    expect(addBulk).toHaveBeenCalledTimes(2);
    expect(addBulk.mock.calls[0]).toEqual(addBulk.mock.calls[1]);
    expect(addBulk.mock.calls[1][0].map((j: { data: unknown }) => j.data)).toEqual([{ id: 'one' }, { id: 'two' }]);
    expect(findMany.mock.calls[1][0].where).toMatchObject({
      status: 'pending-upload',
      previewState: { in: ['queued', 'selected'] },
    });
  });

  it.each([21, 39, 100])('lists %i GitHub folders without reading blobs and validates only the pinned choice', async (count) => {
    const repo = newFakeRepo();
    const files = Array.from({ length: count }, (_, index) => ({
      path: `skills/group/folder-${index}/SKILL.md`,
      bytes: syntheticSkill(index ? `declared-${index}` : 'invalid name'),
    }));
    const { commitSha } = addVersion(repo, files, 'collection');
    repo.refs.set('main', commitSha);
    const api = createApi({ repo });
    const context = fixContext(api);
    const remote = { source: 'github' as const, locator: REPO_SLUG };
    const offered = expectSuccess(await resolvePreview(remote, undefined, context));
    if (!('choices' in offered)) throw new Error('expected choices');
    expect(offered.choices).toHaveLength(count);
    expect(api.requests).toHaveLength(4);
    const blobs = () => requestPaths(api).filter((path) => path.includes('/git/blobs/'));
    expect(blobs()).toEqual([]);
    const root = `skills/group/folder-${count - 1}`;
    const exact = expectSuccess(await resolvePreview({ ...remote, path: root }, undefined, context));
    expect(exact).toMatchObject({ choices: [{ root, revision: commitSha }] });
    expect(blobs()).toEqual([]);
    repo.refs.clear();
    const selected = expectSuccess(await resolvePreview(remote, { ...offered, root }, context));
    expect(selected).toMatchObject({
      summary: { name: `declared-${count - 1}`, provenance: { revision: commitSha, root }, warnings: ['folder-name-mismatch'] },
    });
    expect(blobs()).toHaveLength(1);
    expect(await resolvePreview(remote, { ...offered, root: 'skills/group/folder-0' }, context)).toMatchObject({
      ok: false, code: 'invalid-name',
    });
  });

  it.each(['github', 'skills-sh', 'skills-hub'] as const)(
    'pins %s choices and rejects a substituted path',
    async (source) => {
      const { repo, built } = ambiguousRepo();
      const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
      const locator = {
        github: REPO_SLUG,
        'skills-sh': 'https://skills.sh/acme/skills/release-notes',
        'skills-hub': MULTI_LISTING_URL,
      }[source];
      const remote = { source, locator };
      const offered = expectSuccess(await resolvePreview(remote, undefined, fixContext(api)));
      if (!('choices' in offered)) throw new Error('expected choices');
      expect(offered.choices.map((c) => c.root)).toEqual(
        source === 'github' ? ['skills/alpha', 'skills/beta', 'skills/gamma'] : ['skills/alpha', 'skills/beta'],
      );
      const reads = api.requests.length;
      expect((await resolvePreview(remote, { ...offered, root: 'other' }, fixContext(api))).ok).toBe(false);
      expect(api.requests).toHaveLength(reads);
      repo.refs.clear();
      const selected = expectSuccess(
        await resolvePreview(remote, { ...offered, root: 'skills/alpha' }, fixContext(api)),
      );
      expect(selected).toMatchObject({
        summary: {
          digest: V1_DIGEST,
          scripts: ['scripts/format.py'],
          provenance: { source, locator, revision: built.commitSha, root: 'skills/alpha' },
        },
      });
    },
  );

  it('retains the Hub listing companion checks at selection', async () => {
    const { repo } = ambiguousRepoMissingBeta('scripts/format.py');
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const remote = { source: 'skills-hub' as const, locator: MULTI_LISTING_URL };
    const offered = expectSuccess(await resolvePreview(remote, undefined, fixContext(api)));
    if (!('choices' in offered)) throw new Error('expected choices');
    expect(await resolvePreview(remote, { ...offered, root: 'skills/beta' }, fixContext(api))).toMatchObject({
      ok: false,
      reason: 'missing-companions',
    });
  });

  it('supports named skills and registry slugs without leaking URL parameters', async () => {
    const { repo, built } = multiSkillRepo();
    const api = createApi({ repo, hub: listingFixtureRoute(MULTI_SLUG, 'multi-skill-repo.html') });
    const base = { workspaceId: 'w', taskRoles: ['documentation'], target: { kind: 'workspace' as const } };
    for (const remote of [
      remoteSource({ ...base, source: 'skills-sh', locator: REPO_SLUG, skill: 'release-notes' }),
      remoteSource({ ...base, source: 'skills-hub', locator: MULTI_SLUG }),
      remoteSource({
        ...base,
        source: 'skills-sh',
        locator: 'https://skills.sh/acme/skills/release-notes?token=private',
      }),
    ]) {
      expect(remote).not.toBeNull();
      const resolved = expectSuccess(await resolvePreview(remote!, undefined, fixContext(api)));
      expect(resolved).toMatchObject({ summary: { digest: V1_DIGEST, provenance: { revision: built.commitSha } } });
      expect(JSON.stringify(resolved)).not.toContain('private');
    }
    expect(remoteSource({ ...base, source: 'github', locator: 'https://user:pass@github.com/acme/skills' })).toBeNull();
  });

  it('marks standalone Hub output incomplete, with no manufactured GitHub pin', async () => {
    const api = createApi({
      hub: (url) => {
        if (url.pathname === '/skills/' + STANDALONE_SLUG) return htmlResponse(readHubFixture('standalone-skill.html'));
        if (url.pathname === standalonePermalinkPath(STANDALONE_SLUG, '0.4.0')) {
          return jsonResponse({
            relativePath: 'SKILL.md',
            content: Buffer.from(selfContainedSkillMd()).toString('utf8'),
          });
        }
      },
    });
    expect(
      expectSuccess(
        await resolvePreview({ source: 'skills-hub', locator: STANDALONE_LISTING_URL }, undefined, fixContext(api)),
      ),
    ).toMatchObject({
      summary: { advertisedVersion: '0.4.0', provenance: { revision: null }, warnings: ['completeness-warning'] },
    });
  });
});
