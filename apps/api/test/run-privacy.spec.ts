import { describe, expect, it } from 'vitest';
import { mayReadRun, privateRunWhere, runFrameAddress } from '../src/ai/run-privacy.js';
import type { Principal } from '../src/auth/principal.js';

/**
 * #1089: a memo's analysis is its uploader's. #1439: a note's audit is its
 * owner's **and nobody else's** — the `note:` prefix is the one private prefix
 * a platform admin's exemption does not reach, because a note run holds page
 * quotes from workspaces the admin may not be a member of. The filter and the
 * row check say the same thing.
 */
const person = (userId: string, over: Partial<Principal> = {}): Principal =>
  ({ userId, email: null, displayName: userId, avatarUrl: null, mode: 'session', isAdmin: false, locale: 'en', ...over }) as Principal;

/** `privateRunWhere` evaluated over one row, for the shapes it can produce. */
function matches(where: ReturnType<typeof privateRunWhere>, row: { subjectKey: string | null; createdBy: string }): boolean {
  if (!where.OR) return true;
  return where.OR.some((clause) => {
    if ('subjectKey' in clause && clause.subjectKey === null) return row.subjectKey === null;
    if ('createdBy' in clause) return row.createdBy === clause.createdBy;
    const nots = 'AND' in clause ? (clause.AND as Array<{ NOT: unknown }>) : [clause as { NOT: unknown }];
    const prefixes = nots.map((n) => (n.NOT as { subjectKey: { startsWith: string } }).subjectKey.startsWith);
    return row.subjectKey !== null && prefixes.every((prefix) => !row.subjectKey!.startsWith(prefix));
  });
}

const ROWS = [
  { subjectKey: 'memo:m1', createdBy: 'alice' },
  { subjectKey: 'path:docs/a.md', createdBy: 'alice' },
  { subjectKey: null, createdBy: 'alice' },
  // A drift check over a repository of a restricted project: its owner's.
  { subjectKey: 'restricted:p1', createdBy: 'alice' },
  // A note-auditor pass: its owner's, never an admin's (#1439).
  { subjectKey: 'note:n1', createdBy: 'alice' },
];

describe('run privacy (#1089, #1439)', () => {
  it.each([
    ['the owner', person('alice'), [true, true, true, true, true]],
    ['another member', person('bob'), [false, true, true, false, false]],
    // The admin exemption covers a memo and a restricted project — and stops
    // at a note, whose run quotes pages the admin is not entitled to.
    ['a platform admin', person('root', { isAdmin: true }), [true, true, true, true, false]],
    ['the dev principal', person('dev', { mode: 'dev' }), [true, true, true, true, true]],
  ])('%s', (_who, principal, expected) => {
    expect(ROWS.map((row) => mayReadRun(row, principal))).toEqual(expected);
    expect(ROWS.map((row) => matches(privateRunWhere(principal), row))).toEqual(expected);
  });
});

describe('a note run is owner-or-dev, never an admin’s (#1439)', () => {
  const admin = person('root', { isAdmin: true });
  const noteRun = { subjectKey: 'note:n1', createdBy: 'alice' };

  it('refuses an admin a note run that is not theirs, in the row check and in the Prisma filter', () => {
    expect(mayReadRun(noteRun, admin)).toBe(false);
    expect(matches(privateRunWhere(admin), noteRun)).toBe(false);
  });

  it('lets the owner and the dev principal read it', () => {
    expect(mayReadRun(noteRun, person('alice'))).toBe(true);
    expect(matches(privateRunWhere(person('alice')), noteRun)).toBe(true);
    expect(mayReadRun(noteRun, person('dev', { mode: 'dev' }))).toBe(true);
    expect(matches(privateRunWhere(person('dev', { mode: 'dev' })), noteRun)).toBe(true);
  });

  it('lets the admin read their own note run, and still reads a memo the old way', () => {
    expect(mayReadRun({ subjectKey: 'note:m9', createdBy: 'root' }, admin)).toBe(true);
    expect(mayReadRun({ subjectKey: 'memo:m1', createdBy: 'alice' }, admin)).toBe(true);
    expect(matches(privateRunWhere(admin), { subjectKey: 'memo:m1', createdBy: 'alice' })).toBe(true);
    // The exclusion the admin carries is the note prefix alone, so a memo's
    // filter shape never names it.
    expect(JSON.stringify(privateRunWhere(admin))).not.toContain('memo:');
  });
});

describe('run frames (#1140)', () => {
  it('addresses a private run’s frame to its creator and broadcasts the rest', () => {
    expect(ROWS.map(runFrameAddress)).toEqual([{ userId: 'alice' }, {}, {}, { userId: 'alice' }, { userId: 'alice' }]);
  });

  it('addresses a note run’s frame to its creator for everyone, admin included', () => {
    expect(runFrameAddress({ subjectKey: 'note:n1', createdBy: 'alice' })).toEqual({ userId: 'alice' });
  });
});
