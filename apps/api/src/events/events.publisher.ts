import { Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { KnowledgeEvent } from '@knowledge/contracts';
import { SharedRedis } from '../redis/shared-redis.js';
import { EVENTS_CHANNEL } from './events.constants.js';
import { NotificationsService, type CommentReplyTarget, type NotificationDelivery } from '../notifications/notifications.service.js';
import { MailProducer } from '../mail/mail.producer.js';
import { isMailedReason } from '../mail/mail.types.js';

/**
 * Publish side of the live-event bus (docs/features/04): fire-and-forget
 * Redis pub/sub. Used by the API (activity records) and the worker
 * (revision lifecycle). Delivery is best-effort by design — the UI refetches
 * on navigation, so a lost event never corrupts state.
 *
 * ## Also the notification fan-out point (docs/features/22)
 *
 * This is the one function every event in the system already passes through:
 * `ActivityService.record` on the API side, and the ingestion, workflow, agent,
 * import and connector processors publishing directly on the worker side. So
 * the per-person fan-out hooks here rather than at those call sites — the same
 * "single injection point" reasoning `GraphService` uses for the mandatory
 * workspace predicate, and the reason a notifiable event type added later costs
 * one entry in `notificationCategoryFor` and no wiring.
 *
 * The recursion that would otherwise be obvious is closed off by the code
 * table: `notification.created` maps to no category, so a notification cannot
 * fan out into another one.
 */
@Injectable()
export class EventsPublisher {
  private readonly logger = new Logger(EventsPublisher.name);
  private readonly redis: Redis;

  constructor(
    redis: SharedRedis,
    private readonly notifications: NotificationsService,
    private readonly mail: MailProducer,
  ) {
    // Bounded (one retry, 2 s connect) by SharedRedis, because `publish` sits
    // in request paths through `ActivityService.record`.
    this.redis = redis.client;
  }

  /** A reply's addressee is for inbox delivery only, never part of the workspace broadcast. */
  async publish(event: Omit<KnowledgeEvent, 'at'>, reply?: CommentReplyTarget): Promise<void> {
    const payload: KnowledgeEvent = { ...event, at: new Date().toISOString() };
    try {
      await this.redis.publish(EVENTS_CHANNEL, JSON.stringify(payload));
    } catch (e) {
      this.logger.warn(`Event publish failed (non-fatal): ${(e as Error).message}`);
    }
    // After the broadcast, never before: an inbox write must not be able to
    // delay or swallow the live update everybody else is waiting for.
    await this.fanOut(payload, reply);
  }

  /**
   * Write inbox rows for this event, then tell each recipient — and only that
   * recipient — that they have one.
   *
   * The per-person frame carries `userId`, which both fan-out sites (the SSE
   * stream and the WS gateway) filter on. Publishing it without one would push
   * every notification to every peer in the workspace, telling them who is
   * watching what.
   */
  private async fanOut(event: KnowledgeEvent, reply?: CommentReplyTarget): Promise<void> {
    try {
      await this.announce(event.workspaceId, await this.notifications.fanOut(event, reply));
    } catch (e) {
      this.logger.warn(`Notification fan-out failed (non-fatal): ${(e as Error).message}`);
    }
  }

  /**
   * Tell each recipient — and only that recipient — that they have an inbox row.
   *
   * Public because the DIRECTED notifications (mention, assigned,
   * review-requested) are written through `NotificationsService.notify` /
   * `onCommentPosted`, which cannot publish anything: it takes `PrismaService`
   * and nothing else, which is exactly what lets `EventsModule` import
   * `NotificationsCoreModule` outright instead of behind a forwardRef. So their
   * callers hand the deliveries here. Without this, the three notifications
   * addressed at a person by name were the only ones that wrote a row and no
   * frame, and the badge stayed stale until the next navigation.
   *
   * Also where directed notifications are handed to the mailer
   * (docs/features/41), for the same reason the frame is published here: it is
   * the one place both doors meet. Only the reason is checked at this end;
   * whether the person gets an email at all (verified address, preference,
   * already mailed) is decided by the processor when it sends.
   */
  async announce(workspaceId: string, deliveries: NotificationDelivery[]): Promise<void> {
    for (const { notification } of deliveries) {
      if (isMailedReason(notification.reason)) {
        await this.mail.enqueue({ template: 'notification', notificationId: notification.id });
      }
    }
    try {
      for (const { userId, notification } of deliveries) {
        const frame: KnowledgeEvent = {
          type: 'notification.created',
          workspaceId,
          userId,
          subjectId: notification.id,
          reason: notification.reason,
          ...(notification.documentId ? { documentId: notification.documentId } : {}),
          ...(notification.title ? { title: notification.title } : {}),
          ...(notification.actor ? { actor: notification.actor } : {}),
          at: new Date().toISOString(),
        };
        await this.redis.publish(EVENTS_CHANNEL, JSON.stringify(frame));
      }
    } catch (e) {
      this.logger.warn(`Notification announce failed (non-fatal): ${(e as Error).message}`);
    }
  }
}
