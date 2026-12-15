import { describe, expect, it } from 'vitest';
import { blankToNull } from '@knowledge/utils/blank-to-null';

describe('blankToNull', () => {
  it('trims non-blank strings', () => {
    expect(blankToNull('  value\n')).toBe('value');
    expect(blankToNull(' 0 ')).toBe('0');
  });

  it('maps nullish and whitespace-only input to null', () => {
    expect(blankToNull(null)).toBeNull();
    expect(blankToNull(undefined)).toBeNull();
    expect(blankToNull('')).toBeNull();
    expect(blankToNull(' \n\t ')).toBeNull();
  });
});
