import { Injectable, NotFoundException } from '@nestjs/common';
import { UUID_RE, type AssistantSessionHit, type AssistantSessionPage, type AssistantSessionWindow } from '@knowledge/contracts';
import { Prisma } from '@prisma/client';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import { visibilitySql } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { chatProse } from './chat-prose.js';

interface SessionQuery {
  query?: string;
  status?: 'active' | 'archived';
  from?: Date;
  to?: Date;
  projectId?: string;
  agentKey?: string;
  cursor?: string;
  limit?: number;
}

type Hit = Omit<AssistantSessionHit, 'date'> & { date: Date };
type Turn = Omit<AssistantSessionWindow['messages'][number], 'date'> & { date: Date };

/** Server-owned context. Never accept the owner or current thread from tool arguments. */
export interface HistoryContext {
  principal: Principal;
  workspaceId: string;
  currentThreadId?: string;
}

@Injectable()
export class AssistantHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
  ) {}

  private async scope(ctx: HistoryContext) {
    const where = await this.access.agentThreadWhere(ctx.principal, ctx.workspaceId);
    return { ...where, NOT: ctx.currentThreadId ? { id: ctx.currentThreadId } : undefined };
  }

  /** One result per session. Match the newest relevant turn, even if the latest turn is unrelated. */
  async sessions(ctx: HistoryContext, q: SessionQuery = {}): Promise<AssistantSessionPage> {
    const scope = await this.scope(ctx);
    const empty = { sessions: [], nextCursor: null };
    const term = q.query?.trim();
    if (q.query !== undefined && (!term || term.length > 200)) return empty;
    if (q.cursor !== undefined && !UUID_RE.test(q.cursor)) return empty;
    if (q.projectId !== undefined && !UUID_RE.test(q.projectId)) return empty;
    const requested = q.limit ?? 5;
    const limit = Number.isInteger(requested) ? Math.min(20, Math.max(1, requested)) : 5;
    const start = term ? Prisma.sql`greatest(1, strpos(lower(content), lower(${term})) - 80)` : Prisma.sql`1`;
    let project = Prisma.empty;
    if (q.projectId) {
      const pages = await this.permissions.scopeFor(ctx.principal, ctx.workspaceId);
      project = Prisma.sql`AND EXISTS (
        SELECT 1 FROM documents d WHERE d.id = t.document_id AND d.workspace_id = t.workspace_id
          AND d.project_id = ${q.projectId}::uuid AND ${visibilitySql(pages, 'd')}
      )`;
    }
    // Preserve the database's microsecond ordering, including turns copied by a fork.
    // A cursor outside the filtered set gives no boundary and therefore no results.
    const rows = await this.prisma.$queryRaw<Hit[]>`
      WITH hits AS (
        SELECT t.id AS "threadId", left(t.title, 300) AS title, t.archived_at IS NOT NULL AS archived,
          m.id AS "messageId", coalesce(m.created_at, t.updated_at) AS date,
          coalesce(m.excerpt, left(t.title, 300), '') AS excerpt
        FROM assistant_threads t
        LEFT JOIN LATERAL (
          SELECT id, created_at, substring(content FROM ${start} FOR 320) AS excerpt
          FROM assistant_messages
          WHERE thread_id = t.id AND role IN ('user', 'assistant')
            ${term ? Prisma.sql`AND strpos(lower(content), lower(${term})) > 0` : Prisma.empty}
            ${q.from ? Prisma.sql`AND created_at >= ${q.from}` : Prisma.empty}
            ${q.to ? Prisma.sql`AND created_at < ${q.to}` : Prisma.empty}
            ${q.agentKey ? Prisma.sql`AND role = 'assistant' AND context_usage->>'agentKey' = ${q.agentKey}` : Prisma.empty}
          ORDER BY created_at DESC, id DESC LIMIT 1
        ) m ON true
        WHERE t.workspace_id = ${scope.workspaceId}::uuid AND t.created_by = ${scope.createdBy}::uuid
          AND t.excluded_from_agent_search = ${scope.excludedFromAgentSearch}
          ${scope.NOT ? Prisma.sql`AND t.id <> ${scope.NOT.id}::uuid` : Prisma.empty}
          ${q.status ? Prisma.sql`AND (t.archived_at IS NOT NULL) = ${q.status === 'archived'}` : Prisma.empty}
          ${project}
          AND (m.id IS NOT NULL OR (
            ${!q.agentKey}
            ${term ? Prisma.sql`AND strpos(lower(t.title), lower(${term})) > 0` : Prisma.empty}
            ${q.from ? Prisma.sql`AND t.updated_at >= ${q.from}` : Prisma.empty}
            ${q.to ? Prisma.sql`AND t.updated_at < ${q.to}` : Prisma.empty}
          ))
      )
      SELECT * FROM hits
      ${q.cursor ? Prisma.sql`WHERE (date, "threadId") < (SELECT date, "threadId" FROM hits WHERE "threadId" = ${q.cursor}::uuid)` : Prisma.empty}
      ORDER BY date DESC, "threadId" DESC LIMIT ${limit + 1}
    `;
    if (!rows.length) return empty;
    const visible = await this.prisma.assistantThread.findMany({
      where: {
        ...await this.scope(ctx),
        OR: rows.map(({ threadId, messageId }) => ({ id: threadId, ...(messageId && { messages: { some: { id: messageId } } }) })),
      },
      select: { id: true },
    });
    const kept = rows.filter(row => visible.some(thread => thread.id === row.threadId));
    const sessions = kept.slice(0, limit).map(row => ({ ...row, date: row.date.toISOString() }));
    return { sessions, nextCursor: kept.length > limit ? sessions.at(-1)!.threadId : null };
  }

  async citation(principal: Principal, threadId: string, messageId: string) {
    const thread = await this.prisma.assistantThread.findUnique({
      where: { id: threadId, createdBy: principal.userId }, select: { workspaceId: true },
    });
    if (!thread) throw new NotFoundException(t('error.assistant.threadNotFound', { id: threadId }));
    return this.read({ principal, workspaceId: thread.workspaceId }, threadId, messageId);
  }

  /** Up to three turns either side of the anchor, or the latest seven when omitted. */
  async read(ctx: HistoryContext, threadId: string, messageId?: string): Promise<AssistantSessionWindow> {
    const missing = () => new NotFoundException(t('error.assistant.threadNotFound', { id: threadId }));
    if (!UUID_RE.test(threadId) || (messageId !== undefined && !UUID_RE.test(messageId))) throw missing();
    const where = { ...await this.scope(ctx), id: threadId };
    if (!await this.prisma.assistantThread.findUnique({ where, select: { id: true } })) throw missing();
    const turns = await this.prisma.$queryRaw<Turn[]>`
      WITH anchor AS (
        SELECT id, created_at FROM assistant_messages WHERE thread_id = ${threadId}::uuid
          ${messageId ? Prisma.sql`AND id = ${messageId}::uuid` : Prisma.empty}
          AND role IN ('user', 'assistant') ORDER BY created_at DESC, id DESC LIMIT 1
      )
      SELECT id AS "messageId", role, created_at AS date, left(content, 2000) AS content FROM (
        (SELECT id, role, created_at, content FROM assistant_messages
          WHERE thread_id = ${threadId}::uuid AND role IN ('user', 'assistant')
            AND (created_at, id) <= (SELECT created_at, id FROM anchor)
          ORDER BY created_at DESC, id DESC LIMIT ${messageId ? 4 : 7})
        UNION ALL
        (SELECT id, role, created_at, content FROM assistant_messages
          WHERE thread_id = ${threadId}::uuid AND role IN ('user', 'assistant')
            AND (created_at, id) > (SELECT created_at, id FROM anchor)
          ORDER BY created_at, id LIMIT 3)
      ) w ORDER BY created_at, id
    `;
    if (messageId && !turns.length) throw missing();
    const thread = await this.prisma.assistantThread.findUnique({
      where: { ...await this.scope(ctx), id: threadId, AND: turns.map(turn => ({ messages: { some: { id: turn.messageId } } })) },
      select: { title: true, archivedAt: true },
    });
    if (!thread) throw missing();
    return {
      threadId, title: thread.title?.slice(0, 300) ?? null, archived: !!thread.archivedAt,
      messages: turns.map(({ date, role, content, messageId }) => ({
        messageId, role, date: date.toISOString(), content: role === 'assistant' ? chatProse(content) : content,
      })),
    };
  }
}
