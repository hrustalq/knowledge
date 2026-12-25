import { envSchema } from '../src/config/env.js';
import { randomUUID } from 'node:crypto';
import { SessionIndexSweeper } from '../src/assistant/session-index.sweeper.js';
import { SessionVectors } from '../src/assistant/session-vectors.js';
import { AssistantHistoryService } from '../src/assistant/assistant-history.service.js';
import { AccessService } from '../src/auth/access.service.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { ArcadeClient } from '../src/graph/arcade.client.js';
import { GraphService, scopeOperatorQuery } from '../src/graph/graph.service.js';
import { createPrismaService } from '../src/prisma/prisma.service.js';
import { noAccessCache } from './access-cache-fakes.js';

it('ranks paraphrases below exact IDs, rechecks stale hits and reaps obsolete vectors', async () => {
  const workspaceId = randomUUID();
  const ownerId = DEV_PRINCIPAL.userId;
  const ctx = { workspaceId, principal: DEV_PRINCIPAL };
  const prisma = createPrismaService();
  const dimension = Number(process.env.EMBEDDINGS_DIM ?? 1024);
  const env = {
    ARCADE_URL: 'http://localhost:2480', ARCADE_DB: 'knowledge', ARCADE_USER: 'root', ARCADE_PASSWORD: 'playwithdata',
    ...process.env, EMBEDDINGS_DIM: dimension, AUTH_MODE: 'none', EMBEDDINGS_PROVIDER: 'openai-compatible',
    ASSISTANT_HISTORY_EMBEDDINGS_ENABLED: envSchema.shape.ASSISTANT_HISTORY_EMBEDDINGS_ENABLED.parse(undefined), SEARCH_MIN_COSINE: 0.4,
  };
  const config = { get: (k: keyof typeof env) => env[k] } as never;
  const graph = new GraphService(new ArcadeClient(config), {} as never);
  // Fixed vectors isolate ranking from changes to a hosted model.
  const vector = (text: string) => Array.from({ length: dimension }, (_, i) => Number(i === (text.includes('INC-71') ? 1 : 0)));
  const provider = { dimension, embed: vi.fn(async (text: string) => vector(text)), embedBatch: vi.fn(async (texts: string[]) => texts.map(vector)) };
  const disabled = vi.fn(async (): Promise<string[]> => []);
  const resolveFor = vi.fn(async () => ({ enabled: true }));
  const vectors = new SessionVectors(config, { disabled } as never, { resolveFor } as never, graph, provider);
  const index = new SessionIndexSweeper(prisma, graph, vectors, provider, config);
  const access = new AccessService(prisma, {} as never, noAccessCache());
  const history = new AssistantHistoryService(prisma, access, {} as never, vectors);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const [old, recent, exact] = ids;
  const query = 'why reject retries';
  const from = new Date('2026-10-01');
  const search = async (opts = {}) => (await history.sessions(ctx, { query, ...opts })).sessions.map(s => s.messageId);
  try {
    env.EMBEDDINGS_PROVIDER = 'stub';
    expect(await vectors.enabled(workspaceId)).toBe(false);
    env.EMBEDDINGS_PROVIDER = 'openai-compatible';
    disabled.mockResolvedValueOnce(['assistant']);
    expect(await vectors.enabled(workspaceId)).toBe(false);
    resolveFor.mockResolvedValueOnce({ enabled: false });
    expect(await vectors.enabled(workspaceId)).toBe(false);
    expect(await vectors.enabled(workspaceId)).toBe(true);
    expect(() => scopeOperatorQuery('SELECT FROM SessionMessage')).toThrow();
    await graph.ensureSchema(dimension);
    for (const id of ids) {
      await prisma.assistantThread.create({ data: { id, workspaceId, createdBy: ownerId, archivedAt: id === old ? from : null } });
      await prisma.assistantMessage.create({ data: {
        id, threadId: id, role: 'user', createdAt: id === old ? new Date('2026-09-01') : from,
        content: id === exact ? 'INC-71' : 'Avoid duplicate deliveries',
      } });
    }
    expect(await search()).toEqual([]);
    await index.reconcile(workspaceId);
    await index.reconcile(workspaceId);
    expect(provider.embedBatch).toHaveBeenCalledTimes(1);
    expect(await search()).toEqual([recent, old]);
    provider.embed.mockResolvedValueOnce(vector(query));
    expect(await search({ query: 'INC-71' })).toEqual([exact, recent, old]);
    expect(await search({ from })).toEqual([recent]);
    expect(await search({ status: 'archived' })).toEqual([old]);
    expect(await search({ cursor: recent })).toEqual([old]);
    const elsewhere = { ...ctx, currentThreadId: recent };
    expect(await history.preference(ownerId, workspaceId)).toEqual({ enabled: false });
    expect(await history.recall(elsewhere, query)).toBeUndefined();
    await history.setPreference(ownerId, workspaceId, true);
    await history.setPreference(ownerId, workspaceId, true);
    expect(await history.preference(randomUUID(), workspaceId)).toEqual({ enabled: false });
    expect(await history.preference(ownerId, randomUUID())).toEqual({ enabled: false });
    expect(await history.recall(elsewhere, query)).toMatchObject({ source: { threadId: old, messageId: old } });
    await history.setPreference(ownerId, workspaceId, false);
    expect(await history.recall(elsewhere, query)).toBeUndefined();
    await history.setPreference(ownerId, workspaceId, true);
    const nearest = vi.spyOn(vectors, 'nearest').mockResolvedValueOnce([{ id: old, score: 0.72 }]);
    expect(await history.recall(ctx, 'Where are the payroll reports?')).toBeUndefined();
    nearest.mockRestore();
    expect(await graph.nearestSessionMessages(workspaceId, randomUUID(), vectors.signature, vector(query))).toEqual([]);
    expect(await graph.nearestSessionMessages(randomUUID(), ownerId, vectors.signature, vector(query))).toEqual([]);
    await prisma.assistantThread.update({ where: { id: old }, data: { excludedFromAgentSearch: true } });
    expect(await history.recall(elsewhere, query)).toBeUndefined();
    await prisma.assistantMessage.delete({ where: { id: recent } });
    expect(await search()).toEqual([]);
    await index.reconcile(workspaceId);
    expect((await graph.sessionVectorPage(workspaceId, '', 32)).map(v => v.messageId)).toEqual([exact]);
    provider.embed.mockRejectedValueOnce(new Error('offline'));
    expect(await search({ query: 'INC-71' })).toEqual([exact]);
    provider.embed.mockImplementationOnce(() => new Promise(() => {}));
    expect(await search({ query: 'INC-71' })).toEqual([exact]);
    env.ASSISTANT_HISTORY_EMBEDDINGS_ENABLED = false;
    expect(await vectors.enabled(workspaceId)).toBe(false);
    await index.reconcile(workspaceId);
    expect(await graph.sessionVectorPage(workspaceId, '', 32)).toEqual([]);
  } finally {
    await history.setPreference(ownerId, workspaceId, false);
    await prisma.assistantMessage.deleteMany({ where: { threadId: { in: ids } } });
    await prisma.assistantThread.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
    await graph.deleteSessionVectors(workspaceId, ids);
  }
}, 30_000);
