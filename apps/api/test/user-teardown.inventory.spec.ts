import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { USER_TEARDOWN, USER_TEARDOWN_FORWARD, USER_TEARDOWN_PREFIXES } from '../src/users/user-teardown.inventory.js';

/**
 * #1391 (docs/features/88 § Deletion 1): there is no account-deletion route
 * yet, and that is exactly why every table a person owns is filed now. The
 * first route that deletes an account reads this list; a model it never heard
 * of is a row that outlives its person with nothing pointing at it.
 */
describe('user teardown inventory', () => {
  const models = Prisma.dmmf.datamodel.models;
  const noteModels = new Set<string>(USER_TEARDOWN_FORWARD);

  it('files every model that names a person', () => {
    const unfiled = models
      .filter((m) => m.fields.some((f) => f.name === 'ownerId' || f.name === 'userId'))
      .map((m) => m.name)
      .filter((name) => !(name in USER_TEARDOWN));
    expect(unfiled).toEqual([]);
  });

  it('names only a real model, or a note model filed before its table exists', () => {
    const known = new Set(models.map((m) => m.name));
    const unknown = Object.keys(USER_TEARDOWN).filter((name) => !known.has(name) && !noteModels.has(name));
    expect(unknown).toEqual([]);
  });

  it('files every forward note model, with its disposition', () => {
    // Deleting any of these from the map while keeping it forward would otherwise pass both tests above:
    // the note children carry no `ownerId`/`userId`, so the completeness check never sees them.
    for (const model of USER_TEARDOWN_FORWARD) expect(Object.keys(USER_TEARDOWN)).toContain(model);
    expect(USER_TEARDOWN.Note).toBe('keep');
    expect(USER_TEARDOWN.NoteReference).toBe('keep');
    expect(USER_TEARDOWN.NoteFinding).toBe('keep');
    expect(USER_TEARDOWN.NoteJob).toBe('delete');
  });

  it("deletes a person's voice profile with the account (#1403)", () => {
    // The row goes with the person, and the future route also runs
    // `DELETE FROM VoiceProfile WHERE userId = :userId` — a revoked row would
    // outlive every reader of it.
    expect(USER_TEARDOWN.VoiceProfile).toBe('delete');
  });

  it('names only person-scoped storage prefixes, each with a trailing slash', () => {
    // A prefix without `{ownerId}` or without the trailing slash would purge objects belonging to someone else.
    const unsafe = USER_TEARDOWN_PREFIXES.filter((p) => !p.includes('{ownerId}') || !p.endsWith('/'));
    expect(unsafe).toEqual([]);
    // The note audio lives outside every workspace prefix, so no cascade reaches it (docs/features/88).
    expect(USER_TEARDOWN_PREFIXES).toContain('users/{ownerId}/');
  });
});
