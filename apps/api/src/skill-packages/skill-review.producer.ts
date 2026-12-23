import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SKILL_PREFLIGHT_POLICY_VERSION } from './skill-preflight.js';
import { outstandingReview } from './skill-review.js';

export const SKILL_REVIEW_QUEUE = 'skill-package-reviews';

/** The attempt is the outbox. Redis can lose a delivery without losing work. */
@Injectable()
export class SkillReviewProducer implements OnModuleInit, OnModuleDestroy {
  private readonly ticker = new Ticker(new Logger(SkillReviewProducer.name));

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(SKILL_REVIEW_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit() {
    this.ticker.every(3000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  sweep() {
    return this.ticker.exclusive(async () => {
      try {
        const due = await this.prisma.skillReviewAttempt.findMany({
          where: {
            ...outstandingReview, policyVersion: SKILL_PREFLIGHT_POLICY_VERSION, dueAt: { lte: new Date() },
          },
          select: { id: true, runCount: true },
          orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
          take: 100,
        });
        if (due.length) await this.queue.addBulk(due.map(({ id, runCount }) => ({
          name: 'review',
          data: { id },
          // An abandoned job may still be active in Redis after its database lease expires.
          opts: { jobId: `${id}-${runCount}`, removeOnComplete: true, removeOnFail: true },
        })));
      } catch {
        throw new Error('Skill review delivery unavailable');
      }
    });
  }
}
