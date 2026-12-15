import { describe, expect, expectTypeOf, it } from 'vitest';
import { isRecord } from '@knowledge/utils/is-record';

describe('isRecord', () => {
  it('accepts non-null objects without checking their prototype', () => {
    expect(isRecord({ key: 'value' })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(new Date())).toBe(true);
    expect(isRecord(new Map())).toBe(true);
  });

  it('rejects null, arrays, functions, and primitives', () => {
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord(() => undefined)).toBe(false);
    expect(isRecord('value')).toBe(false);
  });

  it('narrows unknown values to a string-keyed record', () => {
    const value: unknown = { key: 'value' };
    if (isRecord(value))
      expectTypeOf(value).toEqualTypeOf<Record<string, unknown>>();
  });
});
