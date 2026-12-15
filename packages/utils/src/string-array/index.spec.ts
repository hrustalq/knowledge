import { describe, expect, it } from 'vitest';
import { stringArray } from '@knowledge/utils/string-array';

describe('stringArray', () => {
  it('keeps strings verbatim and drops every other item', () => {
    const input: unknown[] = [
      'value',
      '',
      '  ',
      0,
      null,
      undefined,
      false,
      { value: 'nested' },
    ];
    const result = stringArray(input);

    expect(result).toEqual(['value', '', '  ']);
    expect(result).not.toBe(input);
    expect(input).toHaveLength(8);
  });

  it('returns an empty array for non-array input', () => {
    expect(stringArray('value')).toEqual([]);
    expect(stringArray(null)).toEqual([]);
    expect(stringArray(undefined)).toEqual([]);
  });
});
