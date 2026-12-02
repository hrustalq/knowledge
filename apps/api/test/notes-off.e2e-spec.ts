import type { INestApplication } from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { CreateApiKeyResponse, CreateMemoResponse, NoteIngestKeyMintResponse } from '@knowledge/contracts';
import request from 'supertest';
import type { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * #1507 — phase 8.4's off switch (docs/features/88 § Auth): with the server
 * ceiling off, every `/v1/notes*` route is a bare 404 for a signed-in person
 * whose own switch is ON — the env wins, and the answer is "this route does not
 * exist", never a 403 that would confirm the feature — the MCP tool list carries
 * no notes tool, and memos, which have their own section and no notes ceiling,
 * keep working for the same session. The admin read (#1517) answers the same
 * bare 404: it reads the ceiling only, so a platform admin whose own switch is
 * on still meets a route that does not exist.
 *
 * Its own file because `NOTES_ENABLED` is read once, when `env.ts` validates at
 * import: one process cannot be on and off. It is set in `beforeAll` before the
 * dynamic import and restored in `afterAll`, so a reused vitest worker cannot
 * poison a later spec.
 *
 * The signed delivery is the sharp one: the route's handler is the door (it is
 * `@Public` and verifies an HMAC), so the 404 can only be the owner's switch —
 * the signature verifies first, the delivery counts a rate hit, and the answer
 * is still the bare 404. The key is minted through the session route a person
 * uses, because `/v1/me/notes/ingest-keys` is not behind the ceiling.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `pnpm --filter @knowledge/api exec vitest run --config ./vitest.config.e2e.ts test/notes-off.e2e-spec.ts`
 */

/** The five notes tools the toolset carries; `knowledge_capture_note` is a different toolset and stays. */
const NOTES_TOOLS = [
  'knowledge_create_note',
  'knowledge_list_notes',
  'knowledge_get_note',
  'knowledge_search_notes',
  'knowledge_reaudit_note',
] as const;

describe('notes switched off at the ceiling (e2e, #1507)', () => {
  const nonce = randomBytes(4).toString('hex');
  const email = `notes-off-e2e-${nonce}@example.test`;
  let app: INestApplication;
  let prisma: PrismaService;
  let session: string;
  let sessionId: string;
  let userId: string;
  let adminUserId: string;
  let adminSession: string;
  let adminSessionId: string;
  let apiKey: string;
  let workspaceId: string;
  let projectId: string;
  let ingestKey: { keyId: string; secret: string };

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${session}` });
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };
  /** The platform admin's own session: the admin read is gated by the ceiling, not by this person. */
  const adminAuth = () => ({ Authorization: `Bearer ${adminSession}` });

  /** One JSON-RPC call over `POST /v1/mcp` with a real key: the stateless door has to answer a bare POST. */
  async function rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await http()
      .post('/v1/mcp')
      .set({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' })
      .send({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
      .expect(ok(200));
    return res.body as Record<string, unknown>;
  }

  /** One signed delivery, byte for byte — the body signed is the body sent. */
  function deliver(body: unknown): request.Test {
    const text = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `sha256=${createHmac('sha256', ingestKey.secret).update(`${timestamp}.${text}`).digest('hex')}`;
    return http()
      .post('/v1/notes/ingest')
      .set('Content-Type', 'application/json')
      .set('X-Knowledge-Key-Id', ingestKey.keyId)
      .set('X-Knowledge-Timestamp', String(timestamp))
      .set('X-Knowledge-Signature', signature)
      .send(text);
  }

  beforeAll(async () => {
    // The ceiling, before the app module is imported: `env.ts` validates once, and dotenv never
    // overrides an existing `process.env`.
    process.env.AUTH_MODE = 'api-key';
    process.env.NOTES_ENABLED = 'false';
    process.env.AUTH_SIGNUP_ENABLED = 'true';
    // Memos are their own section and their own switch: a provider is configured (a URL is enough — the
    // create only reserves the upload) so a memo create is a real 201, not the "memos are off on this
    // server" 503 the deployment's `TRANSCRIPTION_PROVIDER=none` answers.
    process.env.TRANSCRIPTION_PROVIDER = 'openai-compatible';
    process.env.TRANSCRIPTION_BASE_URL = 'http://127.0.0.1:1/v1';
    process.env.TRANSCRIPTION_MODEL = 'whisper-1';
    // A mint/verify path needs a sealing key; the dev `.env` leaves it empty, so the run hands the app
    // its own fixed 32 bytes — no real secret involved.
    process.env.SETTINGS_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');

    const [{ createE2eApp }, { PrismaService }, { SessionsService }, { NoteSettingsService }] = await Promise.all([
      import('./e2e-app.js'),
      import('../src/prisma/prisma.service.js'),
      import('../src/auth/sessions.service.js'),
      import('../src/notes/note-settings.service.js'),
    ]);
    app = await createE2eApp();
    prisma = app.get(PrismaService);

    const user = await prisma.user.create({ data: { email, displayName: 'Notes off e2e', isAdmin: false, emailVerifiedAt: new Date() } });
    userId = user.id;
    // The person's own switch ON: the ceiling alone is what turns every route off.
    await app.get(NoteSettingsService).setEnabled(userId, true);
    const created = await app.get(SessionsService).create(userId);
    session = created.token;
    sessionId = created.session.id;

    // A platform admin of the run's own, with their own switch ON: the ceiling alone is what
    // turns the admin read off, so a 404 cannot be this person's settings answering (#1517).
    const admin = await prisma.user.create({
      data: { email: `notes-off-admin-${nonce}@example.test`, displayName: 'Notes off admin', isAdmin: true, emailVerifiedAt: new Date() },
    });
    adminUserId = admin.id;
    await app.get(NoteSettingsService).setEnabled(adminUserId, true);
    const adminCreated = await app.get(SessionsService).create(adminUserId);
    adminSession = adminCreated.token;
    adminSessionId = adminCreated.session.id;

    const minted = (await http().post('/v1/me/api-keys').set(auth()).send({ name: `notes off e2e ${nonce}` }).expect(ok(201))).body as CreateApiKeyResponse;
    apiKey = minted.apiKey;

    const key = (await http().post('/v1/me/notes/ingest-keys').set(auth()).send({ source: 'zoom', label: 'off e2e' }).expect(ok(201))).body as NoteIngestKeyMintResponse;
    ingestKey = { keyId: key.keyId, secret: key.secret };

    // A workspace and a project of the run's own, through the routes a person uses: memos need both.
    workspaceId = (
      (await http().post('/v1/workspaces').set(auth()).send({ name: `Notes off ${nonce}` }).expect(ok(201))).body as { workspaceId: string }
    ).workspaceId;
    projectId = (
      (await http().post('/v1/projects').set(auth()).send({ workspaceId, name: `Notes off project ${nonce}` }).expect(ok(201))).body as {
        project: { projectId: string };
      }
    ).project.projectId;
  }, 120_000);

  afterAll(async () => {
    // Restore the ceiling so a reused worker cannot carry it into another file.
    process.env.NOTES_ENABLED = 'true';
    if (app) {
      if (userId) {
        await prisma.memo.deleteMany({ where: { createdBy: userId } });
        await prisma.noteIngestKey.deleteMany({ where: { ownerId: userId } });
        await prisma.apiKey.deleteMany({ where: { userId } });
        await prisma.noteSettings.deleteMany({ where: { userId } });
        if (sessionId) await prisma.session.deleteMany({ where: { id: sessionId } });
        await prisma.project.deleteMany({ where: { workspaceId } });
        await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
        await prisma.workspaceSettings.deleteMany({ where: { workspaceId } });
        await prisma.workspace.deleteMany({ where: { id: workspaceId } });
        await prisma.user.deleteMany({ where: { id: userId } });
        if (adminUserId) {
          await prisma.noteSettings.deleteMany({ where: { userId: adminUserId } });
          if (adminSessionId) await prisma.session.deleteMany({ where: { id: adminSessionId } });
          await prisma.user.deleteMany({ where: { id: adminUserId } });
        }
      }
      await app.close();
    }
  });

  it('answers every notes route with a bare 404 for a person whose own switch is on', async () => {
    const id = randomUUID();
    // The person's switch is on and the session is real, so a 403 would mean "not allowed"; the route
    // must not exist for them, and the body is the bare `Not Found` nothing names.
    for (const [name, call] of [
      ['list', http().get('/v1/notes').set(auth())],
      ['get', http().get(`/v1/notes/${id}`).set(auth())],
      ['create', http().post('/v1/notes').set(auth()).send({ title: 'Off', transcript: [{ i: 0, start: 0, end: 1, text: 'x' }] })],
      ['retry', http().post(`/v1/notes/${id}/retry`).set(auth())],
      ['re-audit', http().post(`/v1/notes/${id}/re-audit`).set(auth())],
    ] as const) {
      const res = await (call as request.Test).expect(ok(404));
      expect((res.body as { message: string }).message, name).toBe('Not Found');
      expect(res.body, name).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    }

    // The signed door too: the HMAC verifies, the delivery counts a rate hit, and the owner's switched-off
    // ceiling is still the bare 404 — for that owner the route does not exist.
    const delivery = await deliver({
      title: `Off ${nonce}`,
      source: 'zoom',
      externalId: `off-${nonce}`,
      transcript: [{ i: 0, start: 0, end: 1, text: 'x' }],
    }).expect(ok(404));
    expect((delivery.body as { message: string }).message).toBe('Not Found');
  }, 30_000);

  it('answers the admin read with a bare 404 for a platform admin whose own switch is on', async () => {
    // A platform admin whose own switch is on: a 403 would mean "not allowed" and a 200 would
    // confirm the feature, so the only honest answer is the route not existing (#1517).
    const res = await http().get('/v1/admin/notes').set(adminAuth()).expect(ok(404));
    expect((res.body as { message: string }).message).toBe('Not Found');
    expect(res.body).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
  }, 30_000);

  it('offers no notes tool over MCP, while the core tool the key still has is offered', async () => {
    const listed = (await rpc('tools/list')).result as { tools: Array<{ name: string }> };
    const names = listed.tools.map((tool) => tool.name);
    for (const tool of NOTES_TOOLS) expect(names, tool).not.toContain(tool);
    // The list is a real list, not an empty answer: the core toolset is always offered.
    expect(names).toContain('knowledge_whoami');
  }, 30_000);

  it('keeps memos working for the same session: list and create answer unchanged', async () => {
    const list = await http().get('/v1/memos').query({ workspaceId }).set(auth()).expect(ok(200));
    expect(list.body).toMatchObject({ memos: [] });

    const created = await http()
      .post('/v1/memos')
      .set(auth())
      .send({
        workspaceId,
        projectId,
        filename: 'walk.mp3',
        contentType: 'audio/mpeg',
        sizeBytes: 4096,
        title: `Memo ${nonce}`,
      })
      .expect(ok(201));
    const { memo } = created.body as CreateMemoResponse;
    expect(memo).toMatchObject({ title: `Memo ${nonce}`, status: 'pending' });

    // Listed back for the same session: the section has no ceiling, so nothing above touched it.
    const after = (await http().get('/v1/memos').query({ workspaceId }).set(auth()).expect(ok(200))).body as { memos: Array<{ memoId: string }> };
    expect(after.memos.map((row) => row.memoId)).toContain(memo.memoId);
  }, 30_000);
});
