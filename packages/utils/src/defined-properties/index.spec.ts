import { describe, expect, expectTypeOf, it } from 'vitest';
import { definedProperties } from '@knowledge/utils/defined-properties';

describe('definedProperties', () => {
  it('omits undefined and preserves every other explicit value', () => {
    const result = definedProperties({
      missing: undefined,
      nullValue: null,
      falseValue: false,
      zero: 0,
      empty: '',
      nested: { value: undefined },
    });

    expect(result).toEqual({
      nullValue: null,
      falseValue: false,
      zero: 0,
      empty: '',
      nested: { value: undefined },
    });
    expect(Object.hasOwn(result, 'missing')).toBe(false);
  });

  it('keeps required keys required and nullable optional keys explicit', () => {
    const result = definedProperties({
      required: 'value',
      optional: undefined as string | undefined,
      nullable: null as string | null,
    });

    expectTypeOf(result.required).toEqualTypeOf<string>();
    expectTypeOf(result.optional).toEqualTypeOf<string | undefined>();
    expectTypeOf(result.nullable).toEqualTypeOf<string | null>();
  });
});
