import { describe, expect, it, vi } from 'vitest';
import { SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { SkillReviewProcessor } from '../src/skill-packages/skill-review.processor.js';
import { SkillReviewProducer } from '../src/skill-packages/skill-review.producer.js';

const identity = {
  attemptId: 'attempt', versionId: 'version', installationId: 'installation', digest: 'digest',
  workspaceId: 'workspace', projectId: null, policyVersion,
};
const range = { manifestIndex: 0, start: 0, end: 9 };
const pass = {
  ...identity, status: 'passed', findings: [], blockedByPreflight: false,
  preflight: { policyVersion, digest: identity.digest, complete: true, blocked: false },
  coverage: { planned: [range], reviewed: [range], complete: true, passiveImages: [] },
};

function worker(result: unknown) {
  const { attemptId: id, versionId, digest, installationId, workspaceId, projectId } = identity;
  const attempt = {
    id, versionId, digest, policyVersion, actorId: 'stager', runCount: 0, status: 'pending',
    version: { digest, installationId, installation: { workspaceId, projectId } },
  };
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const prisma = { skillReviewAttempt: { findUnique: async () => attempt, updateMany } };
  const review = vi.fn().mockResolvedValue(result);
  const processor = new SkillReviewProcessor(prisma as never, { review } as never,
    { principalFor: async () => ({}) } as never, { requireVersion: vi.fn() } as never);
  return { run: () => processor.process({ data: { id } }), updateMany, review, attempt };
}

describe('skill package review delivery', () => {
  it.each([null, ...Object.keys(identity).map(key => ({ ...pass, [key]: 'other' }))])(
    'discards a stale result %#', async result => {
      const f = worker(result);
      await f.run();
      expect(f.review).toHaveBeenCalledWith('attempt', 'stager', expect.any(Function));
      expect(f.updateMany).toHaveBeenCalledTimes(1);
    });

  it.each([
    [{ preflight: { ...pass.preflight, complete: false } }, 'blocked'],
    [{ preflight: { ...pass.preflight, blocked: true } }, 'blocked'],
    [{ coverage: { ...pass.coverage, complete: false } }, 'inconclusive'],
    [{ coverage: { ...pass.coverage, reviewed: [{ ...range, end: 8 }] } }, 'inconclusive'],
    [{}, 'passed'],
  ])('requires complete coverage and gives preflight precedence %#', async (change, status) => {
    const f = worker({ ...pass, ...change });
    await f.run();
    expect(f.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'reviewing', runCount: 1, policyVersion, actorId: 'stager' }),
      data: expect.objectContaining({ status, dueAt: null }),
    }));
  });

  it('refuses unattributed, obsolete or mismatched attempts before claiming', async () => {
    for (const change of [{ actorId: null }, { policyVersion: 'old' }, { digest: 'wrong' }]) {
      const f = worker(pass);
      Object.assign(f.attempt, change);
      await f.run();
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(f.review).not.toHaveBeenCalled();
    }
  });

  it('renews only the live generation during a long review and stops after completion', async () => {
    vi.useFakeTimers();
    try {
      const f = worker(pass);
      f.review.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        return pass;
      });
      await f.run();
      const writes = f.updateMany.mock.calls.map(([input]) => input);
      expect(writes).toHaveLength(6);
      for (const renewal of writes.slice(1, -1)) {
        expect(renewal.where).toMatchObject({ status: 'reviewing', runCount: 1, dueAt: { gt: expect.any(Date) } });
        expect(renewal.data.dueAt.getTime()).toBeGreaterThan(renewal.where.dueAt.gt.getTime());
      }
      expect(writes.at(-1).data.status).toBe('passed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps unexpected exceptions out of Redis', async () => {
    const f = worker(pass);
    f.review.mockRejectedValue(new Error('private provider response'));
    await expect(f.run()).rejects.toThrow(/^Skill review unavailable$/);
  });

  it('redelivers the same IDs after a lost enqueue, bounded and exclusive', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'attempt', runCount: 1 }]);
    const addBulk = vi.fn().mockRejectedValueOnce(new Error('private Redis endpoint'));
    const producer = new SkillReviewProducer({ skillReviewAttempt: { findMany } } as never, { addBulk } as never);
    const warn = vi.spyOn(producer['ticker']['logger'], 'warn').mockImplementation(() => undefined);
    await Promise.all([producer.sweep(), producer.sweep()]);
    await producer.sweep();
    expect(warn.mock.calls.flat().join('')).not.toContain('private');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    expect(addBulk).toHaveBeenCalledTimes(2);
    expect(addBulk.mock.calls[0]).toEqual(addBulk.mock.calls[1]);
    expect(addBulk.mock.calls[1][0][0].data).toEqual({ id: 'attempt' });
  });
});
