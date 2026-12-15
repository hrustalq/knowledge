import { describe, expect, it } from 'vitest';
import { definedProperties, when } from '@knowledge/utils';

describe('when', () => {
  it('provides a value only for a truthy condition', () => {
    expect(when(true, 0)).toBe(0);
    expect(when(true, null)).toBeNull();
    expect(when(false, 'hidden')).toBeUndefined();
  });

  it('builds sparse conditional input with definedProperties', () => {
    const source: string | null = null;
    const result = definedProperties({
      required: 'value',
      pausedAt: when(source, new Date('2026-01-01T00:00:00Z')),
      aheadHash: when(source, null),
    });

    expect(result).toEqual({ required: 'value' });
  });
});
