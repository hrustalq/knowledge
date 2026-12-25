import { withSubjectLock } from '../common/subject-lock.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  AnswerCitation,
  AnswerConfidence,
  AssistantFlowAnswer,
  AssistantSource,
  AssistantShareMode,
  AssistantMessageInfo,
  AssistantMessageRole,
  AssistantPrompt,
  AssistantThreadContext,
  AssistantThreadSummary,
  AssistantToolCall,
  AssistantUiBlock,
  CreateAssistantThreadResponse,
  DeleteAssistantThreadResponse,
  GetAssistantThreadResponse,
  ListAssistantThreadsResponse,
  TruncateAssistantThreadResponse,
  UpdateAssistantThreadResponse,
} from '@knowledge/contracts';
import { canReceiveAssistantChat, openedMergeRequests } from '@knowledge/contracts';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { EventsPublisher } from '../events/events.publisher.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Prisma } from '@prisma/client';
import type { AssistantMessage, AssistantThread } from '@prisma/client';
import { t } from '../i18n/t.js';
import { openingTitle, substantive, titleExcerpt } from './thread-title.js';
import { AnswerFeedbackService } from '../feedback/answer-feedback.service.js';
import { AiConfigService } from '../ai/ai-config.service.js';
import { chatProse } from './chat-prose.js';
import { openFlow, type ChainMessage, type DecisionDraft, type StoredPrompt } from './flow-chain.js';

// The resolved agent belongs to the same call as the model pin. A reply
// without metering still has an identity, but no token counts to display.
type StoredTurnContext = Pick<AssistantMessageInfo, 'recalledMessage' | 'agentKey'> & { pin: string | null } & (AssistantThreadContext | { model?: never });

// User rows carry only the requested IDs. Resolve names with the viewer's
// roster, and always recheck access when using the IDs to ground a new turn.
type RequestedContext = Pick<AssistantMessageInfo, 'documentRefs' | 'skillIds'>;

function requestedContext({ documentRefs, skillIds }: RequestedContext): RequestedContext | undefined {
  if (!documentRefs?.length && !skillIds?.length) return;
  const refs: RequestedContext = {};
  if (documentRefs?.length) refs.documentRefs = [...new Set(documentRefs)];
  if (skillIds?.length) refs.skillIds = [...new Set(skillIds)];
  return refs;
}

function messageContext(message: AssistantMessage) {
  if (message.role === 'user') return requestedContext((message.contextUsage ?? {}) as RequestedContext);
  const { agentKey, recalledMessage } = (message.contextUsage as StoredTurnContext | null) ?? {};
  return { agentKey, recalledMessage };
}

const withShares = { shares: { select: { userId: true, mode: true } } } as const;
type ThreadWithShares = Prisma.AssistantThreadGetPayload<{ include: typeof withShares }>;

const DEFAULT_THREAD_PAGE = 50;
const MAX_THREAD_PAGE = 100;

/**
 * Persistence and sharing for multi-turn threads. AssistantService runs the
 * turn and publishes its progress. Access changes go only to affected users.
 */
@Injectable()
export class AssistantThreadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly feedback: AnswerFeedbackService,
    private readonly aiConfig: AiConfigService,
    private readonly events: EventsPublisher,
  ) {}

  async createThread(
    workspaceId: string,
    createdBy: string,
    opts: { documentId?: string; title?: string } = {},
  ): Promise<CreateAssistantThreadResponse> {
    const thread = await this.prisma.assistantThread.create({
      data: {
        workspaceId,
        documentId: opts.documentId ?? null,
        title: opts.title ?? null,
        titleOrigin: opts.title == null ? 'new' : 'manual',
        createdBy,
      },
    });
    return { thread: this.toSummary(thread) };
  }

  /**
   * The rail's roster. Cursor pagination is keyset over `updatedAt` (the sort
   * key) rather than an offset, so a thread bumped to the top by a reply in
   * another tab cannot make a later page skip or repeat a row.
   */
  async listThreads(
    workspaceId: string,
    viewerId: string,
    opts: { search?: string; limit?: number; cursor?: string; archived?: string } = {},
  ): Promise<ListAssistantThreadsResponse> {
    const take = Math.min(Math.max(opts.limit ?? DEFAULT_THREAD_PAGE, 1), MAX_THREAD_PAGE);
    const search = opts.search?.trim();
    const before = opts.cursor ? new Date(opts.cursor) : null;
    const rows = await this.prisma.assistantThread.findMany({
      where: {
        workspaceId,
        // Keep this disjunction separate from the search OR, including for archives.
        AND: [{ OR: [{ createdBy: viewerId }, { shares: { some: { userId: viewerId } } }] }],
        archivedAt: opts.archived === 'true' ? { not: null } : null,
        ...(before && !Number.isNaN(before.getTime()) ? { updatedAt: { lt: before } } : {}),
        // A chat is findable by what was said in it, not only by its title —
        // most threads never get renamed, so title-only search finds nothing.
        ...(search
          ? {
              OR: [
                { title: { contains: search, mode: 'insensitive' as const } },
                { messages: { some: { content: { contains: search, mode: 'insensitive' as const } } } },
              ],
            }
          : {}),
      },
      include: withShares,
      orderBy: { updatedAt: 'desc' },
      take: take + 1,
    });
    const page = rows.slice(0, take);
    const nextCursor = rows.length > take ? (page.at(-1)?.updatedAt.toISOString() ?? null) : null;
    if (page.length === 0) return { threads: [], nextCursor: null };
    // Prisma distinct can fetch every message before deduplicating in memory.
    const latest = await this.prisma.$queryRaw<{ threadId: string; content: string | null }[]>`
      SELECT t.id AS "threadId", (
        SELECT left(content, 140) FROM assistant_messages
        WHERE thread_id = t.id ORDER BY created_at DESC, id DESC LIMIT 1
      ) AS content FROM assistant_threads t WHERE t.id IN (${Prisma.join(page.map(({ id }) => Prisma.sql`${id}::uuid`))})
    `;
    const previewByThread = new Map(latest.map((m) => [m.threadId, m.content]));
    return {
      threads: page.map((t) => this.toSummary(t, previewByThread.get(t.id) ?? undefined, viewerId)),
      nextCursor,
    };
  }

  // Serialize the first private read against a concurrent grant. A fork inherits both guards.
  async markPrivatePackage(threadId: string, ownerId: string) {
    await withSubjectLock(this.prisma, `assistant-share:${threadId.toLowerCase()}`, async () => {
      const thread = await this.getThreadOrThrow(threadId);
      if (thread.createdBy !== ownerId || thread.shares.length) throw new ConflictException(t('error.assistant.privatePackage'));
      await this.prisma.assistantThread.update({
        where: { id: threadId }, data: { privatePackage: true, privateContextAt: thread.privateContextAt ?? new Date() },
      });
    });
  }

  async shareThread(threadId: string, userId: string, mode: AssistantShareMode | null): Promise<UpdateAssistantThreadResponse> {
    const thread = await this.getThreadOrThrow(threadId);
    const { workspaceId, createdBy } = thread;
    if (mode === null) {
      // A departed member's grant must remain revocable.
      await this.prisma.assistantThreadShare.deleteMany({ where: { threadId, userId } });
    } else {
      const member = await this.prisma.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } }, select: { role: true, userId: true, user: { select: { disabledAt: true } } },
      });
      if (!member || !canReceiveAssistantChat(createdBy, { ...member, disabled: !!member.user.disabledAt })) {
        throw new BadRequestException(t('error.assistant.invalidShareMember'));
      }
      await withSubjectLock(this.prisma, `assistant-share:${threadId.toLowerCase()}`, async () => {
        if ((await this.getThreadOrThrow(threadId)).privatePackage) throw new ConflictException(t('error.assistant.privatePackage'));
        await this.prisma.assistantThreadShare.upsert({
          where: { threadId_userId: { threadId, userId } },
          create: { threadId, userId, mode },
          update: { mode },
        });
      });
    }
    await this.notifyParticipants(thread, [userId, createdBy]);
    return { thread: this.toSummary(await this.getThreadOrThrow(threadId)) };
  }

  private async notifyParticipants(
    thread: { id: string; workspaceId: string; shares?: { userId: string }[] },
    recipients = thread.shares?.map(s => s.userId) ?? [],
  ) {
    await Promise.all(recipients.map(userId => this.events.publish({
      type: 'assistant.thread.changed', workspaceId: thread.workspaceId, subjectId: thread.id, userId,
    })));
  }

  async updateThread(
    threadId: string,
    patch: { title?: string | null; modelId?: string | null; archived?: boolean; excludedFromAgentSearch?: boolean },
  ): Promise<UpdateAssistantThreadResponse> {
    const current = await this.getThreadOrThrow(threadId);
    // A pin from another tenant would route this workspace's turns — and its
    // tokens — through a provider its admins never configured. Only what the
    // picker offers can be pinned: an "In chat" model of a provider that is on.
    if (patch.modelId) {
      const model = await this.prisma.aiModel.findFirst({
        where: { id: patch.modelId, workspaceId: current.workspaceId, inChat: true },
        select: { provider: { select: { enabled: true } } },
      });
      if (!model || model.provider?.enabled === false) {
        throw new NotFoundException(t('error.ai.modelUnavailable', { id: patch.modelId }));
      }
    }
    // Metadata changes preserve the time of the last turn.
    const data: Prisma.AssistantThreadUpdateInput = { updatedAt: current.updatedAt };
    if (patch.title !== undefined) {
      const title = blankToNull(patch.title);
      data.title = title ?? await this.firstTitle(threadId);
      data.titleOrigin = title ? 'manual' : 'cleared';
      data.titleVersion = { increment: 1 };
    }
    if (patch.modelId !== undefined) data.modelId = patch.modelId;
    if (patch.excludedFromAgentSearch !== undefined) data.excludedFromAgentSearch = patch.excludedFromAgentSearch;
    if (patch.archived !== undefined) data.archivedAt = patch.archived ? new Date() : null;
    const thread = await this.prisma.assistantThread.update({ where: { id: threadId }, data, include: withShares });
    if (patch.title !== undefined) await this.notifyTitle(thread);
    else await this.notifyParticipants(thread);
    return { thread: this.toSummary(thread) };
  }

  /** Deletes the thread and its history. No FK cascade on the relation, so messages go first. */
  async deleteThread(threadId: string): Promise<DeleteAssistantThreadResponse> {
    const thread = await this.getThreadOrThrow(threadId);
    await this.prisma.$transaction([
      this.prisma.assistantMessage.deleteMany({ where: { threadId } }),
      this.prisma.assistantThread.delete({ where: { id: threadId } }),
    ]);
    await this.notifyParticipants(thread);
    return { ok: true };
  }

  /** Copy stored turns in one snapshot, including private flow state, never votes or usage rows. */
  async forkThread(threadId: string, messageId?: string): Promise<CreateAssistantThreadResponse> {
    return this.prisma.$transaction(async (tx) => {
      const source = await tx.assistantThread.findUnique({ where: { id: threadId } });
      if (!source) throw new NotFoundException(t('error.assistant.threadNotFound', { id: threadId }));
      const { workspaceId, createdBy, documentId, modelId, level, privatePackage, privateContextAt } = source;
      const thread = await tx.assistantThread.create({
        data: {
          workspaceId, createdBy, documentId, modelId, level, privatePackage, privateContextAt,
          excludedFromAgentSearch: source.excludedFromAgentSearch,
          titleOrigin: 'fork',
          title: source.title ? t('assistant.forkTitle', { title: source.title }).slice(0, 300) : null,
        },
      });
      // New random ids must not reorder messages with identical timestamps.
      const through = messageId ? Prisma.sql`AND (created_at, id) <= (
        SELECT created_at, id FROM assistant_messages WHERE thread_id = ${threadId}::uuid AND id = ${messageId}::uuid
      )` : Prisma.empty;
      const copied = await tx.$executeRaw`
        INSERT INTO assistant_messages (id, thread_id, author_id, role, content, tool_calls, sources, ui_blocks,
          prompt, citations, confidence, answer, context_usage, created_at)
        SELECT gen_random_uuid(), ${thread.id}::uuid, author_id, role, content, tool_calls, sources, ui_blocks,
          prompt, citations, confidence, answer, context_usage,
          created_at - (row_number() OVER (ORDER BY created_at DESC, id DESC) - 1) * interval '1 microsecond'
        FROM assistant_messages WHERE thread_id = ${threadId}::uuid ${through}
      `;
      if (messageId && !copied) throw new NotFoundException(t('error.assistant.messageNotFound', { messageId, threadId }));
      return { thread: this.toSummary(thread) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** Rewind inclusively, using the same stable ordering as history and forks. */
  async truncateFrom(threadId: string, messageId: string, viewerId?: string): Promise<TruncateAssistantThreadResponse> {
    const removed = await this.prisma.$transaction(async (tx) => {
      const count = await tx.$executeRaw`
        DELETE FROM assistant_messages WHERE thread_id = ${threadId}::uuid AND (created_at, id) >= (
          SELECT created_at, id FROM assistant_messages WHERE thread_id = ${threadId}::uuid AND id = ${messageId}::uuid
        )
      `;
      if (!count) throw new NotFoundException(t('error.assistant.messageNotFound', { messageId, threadId }));
      await tx.assistantThread.update({ where: { id: threadId }, data: { updatedAt: new Date() } });
      return count;
    });
    const page = await this.getThread(threadId, viewerId);
    await this.notifyParticipants(page.thread);
    return { ...page, removed };
  }

  private async firstTitle(threadId: string): Promise<string> {
    const first = await this.prisma.assistantMessage.findFirst({
      where: { threadId, role: 'user' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { content: true },
    });
    return openingTitle(first?.content ?? '');
  }

  private notifyTitle(thread: ThreadWithShares) {
    return this.notifyParticipants(thread, [thread.createdBy, ...thread.shares.map(share => share.userId)]);
  }

  async autoTitle(thread: ThreadWithShares): Promise<void> {
    if (thread.titleOrigin !== 'new') return;
    const title = await this.firstTitle(thread.id);
    const [saved] = await this.prisma.assistantThread.updateManyAndReturn({
      where: { id: thread.id, title: null, titleOrigin: 'new', titleVersion: thread.titleVersion },
      data: { title, titleOrigin: 'fallback', titleVersion: { increment: 1 } },
      select: { title: true, titleOrigin: true, titleVersion: true },
    });
    if (!saved) return;
    Object.assign(thread, saved);
    void this.notifyTitle(thread);
  }

  /** Claim before spending. A failed call consumes the attempt, without bumping the chat's activity time. */
  async refineTitle(
    thread: AssistantThread,
    question: string,
    reply: string,
    suggest: (excerpt: string) => Promise<string | null>,
  ): Promise<void> {
    if (thread.titleOrigin !== 'fallback' || !reply.trim() || reply === t('error.assistant.roundsExhausted')) return;
    const excerpt = titleExcerpt(question);
    if (!substantive(excerpt)) return;

    const unchanged = Prisma.sql`id = ${thread.id}::uuid AND title_version = ${thread.titleVersion} AND title = ${thread.title}`;
    const claimed = await this.prisma.$executeRaw`
      UPDATE assistant_threads SET title_origin = 'attempted'
      WHERE ${unchanged} AND title_origin = 'fallback'
    `;
    if (!claimed) return;
    const title = await suggest(excerpt);
    if (!title) return;
    const applied = await this.prisma.$executeRaw`
      UPDATE assistant_threads SET title = ${title}, title_origin = 'generated', title_version = title_version + 1
      WHERE ${unchanged} AND title_origin = 'attempted'
    `;
    if (applied) await this.notifyTitle(await this.getThreadOrThrow(thread.id));
  }

  /**
   * The thread and its history. With a `viewerId`, each assistant reply also
   * carries that person's own vote (docs/features/38, phase 2) — one batched
   * read, so the thumbs survive a reload without a request per message.
   */
  async getThread(
    threadId: string,
    viewerId?: string,
    { limit = 12, cursor }: { limit?: number; cursor?: string } = {},
  ): Promise<GetAssistantThreadResponse> {
    const thread = await this.getThreadOrThrow(threadId);
    if (cursor && !await this.prisma.assistantMessage.findFirst({
      where: { threadId, id: cursor }, select: { id: true },
    })) throw new NotFoundException(t('error.assistant.messageNotFound', { messageId: cursor, threadId }));
    const rows = await this.prisma.assistantMessage.findMany({
      where: { threadId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      cursor: cursor ? { id: cursor } : undefined,
      skip: cursor ? 1 : 0,
      take: limit + 1,
    });
    const messages = rows.slice(0, limit).reverse();
    const votes = viewerId
      ? await this.feedback.ownVotes(
          messages.filter((m) => m.role === 'assistant').map((m) => m.id),
          viewerId,
        )
      : new Map();
    return {
      thread: this.toSummary(thread, cursor ? undefined : messages.at(-1)?.content, viewerId),
      nextCursor: rows.length > limit ? messages[0]!.id : null,
      messages: messages.map((m) =>
        m.role === 'assistant' ? { ...this.toMessageInfo(m), feedback: votes.get(m.id) ?? null } : this.toMessageInfo(m),
      ),
      ...(!cursor && rows.length > limit ? await this.earlierReferences(threadId, messages[0]!.id) : {}),
      context: cursor ? null : await this.contextForMessages(thread, messages, rows.length > limit),
    };
  }

  private async earlierReferences(threadId: string, before: string) {
    const [earlierSources, calls] = await Promise.all([
      this.earlierSources(threadId, before),
      this.prisma.$queryRaw<Pick<AssistantToolCall, 'tool' | 'label' | 'ok'>[]>`
        SELECT c->>'tool' AS tool, c->>'label' AS label, true AS ok
        FROM assistant_messages m
        CROSS JOIN LATERAL jsonb_array_elements(m.tool_calls) WITH ORDINALITY AS calls(c, ord)
        WHERE m.thread_id = ${threadId}::uuid AND m.role = 'assistant'
          AND c->'ok' = 'true'::jsonb AND c->>'label' LIKE '!%'
          AND (m.created_at, m.id) < (
            SELECT created_at, id FROM assistant_messages WHERE thread_id = ${threadId}::uuid AND id = ${before}::uuid
          )
        ORDER BY m.created_at, m.id, ord
      `,
    ]);
    return { earlierSources, earlierMergeRequests: openedMergeRequests(calls) };
  }

  // The sources rail covers the whole authorized thread, even when only a
  // screenful of messages is loaded. Select the newest copy per source in PG
  // (assistantSourceKey), using the same timestamp tie-break as pagination.
  private async earlierSources(threadId: string, before: string): Promise<AssistantSource[]> {
    const rows = await this.prisma.$queryRaw<{ source: AssistantSource }[]>`
      SELECT source FROM (
        SELECT DISTINCT ON (identity_key) source, created_at, id, ord FROM (
          SELECT s.source, m.created_at, m.id, s.ord,
            CASE s.source->>'kind'
              WHEN 'web' THEN s.source->>'url'
              WHEN 'chat' THEN 'chat:' || (s.source->>'chunkId')
              ELSE s.source->>'documentId'
            END AS identity_key
          FROM assistant_messages m
          CROSS JOIN LATERAL jsonb_array_elements(m.sources) WITH ORDINALITY AS s(source, ord)
          WHERE m.thread_id = ${threadId}::uuid AND (m.created_at, m.id) < (
            SELECT created_at, id FROM assistant_messages WHERE thread_id = ${threadId}::uuid AND id = ${before}::uuid
          )
        ) entries
        ORDER BY identity_key, created_at DESC, id DESC, ord DESC
      ) latest ORDER BY created_at, id, ord
    `;
    return rows.map(row => row.source);
  }

  /** The newest surviving reply owns its context, even after a rewind and reload. */
  private async contextForMessages(thread: AssistantThread, messages: AssistantMessage[], hasMore: boolean): Promise<AssistantThreadContext | null> {
    let reply: Pick<AssistantMessage, 'contextUsage' | 'createdAt'> | null | undefined =
      messages.findLast((message) => message.role === 'assistant' && message.contextUsage)
      ?? messages.findLast((message) => message.role === 'assistant');
    // A small page can consist entirely of unanswered questions.
    if (!reply && hasMore) {
      reply = await this.prisma.assistantMessage.findFirst({
        where: { threadId: thread.id, role: 'assistant' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { contextUsage: true, createdAt: true },
      });
    }
    if (!reply) return null;
    const usage = reply.contextUsage as unknown as StoredTurnContext | null;
    if (!usage?.model) return this.threadContext(thread, reply.createdAt);
    const { pin, agentKey: _agentKey, recalledMessage: _recalled, ...saved } = usage;
    // A selected agent may run on its own model. Keep that actual window
    // unless the reader has since switched the thread's model.
    if (pin === thread.modelId) return saved;
    const config = await this.aiConfig.resolveFor(thread.workspaceId, 'chat', thread.modelId);
    return {
      ...saved,
      model: config.model,
      limitTokens: config.contextLimit,
      measuredModel: saved.model === config.model ? undefined : saved.model,
    };
  }

  /** Legacy replies have totals only. Skip support checks, failed calls and rewound turns. */
  async threadContext(thread: AssistantThread, until?: Date): Promise<AssistantThreadContext | null> {
    const where: Prisma.AiUsageWhereInput = {
      threadId: thread.id,
      operation: { in: ['chat', 'chat-stream'] },
      ok: true,
    };
    if (until) where.createdAt = { lte: until };
    const [last, config] = await Promise.all([
      this.prisma.aiUsage.findFirst({
        where,
        orderBy: { createdAt: 'desc' },
        select: { promptTokens: true, completionTokens: true, estimated: true, model: true },
      }),
      this.aiConfig.resolveFor(thread.workspaceId, 'chat', thread.modelId),
    ]);
    if (!last) return null;
    return {
      usedTokens: last.promptTokens + last.completionTokens,
      limitTokens: config.contextLimit,
      model: config.model,
      estimated: last.estimated,
      measuredModel: last.model === config.model ? undefined : last.model,
    };
  }

  async getThreadOrThrow(threadId: string, senderId?: string): Promise<ThreadWithShares> {
    // Recheck with the turn snapshot in case access changed since the guard.
    const thread = await this.prisma.assistantThread.findUnique({
      where: {
        id: threadId,
        OR: senderId ? [{ createdBy: senderId }, { shares: { some: { userId: senderId, mode: 'cowork' } } }] : undefined,
      },
      include: withShares,
    });
    if (!thread) throw new NotFoundException(t('error.assistant.threadNotFound', { id: threadId }));
    return thread;
  }

  /**
   * One message of this thread, or null — the read an accepted handoff
   * validates its offer through (#1478). Scoped by `threadId` in the query, so
   * a message id from another conversation reads as absent rather than as
   * context this turn may carry across.
   */
  async messageInThread(threadId: string, messageId: string): Promise<AssistantMessageInfo | null> {
    const row = await this.prisma.assistantMessage.findFirst({ where: { id: messageId, threadId } });
    return row ? this.toMessageInfo(row) : null;
  }

  /** Only this server-side walk of the current run gets the private proposal on its first form. */
  async currentFlow(threadId: string) {
    const rows = await this.prisma.assistantMessage.findMany({
      where: { threadId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { role: true, prompt: true, answer: true },
      take: 40,
    });
    return openFlow(rows.reverse() as unknown as ChainMessage[]);
  }

  /** Prior turns for the provider call, oldest first, most recent last. */
  async recentHistory(threadId: string, limit = 16): Promise<AssistantMessageInfo[]> {
    const rows = await this.prisma.assistantMessage.findMany({
      where: { threadId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.reverse().map((m) => this.toMessageInfo(m));
  }

  async appendMessage(
    threadId: string,
    role: AssistantMessageRole,
    content: string,
    opts: RequestedContext & {
      authorId?: string;
      toolCalls?: AssistantToolCall[];
      sources?: AssistantSource[];
      uiBlocks?: AssistantUiBlock[];
      prompt?: AssistantPrompt | null;
      decisionDraft?: DecisionDraft;
      citations?: AnswerCitation[];
      confidence?: AnswerConfidence | null;
      answer?: AssistantFlowAnswer | null;
      contextUsage?: StoredTurnContext;
    } = {},
  ): Promise<AssistantMessageInfo> {
    const [message] = await this.prisma.$transaction([
      this.prisma.assistantMessage.create({
        data: {
          threadId,
          role,
          authorId: opts.authorId,
          content,
          toolCalls: (opts.toolCalls ?? []) as object,
          sources: (opts.sources ?? []) as object,
          uiBlocks: (opts.uiBlocks ?? []) as object,
          // Prisma distinguishes a SQL NULL from a JSON `null` literal; a turn
          // that asked nothing wants the column empty, not the string "null".
          prompt: opts.prompt
            ? ({ ...opts.prompt, decisionDraft: opts.decisionDraft } as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          citations: (opts.citations ?? []) as object,
          // Same NULL-vs-null rule as `prompt`: a turn that was not assessed
          // (a user turn, a disabled provider) leaves the column empty.
          confidence: opts.confidence ? (opts.confidence as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          contextUsage: (role === 'user' ? requestedContext(opts) : opts.contextUsage) as unknown as Prisma.InputJsonValue | undefined,
          answer: opts.answer ? (opts.answer as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        },
      }),
      this.prisma.assistantThread.update({ where: { id: threadId }, data: { updatedAt: new Date() } }),
    ]);
    return this.toMessageInfo(message);
  }

  /** The support marks the decision check adds after a turn (#530); only the citations change. */
  async setCitations(messageId: string, citations: AnswerCitation[]): Promise<void> {
    await this.prisma.assistantMessage.update({ where: { id: messageId }, data: { citations: citations as object } });
  }

  private toSummary(
    thread: AssistantThread & { shares?: ThreadWithShares['shares'] },
    lastMessagePreview?: string,
    viewerId = thread.createdBy,
  ): AssistantThreadSummary {
    const shares = (thread.shares ?? []) as NonNullable<AssistantThreadSummary['shares']>;
    const grant = shares.find(s => s.userId === viewerId);
    if (viewerId !== thread.createdBy && !grant) throw new NotFoundException(t('error.assistant.threadNotFound', { id: thread.id }));
    return {
      ...(grant ? { sharedMode: grant.mode } : { shares, excludedFromAgentSearch: thread.excludedFromAgentSearch }),
      id: thread.id,
      archivedAt: thread.archivedAt?.toISOString() ?? null,
      workspaceId: thread.workspaceId,
      documentId: thread.documentId,
      title: thread.title,
      titleVersion: thread.titleVersion,
      modelId: thread.modelId,
      level: thread.level,
      createdBy: thread.createdBy,
      createdAt: thread.createdAt.toISOString(),
      updatedAt: thread.updatedAt.toISOString(),
      ...(lastMessagePreview !== undefined
        ? { lastMessagePreview: lastMessagePreview.slice(0, 140) }
        : {}),
    };
  }

  private toMessageInfo(m: AssistantMessage): AssistantMessageInfo {
    const stored = m.prompt as unknown as StoredPrompt | null;
    const prompt = stored ? { ...stored } : null;
    if (prompt) delete prompt.decisionDraft;
    const legacy = m.role === 'assistant' && m.content?.includes('[');
    const storedCitations = (m.citations ?? []) as unknown as AnswerCitation[];
    const citations = legacy ? storedCitations.map(c => ({ ...c })) : storedCitations;
    const content = legacy ? chatProse(m.content, citations) : m.content;
    return {
      id: m.id,
      threadId: m.threadId,
      role: m.role as AssistantMessageRole,
      authorId: m.authorId,
      ...messageContext(m),
      content: content === m.content ? content : content.trimEnd(),
      toolCalls: (m.toolCalls ?? []) as unknown as AssistantToolCall[],
      sources: (m.sources ?? []) as unknown as AssistantSource[],
      uiBlocks: (m.uiBlocks ?? []) as unknown as AssistantUiBlock[],
      prompt,
      citations,
      confidence: (m.confidence ?? null) as unknown as AnswerConfidence | null,
      answer: (m.answer ?? null) as unknown as AssistantFlowAnswer | null,
      createdAt: m.createdAt.toISOString(),
    };
  }
}
