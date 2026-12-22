import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SkillReviewAttempt } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { hasPassingReview } from '../src/skill-packages/skill-review.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

const text = 'Write notes 📚 для проекта';
const entries = [
  { path: 'SKILL.md', bytes: Buffer.from(text) },
  { path: 'assets/badge.png', bytes: readFileSync(join(import.meta.dirname, 'fixtures/skills/release-notes/v1/release-notes/assets/badge.png')) },
];
const tree = validateSkillTree(entries);
if (!tree.ok) throw new Error(tree.reason);
const { files: manifest, digest } = tree.manifest;
const version = { id: 'version', digest, manifest: JSON.parse(JSON.stringify(manifest)) };
const preflight = await runSkillPreflight({
  manifest, digest, readFile: async path => entries.find(file => file.path === path)!.bytes,
});
const ranges = [{ manifestIndex: 0, start: 0, end: text.length }];
const coverage = { planned: ranges, reviewed: ranges, complete: true, passiveImages: [1] };
const passed = {
  status: 'passed', versionId: version.id, digest, policyVersion, actorId: 'stager', runCount: 1,
  failureCode: null, dueAt: null, preflight, coverage, findings: [],
};

describe('review evidence for confirmation and discovery (#1916)', () => {
  function accepts(overrides: object) {
    return hasPassingReview(version, { ...passed, ...overrides } as unknown as SkillReviewAttempt);
  }

  it('distinguishes UTF-16 offsets from byte counts and passive image indices', () => {
    expect(text.length).toBeLessThan(manifest[0].size);
    expect(accepts({})).toBe(true);
    expect(hasPassingReview(version, undefined)).toBe(false);
  });

  it('refuses a matched range longer than a reviewer batch', async () => {
    const bytes = Buffer.from('a'.repeat(20_000));
    const large = validateSkillTree([{ path: 'SKILL.md', bytes }]);
    if (!large.ok) throw new Error(large.reason);
    const { files, digest } = large.manifest;
    const report = await runSkillPreflight({ manifest: files, digest, readFile: async () => bytes });
    const oversized = [{ manifestIndex: 0, start: 0, end: bytes.length }];
    const attempt = {
      ...passed, digest, preflight: report, coverage: { complete: true, passiveImages: [], planned: oversized, reviewed: oversized },
    };
    expect(hasPassingReview({ ...version, digest, manifest: JSON.parse(JSON.stringify(files)) }, attempt as unknown as SkillReviewAttempt)).toBe(false);
  });

  it.each([
    { actorId: null }, { status: 'pending' }, { status: 'blocked' }, { versionId: 'other' },
    { policyVersion: 'old' }, { digest: 'other' }, { runCount: 0 }, { failureCode: 'superseded' },
    { findings: [{ path: 'SKILL.md', severity: 'block', reason: 'Unsafe execution' }] },
    { findings: [{ path: 'SKILL.md', severity: 'warning', reason: 'Insufficient evidence' }] },
    { coverage: null }, { preflight: null },
  ])('refuses inconsistent attempt %#', patch => expect(accepts(patch)).toBe(false));

  it.each([
    { policyVersion: 'old' }, { digest: 'other' }, { blocked: true }, { complete: false },
    { entries: [] }, { entries: [preflight.entries[1], preflight.entries[0]] },
    { entries: [{ ...preflight.entries[0], disposition: 'block' }, preflight.entries[1]] },
    { reportFindings: [{ severity: 'block' }] },
  ])('refuses inconsistent preflight %#', patch => expect(accepts({ preflight: { ...preflight, ...patch } })).toBe(false));

  it.each([
    { complete: false }, { planned: [], reviewed: [] }, { reviewed: [] }, { passiveImages: [] },
    { passiveImages: [1, 1] }, { passiveImages: [0] }, { passiveImages: [2] },
    { reviewed: [{ ...ranges[0], end: 5 }] },
    ...[null, {}, { start: 1 }, { start: -1 }, { end: 0 }, { end: 1.5 }, { end: 500 }, { manifestIndex: 2 }].map(patch => {
      const bad = [patch && Object.keys(patch).length ? { ...ranges[0], ...patch } : patch];
      return { planned: bad, reviewed: bad };
    }),
  ])('refuses inconsistent coverage %#', patch => expect(accepts({ coverage: { ...coverage, ...patch } })).toBe(false));
});
