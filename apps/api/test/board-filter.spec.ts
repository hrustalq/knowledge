import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { BoardFilterQuery, WorkspaceBoardQuery } from '../src/projects/board.dto.js';

const pipe = new ValidationPipe({ transform: true, whitelist: true });

describe.each([BoardFilterQuery, WorkspaceBoardQuery])('%s board query', metatype => {
  const parse = (value: object) => pipe.transform(value, { type: 'query', metatype });

  it('accepts single, repeated and comma-separated lanes and keeps false and empty area', async () => {
    expect(await parse({ status: 'ready' })).toMatchObject({ status: ['ready'] });
    for (const status of ['ready, review', ['ready', 'review']]) {
      expect(await parse({ status, blocked: 'false', hasDocuments: 'true', area: '' })).toMatchObject({
        status: ['ready', 'review'], blocked: false, hasDocuments: true, area: '',
      });
    }
  });

  it('rejects malformed filters', async () => {
    for (const bad of [{ status: 'ready,' }, { status: 'invalid' }, { blocked: '0' }, { hasDocuments: 'yes' }, { documentId: 'bad' }, { area: ['a'] }]) {
      await expect(parse(bad)).rejects.toMatchObject({ status: 400 });
    }
  });
});
