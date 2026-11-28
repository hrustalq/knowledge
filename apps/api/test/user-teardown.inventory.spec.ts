import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { USER_TEARDOWN, USER_TEARDOWN_FORWARD } from '../src/users/user-teardown.inventory.js';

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
});
