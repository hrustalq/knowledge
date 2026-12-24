import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type {
  KnowledgeEvent,
  ListNotificationSubscriptionsResponse,
  ListNotificationsResponse,
  NotificationAgentRun,
  NotificationCategory,
  NotificationEntry,
  NotificationPreferences,
  NotificationReason,
  NotificationSubjectType,
  NotificationSubscriptionEntry,
  NotificationUnreadCountResponse,
  SubscriptionState,
} from '@knowledge/contracts';
import {
  NOTIFICATION_CATEGORIES,
  notificationCategoryFor,
  notificationReasonRank,
  notificationRowCategory,
  typesForCategory,
} from '@knowledge/contracts';
import type { Principal } from '../auth/principal.js';
import { notificationRuns } from './notification-runs.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isDevActor } from '../activity/actor.js';
import { parseUserMentions } from '../documents/mentions.js';
import { t } from '../i18n/t.js';
import { workspaceOwnerOf } from '../auth/workspace-sources.js';
import { canSee, canSeeProject, type AccessScope } from '../permissions/access-scope.js';
import { whoCanOpen, type AccessResource } from '../permissions/acl-read.js';

/** A row the fan-out wrote, so the caller can push it to exactly one person. */
export interface NotificationDelivery {
  userId: string;
  notification: NotificationEntry;
}

export interface CommentReplyTarget {
  userId: string;
  threadId: string;
}

export interface DirectNotifyInput {
  workspaceId: string;
  /** Who to tell. Filtered against workspace membership by the caller's own lookups. */
  userIds: string[];
  type: string;
  reason: NotificationReason;
  actor?: string | null;
  documentId?: string | null;
  subjectType?: NotificationSubjectType | null;
  subjectId?: string | null;
  title?: string | null;
  metadata?: Record<string, unknown>;
  /** Also start watching the subject — being pulled in means wanting the replies. */
  subscribe?: boolean;
  /**
   * False only for a row about a page its recipient cannot open, carrying no
   * title: the answer to their own access request (#76). Every other row is
   * dropped for anyone the page keeps out.
   */
  requireAccess?: boolean;
}

/** What a posted comment's notifications did, for the comment API to answer with. */
export interface CommentNotifyResult {
  deliveries: NotificationDelivery[];
  /** People the comment named who cannot open the page (#76); none of them was told. */
  mentionedWithoutAccess: string[];
}

/**
 * The per-person layer over the workspace-wide event bus (docs/features/22).
 *
 * ## Two doors
 *
 * **Fan-out** is implicit and has exactly one caller: `EventsPublisher.publish`,
 * the function every event in the system already passes through — including the
 * worker's direct publishes, which never touch `ActivityService`. That is the
 * same "single injection point" stance `GraphService` takes for the workspace
 * predicate, and it is why adding a notifiable event type later costs one entry
 * in `notificationCategoryFor` and no call-site changes at all.
 *
 * **Direct address** is explicit (`notify`, `notifyMentions`) and exists for the
 * three notifications that are addressed rather than broadcast: mentioned,
 * assigned, review requested. Those must reach you whether or not you watch the
 * subject, and their recipients are not on the bus — reviewer and assignee ids
 * live in `activity_log.metadata`, which `ActivityService.record` deliberately
 * does not forward onto the event.
 *
 * ## Nothing here may fail a user's request
 *
 * Every write path is wrapped and logged, the `ActivityService.record` contract.
 * A notification is a courtesy; losing one must never cost somebody their edit.
 *
 * The service takes only `PrismaService`, which is what lets `EventsModule`
 * import this without a `forwardRef`. Page permissions come in through the
 * plain functions in `permissions/acl-read.ts` for the same reason.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------ door one

  /**
   * Tell a subject's watchers that something happened to it.
   *
   * Returns one delivery per person written, so the publisher can push a
   * targeted `notification.created` frame to each of them and nobody else.
   */
  async fanOut(event: KnowledgeEvent, reply?: CommentReplyTarget): Promise<NotificationDelivery[]> {
    const category = notificationCategoryFor(event.type);
    // The gate that keeps this cheap: the great majority of events (every
    // revision lifecycle step, every settings write, every connector link)
    // cost one lookup in a code table and never reach the database.
    if (!category) return [];

    try {
      const recipients = new Map<string, NotificationReason>();
      const subject = watchSubjectOf(event);

      if (subject) {
        for (const [userId, reason] of await this.watchersOf(subject, reply?.userId)) {
          claim(recipients, userId, reason);
        }
      }
      // Background work has no watchable subject: a run belongs to whoever
      // started it, and that is on the run row rather than on the event, which
      // is why a trigger-started run still reaches a person.
      const owner = await this.runOwnerOf(event);
      if (owner) claim(recipients, owner, 'participant');

      return await this.deliver(event, category, recipients, {
        workspaceId: event.workspaceId,
        subjectType: subject?.type ?? null,
        subjectId: subject?.id ?? event.subjectId ?? null,
      }, reply ? { threadId: reply.threadId } : undefined);
    } catch (e) {
      this.logger.warn(`Notification fan-out failed (non-fatal): ${(e as Error).message}`);
      return [];
    }
  }

  // ------------------------------------------------------------ door two

  /** Tell named people directly, bypassing the subject's watcher set. */
  async notify(input: DirectNotifyInput): Promise<NotificationDelivery[]> {
    // The reason decides here: a mention rides in on an ordinary
    // `*.comment.created`, and filing it under `comment` would let somebody who
    // muted comments miss being called into a discussion by name.
    const category = notificationRowCategory(input.type, input.reason);
    if (!category) return [];
    try {
      const recipients = new Map<string, NotificationReason>();
      for (const userId of new Set(input.userIds)) claim(recipients, userId, input.reason);

      if (input.subscribe && input.subjectType && input.subjectId) {
        for (const userId of recipients.keys()) {
          await this.ensureSubscription(
            input.workspaceId,
            userId,
            input.subjectType,
            input.subjectId,
            input.reason,
          );
        }
      }

      return await this.deliver(
        {
          type: input.type,
          workspaceId: input.workspaceId,
          documentId: input.documentId ?? undefined,
          subjectId: input.subjectId ?? undefined,
          title: input.title ?? undefined,
          actor: input.actor ?? undefined,
        },
        category,
        recipients,
        {
          workspaceId: input.workspaceId,
          subjectType: input.subjectType ?? null,
          subjectId: input.subjectId ?? null,
        },
        input.metadata,
        input.requireAccess ?? true,
      );
    } catch (e) {
      this.logger.warn(`Direct notify failed (non-fatal): ${(e as Error).message}`);
      return [];
    }
  }

  /**
   * The people a comment body names, as notifications.
   *
   * Mentioned ids are resolved against `workspace_members` before anything is
   * written: the attribute is machine-written but the body is user-supplied, so
   * a hand-typed uuid from another tenant must notify nobody.
   *
   * A member who cannot open the page (#76) is not told — the row would carry
   * its title — and comes back in `mentionedWithoutAccess`, so the author can
   * grant them view or ask a manager to. Only members are named there: a
   * stranger's id earns no answer at all.
   */
  async notifyMentions(input: {
    workspaceId: string;
    body: string;
    userIds: string[];
    type: string;
    actor: string;
    documentId: string;
    subjectType: NotificationSubjectType;
    subjectId: string;
    title?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<CommentNotifyResult> {
    if (input.userIds.length === 0) return { deliveries: [], mentionedWithoutAccess: [] };
    try {
      const members = await this.prisma.workspaceMember.findMany({
        where: { workspaceId: input.workspaceId, userId: { in: input.userIds } },
        select: { userId: true },
      });
      const real = members.map((m) => m.userId);
      if (real.length === 0) return { deliveries: [], mentionedWithoutAccess: [] };
      const readers = await whoCanOpen(this.prisma, { type: 'document', id: input.documentId }, real);
      const mentionedWithoutAccess = real.filter((id) => !readers.has(id));
      if (readers.size === 0) return { deliveries: [], mentionedWithoutAccess };

      const deliveries = await this.notify({
        workspaceId: input.workspaceId,
        userIds: [...readers],
        type: input.type,
        reason: 'mention',
        actor: input.actor,
        documentId: input.documentId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        title: input.title ?? null,
        metadata: { ...input.metadata, mention: true },
        // Being called into a discussion is a reason to hear the rest of it.
        subscribe: true,
      });
      return { deliveries, mentionedWithoutAccess };
    } catch (e) {
      this.logger.warn(`Mention notify failed (non-fatal): ${(e as Error).message}`);
      return { deliveries: [], mentionedWithoutAccess: [] };
    }
  }

  /**
   * Somebody posted a comment: subscribe them to what they commented on, and
   * tell anyone they named.
   *
   * One method for both discussion surfaces because the two thread tables are
   * deliberate twins (docs/features/15) — a page comment and a review comment
   * differ in what they hang off, not in who should hear about them. The
   * watchers of the subject are not this method's business: they are reached by
   * the fan-out, off the `*.comment.created` event the caller already publishes.
   */
  async onCommentPosted(input: {
    workspaceId: string;
    /** The watchable thing: the page for a page comment, the MR for a review. */
    subjectType: NotificationSubjectType;
    subjectId: string;
    documentId: string;
    title?: string | null;
    body: string;
    actorId: string;
    /** 'document.comment.created' | 'merge-request.comment.created'. */
    type: string;
    metadata?: Record<string, unknown>;
    // Returns what it wrote so the caller can publish a live frame for it: this
    // service takes PrismaService and nothing else — the property that lets
    // EventsModule import NotificationsCoreModule without a forwardRef — so it
    // cannot announce its own rows. Callers hand these to
    // `EventsPublisher.announce`; before they did, a mention wrote an inbox row
    // and no frame, and the badge stayed stale until the next navigation.
  }): Promise<CommentNotifyResult> {
    try {
      await this.ensureSubscriptionOnComment(
        input.workspaceId,
        input.actorId,
        input.subjectType,
        input.subjectId,
      );
      const mentioned = parseUserMentions(input.body).filter((id) => id !== input.actorId);
      if (mentioned.length === 0) return { deliveries: [], mentionedWithoutAccess: [] };
      return await this.notifyMentions({
        workspaceId: input.workspaceId,
        body: input.body,
        userIds: mentioned,
        type: input.type,
        actor: input.actorId,
        documentId: input.documentId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        title: input.title ?? null,
        metadata: input.metadata,
      });
    } catch (e) {
      this.logger.warn(`onCommentPosted failed (non-fatal): ${(e as Error).message}`);
      return { deliveries: [], mentionedWithoutAccess: [] };
    }
  }

  // ------------------------------------------------------------ delivery

  /**
   * Suppress, filter by preference, then write.
   *
   * Splitting this out is what keeps the two doors honest: a directed
   * notification and a fan-out end up under the same coalescing and the same
   * muted-category rule, so neither can become a way to bypass the other.
   */
  private async deliver(
    event: Pick<KnowledgeEvent, 'type' | 'workspaceId' | 'documentId' | 'subjectId' | 'title' | 'actor'>,
    category: NotificationCategory,
    recipients: Map<string, NotificationReason>,
    subject: { workspaceId: string; subjectType: NotificationSubjectType | null; subjectId: string | null },
    extraMetadata?: Record<string, unknown>,
    requireAccess = true,
  ): Promise<NotificationDelivery[]> {
    const actor = event.actor ?? null;
    // Nobody is told about their own action — except the AUTH_MODE=none actor.
    // Every request in that mode is the same dev principal, so suppressing it
    // would leave the inbox permanently empty and the feature untestable
    // without a bootstrapped key. Same accommodation the merge-request approval
    // gate makes for the same principal, and for the same reason.
    if (actor && !isDevActor(actor)) recipients.delete(actor);
    if (recipients.size === 0) return [];

    // A row carries the page's title, so it reaches only people who can open
    // the page (#76) — however they came to watch it: before a restriction,
    // before a demotion, or by being named in a comment. One batched read per
    // event, against the chain as it stands now.
    if (requireAccess) {
      const readers = await this.readersOf(event, subject, [...recipients.keys()]);
      for (const userId of recipients.keys()) {
        if (!readers.has(userId)) recipients.delete(userId);
      }
      if (recipients.size === 0) return [];
    }

    for (const userId of await this.mutedBy(subject.workspaceId, [...recipients.keys()], category)) {
      recipients.delete(userId);
    }
    if (recipients.size === 0) return [];

    const deliveries: NotificationDelivery[] = [];
    for (const [userId, reason] of recipients) {
      const row = await this.write({
        workspaceId: subject.workspaceId,
        userId,
        type: event.type,
        reason,
        actor,
        documentId: event.documentId ?? null,
        subjectType: subject.subjectType,
        subjectId: subject.subjectId,
        title: event.title ?? null,
        metadata: extraMetadata,
      });
      if (row) deliveries.push({ userId, notification: row });
    }
    return deliveries;
  }

  /**
   * Write one row, coalescing into an unread one that says the same thing.
   *
   * Five replies to a thread while somebody was away is one line, not five —
   * and coalescing is also what removes the ordering problem between the two
   * doors: a mentioned person who *also* watches the page ends with a single
   * row whose reason is `mention`, whichever door fired first.
   *
   * `updateMany` then insert, rather than an upsert: the natural key is
   * "(user, type, subject) among unread rows", which is a partial unique index
   * Prisma cannot express. A concurrent race can therefore duplicate a row at
   * worst — cosmetic, and it self-corrects as soon as either is read.
   */
  private async write(input: {
    workspaceId: string;
    userId: string;
    type: string;
    reason: NotificationReason;
    actor: string | null;
    documentId: string | null;
    subjectType: NotificationSubjectType | null;
    subjectId: string | null;
    title: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<NotificationEntry | null> {
    const run = input.type.startsWith('agent.run.');
    const key = coalesceKey(input);
    if (key) {
      const existing = await this.prisma.notification.findFirst({
        where: { userId: input.userId, type: input.type, subjectId: key, readAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        const previous = (existing.metadata ?? {}) as Record<string, unknown>;
        const count = typeof previous.count === 'number' ? previous.count + 1 : 2;
        const row = await this.prisma.notification.update({
          where: { id: existing.id },
          data: {
            // The strongest claim on the row keeps it: a mention that lands on
            // a page you were merely watching is a mention, not a page edit.
            reason:
              notificationReasonRank(input.reason) > notificationReasonRank(existing.reason)
                ? input.reason
                : existing.reason,
            actor: input.actor ?? existing.actor,
            title: run ? null : input.title ?? existing.title,
            metadata: run ? { count } : { ...previous, ...input.metadata, count } as object,
            // Bumped so a coalesced row rises back to the top of the inbox
            // rather than staying where the first of its kind landed.
            createdAt: new Date(),
          },
        });
        return toEntry(row);
      }
    }

    const created = await this.prisma.notification.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        type: input.type,
        reason: input.reason,
        actor: input.actor,
        documentId: input.documentId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        title: run ? null : input.title,
        metadata: run ? {} : (input.metadata ?? {}) as object,
      },
    });
    return toEntry(created);
  }

  // ------------------------------------------------------------ recipients

  /**
   * Everybody watching this subject, or the project that contains it.
   *
   * Most specific wins: a row on the page itself decides, and only when there
   * is none does the containing project's row apply. Otherwise muting one noisy
   * page would be undone by watching its project, and explicitly watching one
   * page inside a muted project would be impossible.
   */
  private async watchersOf(
    subject: { type: NotificationSubjectType; id: string },
    requester?: string,
  ): Promise<Map<string, NotificationReason>> {
    const scopes: { type: NotificationSubjectType; id: string }[] = [subject];
    if (subject.type === 'document') {
      const project = await this.projectOf(subject.id);
      if (project) scopes.push({ type: 'project', id: project });
    }

    const rows = await this.prisma.notificationSubscription.findMany({
      where: { OR: scopes.map((s) => ({ subjectType: s.type, subjectId: s.id })) },
      select: { userId: true, subjectType: true, muted: true, reason: true },
    });

    const byUser = new Map<string, { muted: boolean; reason: string; specific: boolean }>();
    for (const row of rows) {
      const specific = row.subjectType !== 'project';
      const seen = byUser.get(row.userId);
      if (seen && seen.specific && !specific) continue;
      byUser.set(row.userId, { muted: row.muted, reason: row.reason, specific });
    }

    const out = new Map<string, NotificationReason>();
    for (const [userId, state] of byUser) {
      if (state.muted) continue;
      out.set(userId, reasonForSubscription(state.reason));
    }
    // A reply can beat auto-subscription. Respect explicit page and project mutes.
    if (requester && !byUser.has(requester)) out.set(requester, 'participant');
    // The author of the page is not treated as an implicit watcher here: they
    // are subscribed when they create it, so unwatching their own page works.
    return out;
  }

  /** The owner of a background run, read off the run row the event names. */
  private async runOwnerOf(event: KnowledgeEvent): Promise<string | null> {
    const id = event.subjectId;
    if (!id) return null;
    if (event.type.startsWith('workflow-run.') || event.type.startsWith('workflow-node.')) {
      const run = await this.prisma.workflowRun.findUnique({
        where: { id },
        select: { createdBy: true },
      });
      return run?.createdBy ?? null;
    }
    if (event.type.startsWith('agent.run.')) {
      const run = await this.prisma.agentRun.findUnique({
        where: { id },
        select: { createdBy: true },
      });
      return run?.createdBy ?? null;
    }
    if (event.type.startsWith('import.')) {
      const job = await this.prisma.importJob.findUnique({
        where: { id },
        select: { createdBy: true },
      });
      return job?.createdBy ?? null;
    }
    if (event.type.startsWith('export.')) {
      const job = await this.prisma.exportJob.findUnique({
        where: { id },
        select: { requestedBy: true },
      });
      return job?.requestedBy ?? null;
    }
    if (event.type.startsWith('connector.run.')) {
      const run = await this.prisma.connectorRun.findUnique({
        where: { id },
        select: { actorId: true },
      });
      return run?.actorId ?? null;
    }
    return null;
  }

  /**
   * Which of these people may read a row about this event (#76).
   *
   * An event about a page (a merge request's events carry its page) asks the
   * page; one about a project asks the project. One about neither — a run, an
   * import — has no page to vouch for it, so it reaches members and not
   * guests, who read nothing in the workspace they were not granted. A page
   * that is gone tells nobody: there is no chain left to check against.
   */
  private async readersOf(
    event: Pick<KnowledgeEvent, 'documentId'>,
    subject: { workspaceId: string; subjectType: NotificationSubjectType | null; subjectId: string | null },
    userIds: string[],
  ): Promise<Set<string>> {
    // The AUTH_MODE=none principal has no membership row and sees everything;
    // dropping it here would empty the dev inbox (see the actor rule above).
    const dev = userIds.filter((id) => isDevActor(id));
    const resource: AccessResource | null = event.documentId
      ? { type: 'document', id: event.documentId }
      : subject.subjectType === 'project' && subject.subjectId
        ? { type: 'project', id: subject.subjectId }
        : null;
    if (resource) {
      try {
        return new Set([...(await whoCanOpen(this.prisma, resource, userIds)), ...dev]);
      } catch (e) {
        if (e instanceof NotFoundException) return new Set(dev);
        throw e;
      }
    }
    const guests = await this.prisma.workspaceMember.findMany({
      where: { workspaceId: subject.workspaceId, userId: { in: userIds }, role: 'guest' },
      select: { userId: true },
    });
    const excluded = new Set(guests.map((r) => r.userId));
    return new Set(userIds.filter((id) => !excluded.has(id)));
  }

  /** Which of these people have switched this category off. */
  private async mutedBy(
    workspaceId: string,
    userIds: string[],
    category: NotificationCategory,
  ): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.prisma.notificationPreference.findMany({
      where: { workspaceId, userId: { in: userIds } },
      select: { userId: true, mutedCategories: true },
    });
    return rows
      .filter((r) => asCategories(r.mutedCategories).includes(category))
      .map((r) => r.userId);
  }

  private async projectOf(documentId: string): Promise<string | null> {
    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      select: { projectId: true },
    });
    return doc?.projectId ?? null;
  }

  // ------------------------------------------------------------ subscriptions

  /**
   * Start watching unless the person has said otherwise.
   *
   * A muted row is left exactly as it is — that is the whole point of storing
   * it — and so is an existing watch, so involvement never rewrites the reason
   * somebody is following something.
   */
  async ensureSubscription(
    workspaceId: string,
    userId: string,
    subjectType: NotificationSubjectType,
    subjectId: string,
    reason: string,
  ): Promise<void> {
    try {
      const existing = await this.prisma.notificationSubscription.findUnique({
        where: { userId_subjectType_subjectId: { userId, subjectType, subjectId } },
        select: { id: true },
      });
      if (existing) return;
      await this.prisma.notificationSubscription.create({
        data: { workspaceId, userId, subjectType, subjectId, reason },
      });
    } catch (e) {
      // A P2002 here means somebody else's request created the same row a
      // moment ago, which is the outcome we wanted anyway.
      this.logger.debug(`ensureSubscription no-op: ${(e as Error).message}`);
    }
  }

  /** Auto-subscribe on involvement, honouring the person's own preference. */
  async ensureSubscriptionOnComment(
    workspaceId: string,
    userId: string,
    subjectType: NotificationSubjectType,
    subjectId: string,
  ): Promise<void> {
    const prefs = await this.preferences(workspaceId, userId);
    if (!prefs.autoWatchOnComment) return;
    await this.ensureSubscription(workspaceId, userId, subjectType, subjectId, 'participant');
  }

  /**
   * The node a subject's access is decided on, for the controller to check
   * before someone starts watching it (#773): a merge request is its page.
   */
  async subjectResource(
    workspaceId: string,
    subjectType: NotificationSubjectType,
    subjectId: string,
  ): Promise<AccessResource> {
    await this.assertSubjectInWorkspace(workspaceId, subjectType, subjectId);
    if (subjectType === 'project') return { type: 'project', id: subjectId };
    if (subjectType === 'document') return { type: 'document', id: subjectId };
    const mergeRequest = await this.prisma.mergeRequest.findUniqueOrThrow({
      where: { id: subjectId },
      select: { documentId: true },
    });
    return { type: 'document', id: mergeRequest.documentId };
  }

  /** Muting or forgetting a subject the caller can no longer open still works; only the answer's title is withheld. */
  async setSubscription(
    scope: AccessScope,
    subjectType: NotificationSubjectType,
    subjectId: string,
    state: SubscriptionState,
  ): Promise<ListNotificationSubscriptionsResponse> {
    const { workspaceId, userId } = scope;
    await this.assertSubjectInWorkspace(workspaceId, subjectType, subjectId);

    if (state === 'default') {
      await this.prisma.notificationSubscription.deleteMany({
        where: { userId, subjectType, subjectId },
      });
    } else {
      const data = { workspaceId, userId, subjectType, subjectId, muted: state === 'muted' };
      await this.prisma.notificationSubscription.upsert({
        where: { userId_subjectType_subjectId: { userId, subjectType, subjectId } },
        // A person pressing Watch owns the row from then on, so the reason
        // becomes 'manual' even if involvement created it.
        update: { muted: data.muted, reason: 'manual' },
        create: { ...data, reason: 'manual' },
      });
    }
    return this.listSubscriptions(scope, { subjectType, subjectId });
  }

  /**
   * What the caller watches, newest first.
   *
   * Paged like every other list here — `take: limit + 1` and the last row's id
   * as the cursor. It used to return a flat `take: 500`, which the settings
   * page rendered in full; the cap meant the 501st subscription was simply
   * invisible, and the 500 before it were 500 rows of DOM for a panel that
   * shows eight.
   *
   * The pagination options are optional because `setSubscription` calls this
   * filtered to one subject to answer "what is this button's state now".
   */
  async listSubscriptions(
    scope: AccessScope,
    filter: {
      subjectType?: NotificationSubjectType;
      subjectId?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<ListNotificationSubscriptionsResponse> {
    const { workspaceId, userId } = scope;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.notificationSubscription.findMany({
      where: {
        workspaceId,
        userId,
        ...(filter.subjectType ? { subjectType: filter.subjectType } : {}),
        ...(filter.subjectId ? { subjectId: filter.subjectId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(filter.cursor ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const titles = await this.titlesOf(page, scope);
    const subscriptions: NotificationSubscriptionEntry[] = page.map((r) => ({
      id: r.id,
      subjectType: r.subjectType as NotificationSubjectType,
      subjectId: r.subjectId,
      title: titles.get(r.subjectId) ?? null,
      state: r.muted ? 'muted' : 'watching',
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    }));
    return {
      workspaceId,
      subscriptions,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  /**
   * What each subject on this page is called, in three queries rather than one
   * per row.
   *
   * The titles are not denormalized onto the subscription: a page renamed after
   * somebody started watching it must show its current name, and a stored copy
   * would be a second answer to a question the subject already answers. Three
   * `IN` lookups over at most one page of rows is cheap enough that caching it
   * would cost more than it saves.
   *
   * A subject that no longer exists is simply absent, and the caller renders
   * the id — the honest thing to show for something that is gone. So is one the
   * caller cannot open now (#773): a page restricted after they started watching
   * must not keep telling them its renames.
   */
  private async titlesOf(
    rows: { subjectType: string; subjectId: string }[],
    scope: AccessScope,
  ): Promise<Map<string, string>> {
    const idsFor = (type: NotificationSubjectType): string[] => [
      ...new Set(rows.filter((r) => r.subjectType === type).map((r) => r.subjectId)),
    ];
    const documentIds = idsFor('document');
    const mergeRequestIds = idsFor('merge-request');
    const projectIds = idsFor('project');

    const [documents, mergeRequests, projects] = await Promise.all([
      documentIds.length
        ? this.prisma.document.findMany({
            where: { id: { in: documentIds } },
            select: { id: true, title: true, projectId: true, path: true, restrictedBy: true },
          })
        : [],
      mergeRequestIds.length
        ? this.prisma.mergeRequest.findMany({
            where: { id: { in: mergeRequestIds } },
            select: { id: true, title: true, document: { select: { projectId: true, path: true, restrictedBy: true } } },
          })
        : [],
      projectIds.length
        ? this.prisma.project.findMany({
            where: { id: { in: projectIds } },
            select: { id: true, name: true, restricted: true },
          })
        : [],
    ]);

    const titles = new Map<string, string>();
    for (const d of documents) if (canSee(scope, d)) titles.set(d.id, d.title);
    for (const m of mergeRequests) if (canSee(scope, m.document)) titles.set(m.id, m.title);
    for (const p of projects) if (canSeeProject(scope, p)) titles.set(p.id, p.name);
    return titles;
  }

  /**
   * A subject must belong to the workspace the caller was authorised against.
   *
   * The guard checked `?workspaceId=`; without this a member of workspace A
   * could watch a page in workspace B by naming its id, and would then be told
   * its title on every edit.
   */
  private async assertSubjectInWorkspace(
    workspaceId: string,
    subjectType: NotificationSubjectType,
    subjectId: string,
  ): Promise<void> {
    const owner = await workspaceOwnerOf(this.prisma, subjectType, subjectId);
    if (owner !== workspaceId) {
      throw new BadRequestException(t('error.notification.subjectNotInWorkspace'));
    }
  }

  // ------------------------------------------------------------ inbox

  async list(
    scope: AccessScope,
    principal: Principal,
    opts: { unread?: boolean; category?: NotificationCategory; limit?: number; cursor?: string } = {},
  ): Promise<ListNotificationsResponse> {
    const { workspaceId, userId } = scope;
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    const rows = await this.prisma.notification.findMany({
      where: {
        workspaceId,
        userId,
        ...(opts.unread ? { readAt: null } : {}),
        // Pushed into SQL rather than classified in Node: `typesForCategory`
        // inverts the classifier over the closed KNOWN_EVENT_TYPES vocabulary,
        // so the category stays a derived reading without costing an
        // over-fetch. `mention` is a reason, not a type — hence the branch.
        ...(opts.category === 'mention'
          ? { reason: 'mention' }
          : opts.category
            ? { type: { in: typesForCategory(opts.category) } }
            : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const runIds = page.flatMap((r) => r.type.startsWith('agent.run.') && r.subjectId ? [r.subjectId] : []);
    const [{ count, counts }, runs] = await Promise.all([
      this.unreadTallies(workspaceId, userId),
      notificationRuns(this.prisma, scope, principal, runIds),
    ]);

    return {
      workspaceId,
      entries: page.map((row) => toEntry(row, row.subjectId ? runs.get(row.subjectId) : undefined)),
      nextCursor: hasMore ? page[page.length - 1].id : null,
      unreadCount: count,
      counts,
    };
  }

  async unreadCount(workspaceId: string, userId: string): Promise<NotificationUnreadCountResponse> {
    const { count, counts } = await this.unreadTallies(workspaceId, userId);
    return { workspaceId, count, counts };
  }

  /**
   * Unread totals, overall and per category.
   *
   * One `groupBy` over type plus one count of mentions, rather than a query per
   * category: the categories are a reading of the type, so the database only
   * has to tell us how many of each type are unread and the split happens here.
   * (The `merge-request` list's `counts` does the same thing for statuses.)
   */
  private async unreadTallies(
    workspaceId: string,
    userId: string,
  ): Promise<{ count: number; counts: Record<NotificationCategory, number> }> {
    const grouped = await this.prisma.notification.groupBy({
      by: ['type', 'reason'],
      where: { workspaceId, userId, readAt: null },
      _count: { _all: true },
    });

    const counts = emptyCounts();
    let count = 0;
    for (const row of grouped) {
      const n = row._count._all;
      count += n;
      // Grouped by reason as well as type so the split matches what each row
      // displays under: every row lands in exactly one badge, and the badges
      // sum to the total the bell shows.
      const category = notificationRowCategory(row.type, row.reason);
      if (category) counts[category] += n;
    }
    return { count, counts };
  }

  /** Mark rows read. Always scoped by `userId`, so nobody can clear another inbox. */
  async markRead(
    workspaceId: string,
    userId: string,
    opts: { ids?: string[]; all?: boolean; category?: NotificationCategory },
  ): Promise<{ updated: number; unreadCount: number }> {
    if (!opts.all && !opts.ids?.length) {
      throw new BadRequestException(t('error.notification.nothingToMark'));
    }
    const { count: updated } = await this.prisma.notification.updateMany({
      where: {
        workspaceId,
        userId,
        readAt: null,
        ...(opts.ids?.length ? { id: { in: opts.ids } } : {}),
        ...(opts.category === 'mention'
          ? { reason: 'mention' }
          : opts.category
            ? { type: { in: typesForCategory(opts.category) } }
            : {}),
      },
      data: { readAt: new Date() },
    });
    const { count } = await this.unreadTallies(workspaceId, userId);
    return { updated, unreadCount: count };
  }

  // ------------------------------------------------------------ preferences

  /** The person's overrides folded onto the code defaults; no row means defaults. */
  async preferences(workspaceId: string, userId: string): Promise<NotificationPreferences> {
    const row = await this.prisma.notificationPreference.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    });
    return {
      workspaceId,
      mutedCategories: row ? asCategories(row.mutedCategories) : [],
      autoWatchOnComment: row?.autoWatchOnComment ?? true,
      emailDirected: row?.emailDirected ?? true,
    };
  }

  async updatePreferences(
    workspaceId: string,
    userId: string,
    patch: { mutedCategories?: NotificationCategory[]; autoWatchOnComment?: boolean; emailDirected?: boolean },
  ): Promise<NotificationPreferences> {
    const current = await this.preferences(workspaceId, userId);
    const next = {
      mutedCategories: patch.mutedCategories ?? current.mutedCategories,
      autoWatchOnComment: patch.autoWatchOnComment ?? current.autoWatchOnComment,
      emailDirected: patch.emailDirected ?? current.emailDirected,
    };
    const data = {
      mutedCategories: next.mutedCategories as object,
      autoWatchOnComment: next.autoWatchOnComment,
      emailDirected: next.emailDirected,
    };
    await this.prisma.notificationPreference.upsert({
      where: { userId_workspaceId: { userId, workspaceId } },
      update: data,
      create: { userId, workspaceId, ...data },
    });
    return { workspaceId, ...next };
  }
}

// --------------------------------------------------------------------------- helpers

/**
 * Which watchable thing an event is about.
 *
 * Merge-request events name the MR in `subjectId` (see
 * `MergeRequestsService.recordActivity`), and everything else that carries a
 * `documentId` is about that page — including `document.comment.*`, whose
 * `subjectId` is the thread. Watching is per page, never per thread: a thread
 * is a place inside a page, not something somebody would follow separately.
 */
function watchSubjectOf(
  event: KnowledgeEvent,
): { type: NotificationSubjectType; id: string } | null {
  if (event.type.startsWith('merge-request.')) {
    return event.subjectId ? { type: 'merge-request', id: event.subjectId } : null;
  }
  if (event.documentId) return { type: 'document', id: event.documentId };
  return null;
}

/**
 * The thing a coalesced row is about — what the reader would click.
 *
 * The subject, not the event: three edits to one page collapse into one row,
 * and so do four replies in one merge request. `null` disables coalescing for
 * a row that names nothing specific, which is safer than collapsing unrelated
 * events onto each other.
 */
function coalesceKey(input: { subjectId: string | null; documentId: string | null }): string | null {
  return input.subjectId ?? input.documentId;
}

/** How a subscription's origin reads as a notification reason. */
function reasonForSubscription(reason: string): NotificationReason {
  return reason === 'author' || reason === 'participant' ? reason : 'watching';
}

/** Keep the strongest claim when two rules name the same person. */
function claim(
  into: Map<string, NotificationReason>,
  userId: string,
  reason: NotificationReason,
): void {
  const seen = into.get(userId);
  if (!seen || notificationReasonRank(reason) > notificationReasonRank(seen)) {
    into.set(userId, reason);
  }
}

function emptyCounts(): Record<NotificationCategory, number> {
  return Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, 0])) as Record<
    NotificationCategory,
    number
  >;
}

/** A Json column read back as a category list, dropping anything unrecognised. */
function asCategories(value: unknown): NotificationCategory[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is NotificationCategory =>
    (NOTIFICATION_CATEGORIES as readonly unknown[]).includes(v),
  );
}

interface NotificationRow {
  id: string;
  workspaceId: string;
  type: string;
  reason: string;
  actor: string | null;
  documentId: string | null;
  subjectType: string | null;
  subjectId: string | null;
  title: string | null;
  metadata: unknown;
  readAt: Date | null;
  createdAt: Date;
}

function toEntry(row: NotificationRow, run?: NotificationAgentRun): NotificationEntry {
  const entry: NotificationEntry = {
    id: row.id,
    workspaceId: row.workspaceId,
    type: row.type,
    category: notificationRowCategory(row.type, row.reason),
    reason: row.reason,
    actor: row.actor,
    documentId: row.documentId,
    subjectType: (row.subjectType as NotificationSubjectType | null) ?? null,
    subjectId: row.subjectId,
    title: row.title,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
  if (row.type.startsWith('agent.run.')) {
    // Deliveries and old rows have no authorized snapshot. Even a stale title
    // or a legacy document link must not survive a missing run.
    const count = entry.metadata.count;
    entry.metadata = run && typeof count === 'number' ? { count } : {};
    entry.actor = entry.title = entry.documentId = entry.subjectType = null;
    if (run) entry.agentRun = run;
    else entry.subjectId = null;
  }
  return entry;
}
