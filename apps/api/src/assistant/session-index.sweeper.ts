import { Inject, Injectable, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AUTHOR_ID_STUB } from '../activity/actor.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { Ticker } from '../common/ticker.js';
import type { Env } from '../config/env.js';
import { EmbeddingModule } from '../embedding/embedding.module.js';
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from '../embedding/embedding.provider.js';
import { GraphModule } from '../graph/graph.module.js';
import { GraphService } from '../graph/graph.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SessionVectors } from './session-vectors.js';
import { chatProse } from './chat-prose.js';

const PAGE = 32;
type Row = { messageId: string; ownerId: string; role: string; content: string };

@Injectable()
export class SessionIndexSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly ticker = new Ticker(new Logger(SessionIndexSweeper.name));
  private workspace = '';
  private readonly cursors = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly vectors: SessionVectors,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit() {
    this.ticker.every(10_000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  async sweep() {
    return this.ticker.exclusive(async () => {
      const next = await this.prisma.workspace.findFirst({
        where: { deletedAt: null, id: { gt: this.workspace || undefined } }, orderBy: { id: 'asc' }, select: { id: true },
      });
      this.workspace = next?.id ?? '';
      if (next) await this.reconcile(next.id);
    });
  }

  // Merge two sorted pages. Only the first PAGE distinct IDs are known on both
  // sides. A restart repeats comparisons, never a paid call for a matching ID.
  async reconcile(workspaceId: string) {
    const after = this.cursors.get(workspaceId) ?? '';
    const saved = await this.graph.sessionVectorPage(workspaceId, after, PAGE);
    const enabled = await this.vectors.enabled(workspaceId);
    const dev = this.config.get('AUTH_MODE', { infer: true }) === 'none';
    const rows = enabled ? await this.prisma.$queryRaw<Row[]>`
      SELECT m.id AS "messageId", t.created_by AS "ownerId", m.role, left(m.content, 2000) AS content
      FROM assistant_messages m JOIN assistant_threads t ON t.id = m.thread_id
      LEFT JOIN users u ON u.id = t.created_by
      LEFT JOIN workspace_members w ON w.workspace_id = t.workspace_id AND w.user_id = t.created_by
      WHERE t.workspace_id = ${workspaceId}::uuid AND NOT t.excluded_from_agent_search
        AND m.id > ${after || AUTHOR_ID_STUB}::uuid AND m.role IN ('user', 'assistant') AND m.content <> ''
        AND ((${dev} AND t.created_by = ${AUTHOR_ID_STUB}::uuid)
          OR (u.disabled_at IS NULL AND (u.is_admin OR w.role IN ('viewer', 'editor', 'admin'))))
      ORDER BY m.id LIMIT ${PAGE}
    ` : [];
    const known = new Map(saved.map(v => [v.messageId, v.signature]));
    const live = new Map(rows.map(row => [row.messageId, row]));
    const page = [...new Set([...known.keys(), ...live.keys()])].sort().slice(0, PAGE);
    await this.graph.deleteSessionVectors(workspaceId, page.filter(id => !live.has(id)));
    const signature = this.vectors.signature;
    const missing = page.flatMap(id => {
      const row = live.get(id);
      return row && known.get(id) !== signature ? [row] : [];
    });
    if (page.length === PAGE) this.cursors.set(workspaceId, page[PAGE - 1]);
    else this.cursors.delete(workspaceId);
    if (!missing.length) return;
    // Upstream error bodies can contain private input. Never pass them to the ticker log.
    const inputs = missing.map(m => m.role === 'assistant' ? chatProse(m.content) : m.content);
    const embeddings = await this.embeddings.embedBatch(inputs).catch(() => []);
    if (embeddings.length !== missing.length) return;
    for (const [i, { messageId, ownerId }] of missing.entries()) {
      await this.graph.saveSessionVector({ workspaceId, ownerId, signature, messageId, embedding: embeddings[i] });
    }
  }
}

@Module({
  imports: [PrismaModule, GraphModule, EmbeddingModule, AiCoreModule, AuthCoreModule],
  providers: [SessionVectors, SessionIndexSweeper],
})
export class SessionIndexWorkerModule {}
