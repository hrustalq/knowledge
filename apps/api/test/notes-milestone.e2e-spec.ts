import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  CreateNoteResponse,
  CreateWorkspaceResponse,
  NoteDetail,
  NoteDetailResponse,
  NoteFindingView,
} from '@knowledge/contracts';
import request from 'supertest';
import { AUDIT_SETTLE_GRACE_MS, NOTE_AUDIT_JOB, NOTE_RUN_PREFIX } from '../src/notes/notes.constants.js';
import type { GraphService } from '../src/graph/graph.service.js';
import type { NoteAuditSweeper } from '../src/notes/note-audit.sweeper.js';
import type { AclEventsService } from '../src/permissions/acl-events.service.js';
import type { PermissionService } from '../src/permissions/permission.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * #1507 — phase 8.4's cross-workspace audit and owner isolation
 * (docs/features/88 § Cross-workspace audit, § Auth): a filed note audited
 * against two workspaces finds a real contradiction in the second, quotes it
 * verbatim and writes nothing; a project the owner loses drops out of the plan
 * (the workspace is skipped and reported, never quoted); and a stranger's id is
 * the same bare 404 a missing note gets, on every REST read and on the re-audit.
 *
 * The AUDIT IS STARTED THE WAY A PERSON STARTS IT: the transcript create, then
 * `POST /v1/notes/:id/re-audit`. Nothing is inserted behind a route — the pages
 * are seeded through `POST /v1/workspaces`, `POST /v1/projects` and
 * `POST /v1/documents`, published, and awaited on `indexed`; the one exception
 * is the membership row (no route makes a plain editor, and the workspace
 * creator is an admin by construction) and the project's `restricted` flag,
 * which is the lever under test.
 *
 * The audit's model is the fake OpenAI-compatible server `agent-memory-runtime.e2e-spec.ts`
 * established: `ASSISTANT_*` are set before the dynamic import (dotenv never
 * overrides an existing `process.env`), `stub-model` is tool-capable by the
 * unknown-model fallback, and the stub answers a `read_document` call with the
 * seeded page id and then the JSON contract with that page's sentence copied
 * character for character — a paraphrased quote is dropped by
 * `note-audit.read.ts`, so the fixture, never the assertion, normalises it.
 *
 * The settle is `NoteAuditSweeper`'s: once the audit job and its agent runs
 * have finished, `sweep()` receives a clock just beyond the lease's 60 s grace.
 * The real route/worker/persistence path still runs; only the production wait
 * is skipped. Each `it` owns a note, so a slow settle never fails two cases at once.
 *
 * Per-run people (`@example.test`) and per-run workspaces; `afterAll` deletes
 * every row and both graph stores' objects this file wrote.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `bunx --no-install --cwd apps/api vitest run --config ./vitest.config.e2e.ts test/notes-milestone.e2e-spec.ts`
 */

type ChatRequest = {
  messages: Array<{ role: string; content: unknown }>;
  response_format?: { type: string };
};

const INDEX_TIMEOUT_MS = 120_000;
/** The real fan-out and model work keep their budget; the settle grace itself uses an injected clock. */
const AUDIT_TIMEOUT_MS = 240_000;

/** Polls `read` until it answers, the analytics spec's helper. */
async function until<T>(read: () => Promise<T | null | undefined>, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe('the two-workspace notes audit, end to end (e2e, #1507)', () => {
  const nonce = randomBytes(4).toString('hex');
  /** The one token the note line and the page share: with stub embeddings a shared word is what makes them neighbours. */
  const token = `paymentsacme${nonce}`;
  /** The page's sentence, copied character for character by the fake model — the only quote `readNoteFindings` keeps. */
  const QUOTE = `the ${token} call is never retried`;
  const emailA = `notes-milestone-a-${nonce}@example.test`;
  const emailC = `notes-milestone-c-${nonce}@example.test`;

  let app: INestApplication;
  let prisma: PrismaService;
  let graph: GraphService;
  let permissions: PermissionService;
  let aclEvents: AclEventsService;
  let auditSweeper: NoteAuditSweeper;
  let model: Server;
  let sessionA: string;
  let sessionC: string;
  let userA: string;
  let userC: string;
  let sessionIds: string[] = [];
  let wsA: string;
  let wsB: string;
  let projectB: string;
  let pageB: string;
  let revisionB: string;
  const noteIds: string[] = [];
  const seen: ChatRequest[] = [];

  const http = () => request(app.getHttpServer());
  const as = (session: string) => ({ Authorization: `Bearer ${session}` });
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };

  /** The fake model's contract answer, whichever round is asked: the page sentence is the verbatim quote. */
  function answer(): string {
    return JSON.stringify({
      summary: `The workspace contradicts the note on the ${token} retry.`,
      findings: [{ kind: 'contradiction', segmentIndex: 0, documentId: pageB, quote: QUOTE }],
    });
  }

  /**
   * The stub model: a tool call for the seeded page on the first round, then the
   * JSON contract. `response_format` is the final round (the harness forces it
   * once tools are gone); a `tool` role in the transcript is the round after a
   * read. Both answer the JSON, so a client that reorders the two still finishes.
   */
  async function stub(req: ChatRequest): Promise<unknown> {
    seen.push(req);
    const json = req.response_format?.type === 'json_object' || req.messages.some((message) => message.role === 'tool');
    if (json) {
      return {
        id: 'c',
        object: 'chat.completion',
        created: 0,
        model: 'stub',
        choices: [{ index: 0, message: { role: 'assistant', content: answer() }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
    }
    return {
      id: 'c',
      object: 'chat.completion',
      created: 0,
      model: 'stub',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'read_document', arguments: JSON.stringify({ documentId: pageB }) } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  }

  /** Create a transcript note filed where the body names it; the audit itself is started by the caller. */
  async function createNote(body: Record<string, unknown>): Promise<string> {
    const res = await http().post('/v1/notes').set(as(sessionA)).send(body).expect(ok(201));
    const { note } = res.body as CreateNoteResponse;
    noteIds.push(note.noteId);
    expect(note.status).toBe('ready');
    return note.noteId;
  }

  /** `GET /v1/notes/:id` as its owner: the only read that carries the findings and the audit block. */
  async function detail(id: string): Promise<NoteDetail> {
    return ((await http().get(`/v1/notes/${id}`).set(as(sessionA)).expect(ok(200))).body as NoteDetailResponse).note;
  }

  /**
   * The audit to its settled state. Only a finished audit job with no live job
   * or agent run may use a clock beyond the grace: advancing it while fan-out
   * is still possible would clear a live lease instead of testing the settle.
   */
  async function waitAudit(id: string): Promise<NoteDetail> {
    return until(
      async () => {
        const note = await detail(id);
        if (note.audit?.status === 'failed') throw new Error(`the audit of ${id} failed`);
        if (note.audit?.status === 'ready') return note;
        const [{ auditClaimedAt }, job, runs, jobs] = await Promise.all([
          prisma.note.findUniqueOrThrow({ where: { id }, select: { auditClaimedAt: true } }),
          prisma.noteJob.findFirst({
            where: { noteId: id, type: NOTE_AUDIT_JOB },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          }),
          prisma.agentRun.count({
            where: { subjectKey: `${NOTE_RUN_PREFIX}${id}`, status: { in: ['pending', 'running'] } },
          }),
          prisma.noteJob.count({
            where: { noteId: id, type: NOTE_AUDIT_JOB, status: { in: ['queued', 'running'] } },
          }),
        ]);
        if (!auditClaimedAt || !job || runs > 0 || jobs > 0) {
          return undefined;
        }
        await auditSweeper.sweep(new Date(auditClaimedAt.getTime() + AUDIT_SETTLE_GRACE_MS + 1));
        return undefined;
      },
      `note ${id}'s audit to settle`,
      AUDIT_TIMEOUT_MS,
    );
  }

  /** Every finding in the note's detail, whichever workspace it is grouped under. */
  const findingsOf = (note: NoteDetail): NoteFindingView[] => (note.findings ?? []).flatMap((group) => group.findings);

  beforeAll(async () => {
    model = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(await stub(JSON.parse(body) as ChatRequest)));
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const modelPort = (model.address() as AddressInfo).port;

    process.env.AUTH_MODE = 'api-key';
    process.env.NOTES_ENABLED = 'true';
    process.env.AUTH_SIGNUP_ENABLED = 'true';
    process.env.EMBEDDINGS_PROVIDER = 'stub';
    process.env.FULLTEXT_PROVIDER = 'none';
    process.env.EXTRACTOR_PROVIDER = 'none';
    process.env.ASSISTANT_PROVIDER = 'openai-compatible';
    process.env.ASSISTANT_BASE_URL = `http://127.0.0.1:${modelPort}/v1`;
    process.env.ASSISTANT_MODEL = 'stub-model';
    process.env.ASSISTANT_API_KEY = 'stub';

    // Loaded one at a time, never in one `Promise.all` (#1516): `NotesWorkerModule` pulls
    // `@nestjs/bullmq` → `@nestjs/bull-shared`, whose CJS `require('@nestjs/core')` ran while
    // `./e2e-app.js` was still loading `@nestjs/core` as ESM — on the CI runner that answers
    // "Cannot require() ES Module … because it is not yet fully loaded". Sequential awaits are
    // that error's own remedy.
    const { createE2eApp } = await import('./e2e-app.js');
    const { PrismaService } = await import('../src/prisma/prisma.service.js');
    const { GraphService } = await import('../src/graph/graph.service.js');
    const { IngestionWorkerModule } = await import('../src/ingestion/ingestion-worker.module.js');
    const { AgentWorkerModule } = await import('../src/agents/agent-worker.module.js');
    const { NotesWorkerModule } = await import('../src/notes/notes-worker.module.js');
    const { SessionsService } = await import('../src/auth/sessions.service.js');
    const { NoteSettingsService } = await import('../src/notes/note-settings.service.js');
    const { PermissionService } = await import('../src/permissions/permission.service.js');
    const { AclEventsService } = await import('../src/permissions/acl-events.service.js');
    const { NoteAuditSweeper } = await import('../src/notes/note-audit.sweeper.js');
    const { EMBEDDING_PROVIDER } = await import('../src/embedding/embedding.provider.js');
    app = await createE2eApp([IngestionWorkerModule, AgentWorkerModule, NotesWorkerModule]);
    prisma = app.get(PrismaService);
    graph = app.get(GraphService);
    permissions = app.get(PermissionService);
    aclEvents = app.get(AclEventsService);
    auditSweeper = app.get(NoteAuditSweeper);
    // The worker builds the graph schema on its first ingestion job; doing it here keeps the first
    // create's index from racing that DDL.
    await graph.ensureSchema(app.get<{ dimension: number }>(EMBEDDING_PROVIDER).dimension);

    const settings = app.get(NoteSettingsService);
    const sessions = app.get(SessionsService);
    for (const [email, displayName, owner] of [
      [emailA, 'Notes milestone e2e A', true],
      [emailC, 'Notes milestone e2e C', false],
    ] as const) {
      const user = await prisma.user.create({ data: { email, displayName, isAdmin: false, emailVerifiedAt: new Date() } });
      if (owner) userA = user.id;
      else userC = user.id;
      // The person's switch defaults off; an absent row reads as off.
      await settings.setEnabled(user.id, true);
      const created = await sessions.create(user.id);
      sessionIds.push(created.session.id);
      if (owner) sessionA = created.token;
      else sessionC = created.token;
    }

    // Two workspaces through the route a person uses: the creator is their admin.
    wsA = ((await http().post('/v1/workspaces').set(as(sessionA)).send({ name: `Notes A ${nonce}` }).expect(ok(201))).body as CreateWorkspaceResponse)
      .workspaceId;
    wsB = ((await http().post('/v1/workspaces').set(as(sessionA)).send({ name: `Notes B ${nonce}` }).expect(ok(201))).body as CreateWorkspaceResponse)
      .workspaceId;
    projectB = (
      (await http().post('/v1/projects').set(as(sessionA)).send({ workspaceId: wsB, name: `Payments ${nonce}` }).expect(ok(201))).body as {
        project: { projectId: string };
      }
    ).project.projectId;

    // A page in B that contradicts the note's line and shares its distinctive token, so stub
    // embeddings rank it as a candidate. Seeded through the route, published, and awaited on `indexed`.
    const page = await http()
      .post('/v1/documents')
      .set(as(sessionA))
      .send({
        workspaceId: wsB,
        projectId: projectB,
        title: `Payments ${token} policy`,
        content: { mode: 'inline', format: 'markdown', text: `# Payments ${token}\n\n${QUOTE}.\n` },
      })
      .expect(ok(201));
    pageB = page.body.documentId as string;
    revisionB = page.body.revisionId as string;
    await http().post(`/v1/documents/${pageB}/publish`).set(as(sessionA)).send({}).expect((res) => {
      if (res.status >= 400 && res.status !== 409) throw new Error(`publish failed: ${res.status} ${JSON.stringify(res.body)}`);
    });
    await until(
      async () => {
        const revision = await prisma.documentRevision.findUniqueOrThrow({ where: { id: revisionB }, select: { status: true } });
        if (revision.status === 'failed') throw new Error(`revision ${revisionB} failed to index`);
        return revision.status === 'indexed' ? true : undefined;
      },
      `revision ${revisionB} to be indexed`,
      INDEX_TIMEOUT_MS,
    );

    // The audit enumerates non-guest memberships and a pass asks for `viewer`. The creator is B's
    // admin, which would bypass every page restriction and make the lost-project lever a no-op, so
    // the run leaves one plain editor row behind — the membership table is the fixture's to write.
    await prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: wsB, userId: userA } },
      data: { role: 'editor', trustedOperator: false },
    });
  }, 240_000);

  afterAll(async () => {
    if (app) {
      const workspaces = [wsA, wsB].filter(Boolean);
      const notes = await prisma.note.findMany({ where: { ownerId: { in: [userA, userC].filter(Boolean) } }, select: { id: true } });
      for (const note of notes) await graph.deleteNoteChunks(note.id).catch(() => undefined);
      for (const workspaceId of workspaces) {
        const documents = await prisma.document.findMany({ where: { workspaceId }, select: { id: true } });
        for (const document of documents) await graph.deleteDocumentGraph(workspaceId, document.id).catch(() => undefined);
      }
      const ids = notes.map((note) => note.id);
      await prisma.noteJob.deleteMany({ where: { noteId: { in: ids } } });
      await prisma.noteReference.deleteMany({ where: { noteId: { in: ids } } });
      await prisma.noteFinding.deleteMany({ where: { noteId: { in: ids } } });
      await prisma.note.deleteMany({ where: { ownerId: { in: [userA, userC].filter(Boolean) } } });
      if (workspaces.length > 0) {
        const documentIds = (
          await prisma.document.findMany({ where: { workspaceId: { in: workspaces } }, select: { id: true } })
        ).map((row) => row.id);
        await prisma.agentRun.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.aiUsage.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.ingestionJob.deleteMany({ where: { workspaceId: { in: workspaces } } });
        // A revision and a branch carry no workspace of their own: they go with their document.
        await prisma.documentRevision.deleteMany({ where: { documentId: { in: documentIds } } });
        await prisma.documentBranch.deleteMany({ where: { documentId: { in: documentIds } } });
        await prisma.document.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.project.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.activityLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.workspaceMember.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.workspaceSettings.deleteMany({ where: { workspaceId: { in: workspaces } } });
        await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
      }
      await prisma.noteSettings.deleteMany({ where: { userId: { in: [userA, userC].filter(Boolean) } } });
      if (sessionIds.length > 0) await prisma.session.deleteMany({ where: { id: { in: sessionIds } } });
      await prisma.user.deleteMany({ where: { id: { in: [userA, userC].filter(Boolean) } } });
      await app.close();
    }
    if (model) await new Promise<void>((resolve) => model.close(() => resolve()));
  });

  it('finds a contradiction in the second workspace, quotes it verbatim and writes no revision', async () => {
    const id = await createNote({
      title: `Retry policy ${token}`,
      workspaceId: wsA,
      transcript: [{ i: 0, start: 0, end: 4, text: `we retry the ${token} call three times` }],
    });
    // The page's head before the audit: the pass may read it and must not write it.
    const before = await prisma.documentRevision.findMany({
      where: { documentId: pageB },
      orderBy: { createdAt: 'asc' },
      select: { id: true, createdAt: true, status: true, contentHash: true },
    });
    expect(before).toHaveLength(1);

    await http().post(`/v1/notes/${id}/re-audit`).set(as(sessionA)).expect(ok(201));
    const note = await waitAudit(id);

    // One finding, and it is workspace B's: a finding is always exactly one workspace's.
    expect(note.audit).toMatchObject({ status: 'ready', skipped: [] });
    const findings = findingsOf(note);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding).toMatchObject({
      workspaceId: wsB,
      kind: 'contradiction',
      segmentIndex: 0,
      state: 'current',
      quote: QUOTE,
      documentId: pageB,
      revisionId: revisionB,
      title: `Payments ${token} policy`,
    });
    // An absolute link that opens the page, never the audit's own word for it.
    expect(finding.url).toBe(`http://localhost:5173/documents/${pageB}`);
    expect(finding.url).toMatch(/^https?:\/\//);

    // The audit writes nothing: the page's head is byte-identical, and there is no second revision.
    const after = await prisma.documentRevision.findMany({
      where: { documentId: pageB },
      orderBy: { createdAt: 'asc' },
      select: { id: true, createdAt: true, status: true, contentHash: true },
    });
    expect(after).toEqual(before);
    // The model really read the page in this pass, not just guessed its id: one tool round plus the answer.
    expect(seen.length).toBeGreaterThanOrEqual(2);
  }, AUDIT_TIMEOUT_MS + 30_000);

  it('drops a project the owner lost out of the plan, reports the workspace and quotes nothing', async () => {
    const id = await createNote({
      title: `Payments audit ${token}`,
      workspaceId: wsA,
      auditScope: { mode: 'projects', projectIds: [projectB] },
      transcript: [{ i: 0, start: 0, end: 4, text: `we retry the ${token} call three times` }],
    });
    await http().post(`/v1/notes/${id}/re-audit`).set(as(sessionA)).expect(ok(201));
    // Positive control: while the project is readable the pass reads B and stores a B finding. The note's
    // filed workspace is not read at all — the scope names only B's project — which is what `skipped` says.
    const first = await waitAudit(id);
    expect(first.audit).toMatchObject({ status: 'ready' });
    expect(first.audit!.skipped).toContain(wsA);
    expect(first.audit!.skipped).not.toContain(wsB);
    const positive = findingsOf(first).filter((entry) => entry.workspaceId === wsB);
    expect(positive).toHaveLength(1);
    expect(positive[0]).toMatchObject({ documentId: pageB, state: 'current', quote: QUOTE });
    const stored = await prisma.note.findUniqueOrThrow({
      where: { id },
      select: { transcript: true, auditScope: true },
    });

    // The owner loses the project. The product's own writer flips the flag and recomputes every page's
    // `restricted_by` in the same transaction (`ResourceAccessService.update`,
    // `permissions/resource-access.service.ts:166`); doing only half of that would leave pages the
    // owner can still open, and the read would be right to keep quoting them.
    await prisma.project.update({ where: { id: projectB }, data: { restricted: true } });
    await permissions.recomputeRestrictedBy({ projectId: projectB });
    // The third half of that writer: it publishes `acl.changed`, which is what
    // drops the owner's cached scope (#1652). A scope read a moment earlier
    // would otherwise keep the project open for a TTL and the re-audit below
    // would still quote it.
    await aclEvents.changed(wsB);

    const runsBefore = await prisma.agentRun.count({ where: { subjectKey: `note:${id}` } });
    await http().post(`/v1/notes/${id}/re-audit`).set(as(sessionA)).expect(ok(201));
    const second = await until(
      async () => {
        const note = await detail(id);
        if (note.audit?.status === 'failed') throw new Error(`the re-audit of ${id} failed`);
        // A plan that fans nothing out clears its lease in the processor, not the sweeper: the signal
        // that this cycle finished is the skip list it stamped, not a status transition.
        return note.audit?.skipped.includes(wsB) ? note : undefined;
      },
      `the re-audit of ${id} to report workspace B skipped`,
      AUDIT_TIMEOUT_MS,
    );
    expect(second.audit!.skipped).toEqual(expect.arrayContaining([wsB]));
    // The plan lever: the workspace never got a second pass, so no new run was created for it.
    expect(await prisma.agentRun.count({ where: { subjectKey: `note:${id}` } })).toBe(runsBefore);

    // Nothing in the answer names B's page any more: the stored finding survives (a pass that never ran
    // replaces nothing) and reads `withheld`, which strips the page's id, title, link and quote. The row
    // set is asserted first — a dropped row would make the loop below vacuous.
    const withheld = findingsOf(second).filter((view) => view.workspaceId === wsB);
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).toMatchObject({ state: 'withheld', documentId: null, revisionId: null, title: null, url: null, quote: null });
    expect(JSON.stringify(second.findings)).not.toContain(pageB);
    expect(JSON.stringify(second.findings)).not.toContain(QUOTE);

    // The note is not edited to forget the project — transcript and scope are exactly what was written.
    const left = await prisma.note.findUniqueOrThrow({ where: { id }, select: { transcript: true, auditScope: true } });
    expect(left.transcript).toEqual(stored.transcript);
    expect(left.auditScope).toEqual({ mode: 'projects', projectIds: [projectB] });
  }, AUDIT_TIMEOUT_MS * 2 + 30_000);

  it("answers a stranger with the same bare 404 a missing note gets, on every REST read", async () => {
    const id = noteIds[0];
    if (!id) throw new Error('the first case wrote no note to read');
    const missingId = '00000000-0000-4000-8000-000000000000';
    const comparable = (body: Record<string, unknown>) => {
      const { requestId: _requestId, timestamp: _timestamp, path: _path, ...rest } = body;
      return rest;
    };
    const cases: Array<[string, (noteId: string) => request.Test]> = [
      ['get', (noteId) => http().get(`/v1/notes/${noteId}`)],
      ['audio', (noteId) => http().get(`/v1/notes/${noteId}/audio`)],
      ['re-audit', (noteId) => http().post(`/v1/notes/${noteId}/re-audit`)],
    ];
    for (const [name, call] of cases) {
      const stranger = await call(id).set(as(sessionC)).expect(ok(404));
      // A different id each time: the missing-note answer is compared as a body, not assumed.
      const missing = await call(missingId).set(as(sessionC)).expect(ok(404));
      // Never a 403 that confirms the id, and the same body a missing note answers.
      expect(comparable(stranger.body as Record<string, unknown>), name).toEqual(comparable(missing.body as Record<string, unknown>));
      expect((stranger.body as { message: string }).message, name).toBe('Not Found');
    }
  }, 30_000);
});
