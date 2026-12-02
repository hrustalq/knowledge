import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AdminNotesResponse } from '@knowledge/contracts';
import request from 'supertest';
import type { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * #1517 — the admin read's gate (docs/features/88 § The admin read): the env
 * ceiling is the only switch it reads. With `NOTES_ENABLED` on, a platform
 * admin whose own `note_settings` row is **off** still reads the feature's
 * health — the person's row decides a library, never the aggregate over
 * everyone else's notes.
 *
 * Its own file because `NOTES_ENABLED` is read once, when `env.ts` validates at
 * import: `notes-off.e2e-spec.ts` owns the off half, this one the on half. The
 * ceiling is set in `beforeAll` before the dynamic import (dotenv never
 * overrides an existing `process.env`) and restored in `afterAll`, so a reused
 * vitest worker cannot carry it into another spec.
 *
 * Needs `make infra-up` and a migrated database; not part of `make verify`:
 * `pnpm --filter @knowledge/api exec vitest run --config ./vitest.config.e2e.ts test/admin-notes-enabled.e2e-spec.ts`
 */
describe('the admin notes read with the ceiling on (e2e, #1517)', () => {
  const nonce = randomBytes(4).toString('hex');
  const email = `admin-notes-on-${nonce}@example.test`;
  let previousCeiling: string | undefined;
  let app: INestApplication;
  let prisma: PrismaService;
  let session: string;
  let sessionId: string;
  let userId: string;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${session}` });
  const ok = (code: number) => (res: request.Response) => {
    if (res.status !== code) throw new Error(`${res.status} (wanted ${code}): ${JSON.stringify(res.body)}`);
  };

  beforeAll(async () => {
    // The ceiling, before the app module is imported: `env.ts` validates once, and dotenv never
    // overrides an existing `process.env`.
    previousCeiling = process.env.NOTES_ENABLED;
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

    const admin = await prisma.user.create({
      data: { email, displayName: 'Admin notes on e2e', isAdmin: true, emailVerifiedAt: new Date() },
    });
    userId = admin.id;
    // The admin's own switch OFF: their library is closed to them while the ceiling is on, and
    // the aggregate must still answer — that is the whole point of the second acceptance case.
    await app.get(NoteSettingsService).setEnabled(userId, false);
    const created = await app.get(SessionsService).create(userId);
    session = created.token;
    sessionId = created.session.id;
  }, 120_000);

  afterAll(async () => {
    // Restore the ceiling so a reused worker cannot carry it into another file.
    if (previousCeiling === undefined) delete process.env.NOTES_ENABLED;
    else process.env.NOTES_ENABLED = previousCeiling;
    if (app) {
      if (userId) {
        await prisma.noteSettings.deleteMany({ where: { userId } });
        if (sessionId) await prisma.session.deleteMany({ where: { id: sessionId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      }
      await app.close();
    }
  });

  it('answers the whole aggregate for a platform admin whose own notes switch is off', async () => {
    // The row really is off: the person's own library is the bare 404 every notes route gives.
    await http().get('/v1/notes').set(auth()).expect(ok(404));

    // The admin read is not the person's library: with the ceiling on it answers in full.
    const res = await http().get('/v1/admin/notes').set(auth()).expect(ok(200));
    const body = res.body as AdminNotesResponse;

    expect(body.hours).toBe(24);
    expect(Object.keys(body.notes.byStatus).sort()).toEqual(['draft', 'failed', 'indexing', 'ready', 'transcribing']);
    expect(Object.values(body.notes.byStatus).every((count) => typeof count === 'number' && count >= 0)).toBe(true);
    expect(body.audit).toMatchObject({
      runs: expect.any(Number),
      succeeded: expect.any(Number),
      failed: expect.any(Number),
      running: expect.any(Number),
    });
    expect(body.audit).toHaveProperty('emptyRate');
    expect(body.audit).toHaveProperty('p95DurationMs');
    expect(body.jobs).toMatchObject({ failed: expect.any(Number), byStage: expect.any(Object) });
    expect(body.spend).toMatchObject({ calls: expect.any(Number), costs: expect.any(Array) });
  }, 30_000);
});
