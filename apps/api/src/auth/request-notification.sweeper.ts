import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Ticker } from '../common/ticker.js';
import type { Env } from '../config/env.js';
import { MailProducer } from '../mail/mail.producer.js';
import { eligibleRequestMail } from '../mail/request-update.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { expireRequestIfDue } from './onboarding-requests.service.js';

@Injectable()
export class RequestNotificationSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly expiry = new Ticker(new Logger('RequestExpiry'));
  private readonly ticker = new Ticker(new Logger(RequestNotificationSweeper.name));

  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly mail: MailProducer,
  ) {}

  onModuleInit() {
    this.ticker.every(30_000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  async sweep() {
    // An enqueue can wait indefinitely for Redis. A later tick must still
    // settle deadlines and write in-app notices while dispatch is busy.
    await this.expiry.exclusive(async () => {
      const due = await this.db.onboardingRequest.findMany({
        where: { status: 'pending', expiresAt: { lte: new Date() } },
        select: { id: true, status: true, expiresAt: true }, orderBy: { expiresAt: 'asc' }, take: 100,
      });
      for (const row of due) await expireRequestIfDue(this.db, row);
    });
    await this.ticker.exclusive(async () => {
      if (!this.config.get('MAIL_NOTIFICATIONS_ENABLED', { infer: true })) return;

      // Redis outages must not lose the mail. Lease only the enqueue, and
      // let the worker arbitrate actual delivery across redelivered jobs.
      const jobs = await this.db.$queryRaw<{ id: string }[]>`
        UPDATE request_notifications SET next_attempt_at = now() + interval '5 minutes'
        WHERE id IN (
          SELECT n.id FROM request_notifications n
          JOIN onboarding_requests r ON r.id = n.request_id
          LEFT JOIN workspaces w ON w.id = r.workspace_id
          JOIN users u ON u.id = n.user_id
          WHERE n.next_attempt_at <= now() AND ${eligibleRequestMail}
          ORDER BY n.next_attempt_at, n.id LIMIT 100 FOR UPDATE OF n SKIP LOCKED
        ) RETURNING id
      `;
      await Promise.all(jobs.map(job => this.mail.enqueue({ template: 'request-update', notificationId: job.id })));
    });
  }
}
