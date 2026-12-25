import { Injectable, NotFoundException } from '@nestjs/common';
import { UUID_RE, type AssistantSessionHit, type AssistantSessionPage, type AssistantSessionWindow } from '@knowledge/contracts';
import { Prisma } from '@prisma/client';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import { visibilitySql } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SessionVectors } from './session-vectors.js';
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
  minCosine?: number;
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
    private readonly vectors: SessionVectors,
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
    const candidates = term ? await this.vectors.nearest(ctx.workspaceId, scope.createdBy, term) : [];
    const similar = candidates.filter(hit => hit.score >= (q.minCosine ?? 0));
    // Literal matches always win. Within a five-point cosine band prefer the newer discussion.
    const literal = term ? Prisma.sql`strpos(lower(content), lower(${term})) > 0` : Prisma.sql`true`;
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
      WITH vectors AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(similar)}::jsonb) AS v(id uuid, score float8)
      ), hits AS (
        SELECT t.id AS "threadId", left(t.title, 300) AS title, t.archived_at IS NOT NULL AS archived,
          coalesce(m.priority, 21) AS priority,
          m.id AS "messageId", coalesce(m.created_at, t.updated_at) AS date,
          coalesce(m.excerpt, left(t.title, 300), '') AS excerpt
        FROM assistant_threads t
        LEFT JOIN LATERAL (
          SELECT a.id, created_at, substring(content FROM ${start} FOR 320) AS excerpt,
            CASE WHEN ${literal} THEN 21 ELSE floor(v.score * 20) END AS priority
          FROM assistant_messages a LEFT JOIN vectors v ON v.id = a.id
          WHERE thread_id = t.id AND role IN ('user', 'assistant')
            AND (${literal} OR v.score IS NOT NULL)
            ${q.from ? Prisma.sql`AND created_at >= ${q.from}` : Prisma.empty}
            ${q.to ? Prisma.sql`AND created_at < ${q.to}` : Prisma.empty}
            ${q.agentKey ? Prisma.sql`AND role = 'assistant' AND context_usage->>'agentKey' = ${q.agentKey}` : Prisma.empty}
          ORDER BY priority DESC, created_at DESC, a.id DESC LIMIT 1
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
      SELECT "threadId", title, archived, "messageId", date, excerpt FROM hits
      ${q.cursor ? Prisma.sql`WHERE (priority, date, "threadId") < (SELECT priority, date, "threadId" FROM hits WHERE "threadId" = ${q.cursor}::uuid)` : Prisma.empty}
      ORDER BY priority DESC, date DESC, "threadId" DESC LIMIT ${limit + 1}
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

  async preference(userId: string, workspaceId: string) {
    const row = await this.prisma.assistantRecallPreference.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    });
    return { enabled: !!row };
  }

  async setPreference(userId: string, workspaceId: string, enabled: boolean) {
    const key = { userId, workspaceId };
    if (enabled) {
      await this.prisma.assistantRecallPreference.createMany({ data: [key], skipDuplicates: true });
    } else {
      await this.prisma.assistantRecallPreference.deleteMany({ where: key });
    }
    return { enabled };
  }

  /** One high-confidence message. Never seal a destination from a late result. */
  async recall(ctx: HistoryContext, prompt: string) {
    const text = prompt.trim();
    if (text.length > 200) return;
    const identifiers = /\b[A-Z][A-Z0-9]{1,15}-\d+\b/gi;
    const ticket = text.match(identifiers)?.[0];
    if (!ticket && new Set(text.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu)).size < 2) return;
    const query = ticket ?? text.replace(/[?!.]+$/, '');
    const timeout = AbortSignal.timeout(1000);
    const expired = new Promise<undefined>(resolve => timeout.addEventListener('abort', () => resolve(undefined), { once: true }));
    // The composer may be stale after another device switched off. Check before any search.
    const lookup = this.preference(ctx.principal.userId, ctx.workspaceId).then(({ enabled }) =>
      enabled && !timeout.aborted ? this.sessions(ctx, { query, limit: 1, minCosine: 0.85 }) : undefined);
    const page = await Promise.race([lookup, expired]).catch(() => undefined);
    const hit = page?.sessions[0];
    if (!hit?.messageId || !hit.excerpt.trim()) return;
    // Require the full identifier so INC-710 cannot qualify for INC-71.
    if (ticket && !hit.excerpt.toLowerCase().match(identifiers)?.includes(ticket.toLowerCase())) return;
    const { threadId, messageId, date, excerpt } = hit;
    return { source: { threadId, messageId, date }, excerpt };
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
