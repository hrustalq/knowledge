import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { Ticker } from '../common/ticker.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const SKILL_PREVIEW_QUEUE = 'skill-previews';

/** PostgreSQL is the outbox. A lost enqueue or Redis restart costs one tick.
 * Distinct ids let selection start while discovery is still acknowledging. */
@Injectable()
export class SkillPreviewProducer implements OnModuleInit, OnModuleDestroy {
  private readonly ticker = new Ticker(new Logger(SkillPreviewProducer.name));

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(SKILL_PREVIEW_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit() {
    this.ticker.every(3000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  sweep() {
    return this.ticker.exclusive(async () => {
      const due = await this.prisma.skillImportJob.findMany({
        where: {
          status: 'pending-upload',
          previewState: { in: ['queued', 'selected'] },
          expiresAt: { gt: new Date() },
        },
        select: { id: true, previewState: true },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
        take: 100,
      });
      if (due.length)
        await this.queue.addBulk(
          due.map(({ id, previewState }) => ({
            name: previewState!,
            data: { id },
            opts: { jobId: `${id}-${previewState}`, removeOnComplete: true, removeOnFail: true },
          })),
        );
    });
  }
}
