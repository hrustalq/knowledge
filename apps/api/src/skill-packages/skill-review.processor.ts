import { isDeepStrictEqual } from 'node:util';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';
import { AccessService } from '../auth/access.service.js';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SkillPackageReviewerService } from './skill-package-reviewer.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { preflightReviewStatus, SKILL_PREFLIGHT_POLICY_VERSION } from './skill-preflight.js';
import { SKILL_REVIEW_QUEUE } from './skill-review.producer.js';
import { MAX_REVIEW_RUNS, REVIEW_BACKOFF_MS } from './skill-review.js';

const LEASE_MS = 3 * 60_000;

function interrupted(runCount: number) {
  const delay = REVIEW_BACKOFF_MS[runCount - 1];
  return { status: 'inconclusive', failureCode: 'transient', dueAt: delay ? new Date(Date.now() + delay) : null };
}

@Processor(SKILL_REVIEW_QUEUE, { concurrency: 2 })
export class SkillReviewProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reviewer: SkillPackageReviewerService,
    private readonly access: AccessService,
    private readonly policy: SkillPolicyService,
  ) {
    super();
  }

  async process({ data: { id } }: Pick<Job<{ id: string }>, 'data'>) {
    try {
      await this.deliver(id);
    } catch {
      // BullMQ stores thrown messages and stacks. PostgreSQL retains the due row or lease.
      throw new Error('Skill review unavailable');
    }
  }

  private async deliver(id: string) {
    const attempts = this.prisma.skillReviewAttempt;
    const attempt = await attempts.findUnique({
      where: { id },
      select: {
        versionId: true, digest: true, policyVersion: true, actorId: true, runCount: true, status: true,
        version: { select: {
          installationId: true, digest: true,
          installation: { select: { workspaceId: true, projectId: true } },
        } },
      },
    });
    if (!attempt?.actorId || attempt.policyVersion !== SKILL_PREFLIGHT_POLICY_VERSION) return;
    const { versionId, digest, policyVersion, actorId, version } = attempt;
    const { installationId, installation } = version;
    const { workspaceId, projectId } = installation;
    if (!workspaceId || version.digest !== digest) return;
    const target = { id, versionId, digest, policyVersion, actorId, version: { installationId, digest, installation } };
    const due = { ...target, runCount: attempt.runCount, dueAt: { lte: new Date() } };
    // Crash recovery and provider retries share one durable budget. A manual
    // request can mark a retry pending but cannot shorten its backoff.
    if (attempt.status === 'reviewing') {
      await attempts.updateMany({
        where: { ...due, status: 'reviewing' },
        data: interrupted(attempt.runCount),
      });
      return;
    }
    if (attempt.runCount >= MAX_REVIEW_RUNS) return;
    if (attempt.status === 'inconclusive') {
      await attempts.updateMany({
        where: { ...due, status: 'inconclusive', failureCode: 'transient' },
        data: { status: 'pending' },
      });
    }
    const runCount = attempt.runCount + 1;
    const claim = await attempts.updateMany({
      where: { ...due, status: 'pending' },
      data: {
        status: 'reviewing', runCount, dueAt: new Date(Date.now() + LEASE_MS),
        failureCode: null, preflight: Prisma.DbNull, coverage: Prisma.DbNull, findings: [],
      },
    });
    if (!claim.count) return;
    const owned = () => ({ ...target, runCount, status: 'reviewing', dueAt: { gt: new Date() } });
    try {
      const actor = await this.access.principalFor(actorId, 'en');
      await this.policy.requireVersion(actor, 'manage', versionId, { workspaceId });
    } catch (error) {
      if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
      await attempts.updateMany({ where: owned(), data: { status: 'inconclusive', dueAt: null } });
      return;
    }

    // Sixteen provider calls can outlive a short crash-recovery lease.
    const heartbeat = new Ticker(new Logger(SkillReviewProcessor.name));
    heartbeat.every(LEASE_MS / 3, () => heartbeat.exclusive(async () => {
      try {
        await attempts.updateMany({ where: owned(), data: { dueAt: new Date(Date.now() + LEASE_MS) } });
      } catch {
        throw new Error('Skill review lease renewal failed');
      }
    }));
    const stillOwned = async () => !!await attempts.findFirst({ where: owned(), select: { id: true } });
    const result = await this.reviewer.review(id, actorId, stillOwned).finally(() => heartbeat.stop());
    if (!result || result.attemptId !== id || result.versionId !== versionId || result.digest !== digest ||
        result.installationId !== installationId || result.workspaceId !== workspaceId || result.projectId !== projectId ||
        result.policyVersion !== SKILL_PREFLIGHT_POLICY_VERSION ||
        result.preflight.policyVersion !== policyVersion || result.preflight.digest !== digest) return;

    const { preflight, findings, coverage } = result;
    const complete = coverage.complete && coverage.planned.length > 0 &&
      isDeepStrictEqual(coverage.planned, coverage.reviewed);
    const { status } = preflightReviewStatus(preflight,
      result.status === 'passed' && !complete ? 'inconclusive' : result.status);
    const data: Prisma.SkillReviewAttemptUpdateManyMutationInput = {
      status, dueAt: null, preflight: preflight as unknown as Prisma.InputJsonValue, findings, coverage,
    };
    if (status === 'inconclusive' && result.transient) Object.assign(data, interrupted(runCount));
    await attempts.updateMany({ where: owned(), data });
  }
}
