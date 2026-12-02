import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { CreateApiKeyResponse, CreateNoteResponse, NoteListResponse } from '@knowledge/contracts';
import request from 'supertest';
import { readPageText } from '../src/common/page-text.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * #1507 — phase 8.4's external-key door (docs/features/88 § MCP, § Auth): a
 * `kn_` key minted through `POST /v1/me/api-keys` with no workspace pin creates,
 * lists and reads the owner's own note over `POST /v1/mcp`, and another
 * person's key gets the same bare `Not Found` a missing note gets — never a
 * 403 that would confirm the id exists.
 *
 * What only this file can prove: the whole door is the shipped one — the
 * global `AuthGuard` resolving a real key row, `McpService` building a server
 * per request, `guard.notes` reading the person's own switch on execution, and
 * the raw JSON-RPC transport of `/v1/mcp`. The key matrix itself (read-only,
 * pinned, capture, MCP-only) is `mcp-http.spec.ts`'s and `notes-token-leak.spec.ts`'s;
 * here the key is the simplest shape a person actually mints.
 *
 * The create is a transcript create, which lands `ready` in the request — so no
 * worker module is loaded and no queue has to be drained. The note is unfiled
 * on purpose: a key with no pin is the shape that reaches the whole personal
 * archive, and the brief's external-key case names no workspace.
 *
 * Two per-run people (`@example.test`), their own switches, sessions and keys;
 * `afterAll` deletes every row and every note this file wrote.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `pnpm --filter @knowledge/api exec vitest run --config ./vitest.config.e2e.ts test/notes-mcp.e2e-spec.ts`
 */

/** What one JSON-RPC answer carries: the SDK's tool result, flattened for assertions. */
interface ToolAnswer {
  isError: boolean;
  /** Every text block, joined — a wrapped answer keeps its JSON inside one. */
  text: string;
}

describe('the external MCP key, end to end (e2e, #1507)', () => {
  const nonce = randomBytes(4).toString('hex');
  /** Two per-run addresses: two runs against one database must not share notes, keys or a switch. */
  const emailA = `notes-mcp-a-${nonce}@example.test`;
  const emailB = `notes-mcp-b-${nonce}@example.test`;
  let app: INestApplication;
  let prisma: PrismaService;
  let userIds: string[] = [];
  let sessionIds: string[] = [];
  let keyA: string;
  let keyB: string;
  const noteIds: string[] = [];
  let rpcId = 0;

  const http = () => request(app.getHttpServer());
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };

  /**
   * One JSON-RPC call over `POST /v1/mcp`, a bare POST with no initialize: the
   * route is stateless, so every request builds its own server and the curl
   * line the connection page hands out has to work. The `Accept` header is the
   * transport's own requirement, not this repo's.
   */
  async function rpc(key: string, method: string, params?: Record<string, unknown>): Promise<ToolAnswer> {
    const res = await http()
      .post('/v1/mcp')
      .set({
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      })
      .send({ jsonrpc: '2.0', id: (rpcId += 1), method, ...(params ? { params } : {}) })
      .expect(ok(200));
    const body = res.body as {
      result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    };
    if (!body.result) throw new Error(`no JSON-RPC result: ${JSON.stringify(res.body)}`);
    const text = (body.result.content ?? []).map((block) => block.text ?? '').join('\n');
    return { isError: body.result.isError === true, text };
  }

  /** A full-scope key through the session route a person uses — no workspace pin, no read-only. */
  async function mint(session: string, name: string): Promise<string> {
    const res = await http().post('/v1/me/api-keys').set({ Authorization: `Bearer ${session}` }).send({ name }).expect(ok(201));
    const minted = res.body as CreateApiKeyResponse;
    expect(minted.apiKey.startsWith('kn_')).toBe(true);
    expect(minted.key).toMatchObject({ name, scope: 'write', workspaceId: null });
    return minted.apiKey;
  }

  beforeAll(async () => {
    process.env.AUTH_MODE = 'api-key';
    process.env.NOTES_ENABLED = 'true';

    const [{ createE2eApp }, { PrismaService }, { SessionsService }, { NoteSettingsService }] = await Promise.all([
      import('./e2e-app.js'),
      import('../src/prisma/prisma.service.js'),
      import('../src/auth/sessions.service.js'),
      import('../src/notes/note-settings.service.js'),
    ]);
    app = await createE2eApp();
    prisma = app.get(PrismaService);

    const settings = app.get(NoteSettingsService);
    const sessions = app.get(SessionsService);
    for (const [email, displayName] of [
      [emailA, 'Notes MCP e2e A'],
      [emailB, 'Notes MCP e2e B'],
    ] as const) {
      const user = await prisma.user.create({ data: { email, displayName, isAdmin: false, emailVerifiedAt: new Date() } });
      userIds.push(user.id);
      // The person's switch defaults off; an absent row reads as off, so each run turns it on for its own people.
      await settings.setEnabled(user.id, true);
      const created = await sessions.create(user.id);
      sessionIds.push(created.session.id);
      const token = await mint(created.token, `mcp e2e ${displayName}`);
      if (email === emailA) keyA = token;
      else keyB = token;
    }
  }, 120_000);

  afterAll(async () => {
    if (app) {
      if (userIds.length > 0) {
        const rows = await prisma.note.findMany({ where: { ownerId: { in: userIds } }, select: { id: true } });
        const ids = [...new Set([...noteIds, ...rows.map((row) => row.id)])];
        await prisma.noteJob.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.noteReference.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.noteFinding.deleteMany({ where: { noteId: { in: ids } } });
        await prisma.note.deleteMany({ where: { ownerId: { in: userIds } } });
        await prisma.apiKey.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.noteSettings.deleteMany({ where: { userId: { in: userIds } } });
        if (sessionIds.length > 0) await prisma.session.deleteMany({ where: { id: { in: sessionIds } } });
        // The run's people are its own (per-run addresses), so they go too: no FK on a user column.
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      await app.close();
    }
  });

  it("creates and reads its owner's note over MCP with a key pinned to no workspace", async () => {
    const created = await rpc(keyA, 'tools/call', {
      name: 'knowledge_create_note',
      arguments: {
        title: `MCP walk ${nonce}`,
        language: 'ru',
        // A phone and an email, so the masking boundary is visible on the wire.
        transcript: [
          { i: 0, start: 0, end: 2, text: 'Позвони на +7 999 123-45-67 завтра' },
          { i: 1, start: 2, end: 4, text: 'и напиши anna@example.com сегодня.' },
        ],
      },
    });
    expect(created.isError).toBe(false);
    const note = (JSON.parse(created.text) as CreateNoteResponse).note;
    noteIds.push(note.noteId);
    // No workspace named and none pinned: the note is the person's own, unfiled.
    expect(note).toMatchObject({ title: `MCP walk ${nonce}`, status: 'ready', source: 'manual', workspaceId: null, projectId: null });
    expect(note.transcript!.map((segment) => segment.text)).toEqual([
      'Позвони на [PHONE_1] завтра',
      'и напиши [EMAIL_1] сегодня.',
    ]);

    const listed = await rpc(keyA, 'tools/call', { name: 'knowledge_list_notes', arguments: { limit: 5 } });
    expect(listed.isError).toBe(false);
    // The list's own text is wrapped as untrusted (a note line is what someone said); `readPageText`
    // is the reader that merges the facts line with that block, the way a client does.
    const list = readPageText(listed.text) as NoteListResponse;
    expect(list.notes.map((row) => row.noteId)).toContain(note.noteId);
    expect(list.notes.find((row) => row.noteId === note.noteId)).toMatchObject({ workspaceId: null, status: 'ready' });

    const read = await rpc(keyA, 'tools/call', { name: 'knowledge_get_note', arguments: { noteId: note.noteId } });
    expect(read.isError).toBe(false);
    expect(read.text).toContain(note.noteId);
    expect(read.text).toContain('Позвони на [PHONE_1] завтра');
    // The answer is a note: the transcript is what someone said, so the whole payload arrives inside
    // the `<note>` untrusted wrapper rather than as bare JSON.
    expect(read.text).toContain('<note');
  }, 30_000);

  it("gives another person's key the same bare Not Found a missing note gets", async () => {
    const id = noteIds[0];
    if (!id) throw new Error('the first case wrote no note to read');
    const refused = await rpc(keyB, 'tools/call', { name: 'knowledge_get_note', arguments: { noteId: id } });
    // A bare Nest `NotFoundException` reaches an MCP client as its message alone: never a statusCode,
    // never the note's title — confirming existence is the leak the 404 exists to prevent.
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe('Not Found');

    // The same key reading its own (empty) library is a real answer, so the refusal above is the
    // owner guard and not a broken key.
    const own = await rpc(keyB, 'tools/call', { name: 'knowledge_list_notes', arguments: { limit: 5 } });
    expect(own.isError).toBe(false);
    expect((readPageText(own.text) as NoteListResponse).notes).toEqual([]);

    // REST agrees with MCP: the same bare 404 body a random id gets, never a 403 that names the note.
    const stranger = await http().get(`/v1/notes/${id}`).set({ Authorization: `Bearer ${keyB}` }).expect(ok(404));
    const missing = await http()
      .get('/v1/notes/00000000-0000-4000-8000-000000000000')
      .set({ Authorization: `Bearer ${keyB}` })
      .expect(ok(404));
    // The request id, stamp and path are per-request; everything else must be byte-identical.
    const comparable = (payload: Record<string, unknown>) => {
      const { requestId: _requestId, timestamp: _timestamp, path: _path, ...rest } = payload;
      return rest;
    };
    expect(comparable(stranger.body as Record<string, unknown>)).toEqual(comparable(missing.body as Record<string, unknown>));
    expect(stranger.body.message).toBe('Not Found');
  }, 30_000);
});
