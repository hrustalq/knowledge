import { describe, expect, it } from 'vitest';
import { errorText } from '@knowledge/utils/error-text';

describe('errorText', () => {
  it('returns an Error message verbatim', () => {
    expect(errorText(new Error('  failed\n'))).toBe('  failed\n');
    expect(errorText(new Error(''))).toBe('');
  });

  it('stringifies non-Error values without a fallback', () => {
    expect(errorText('failed')).toBe('failed');
    expect(errorText(null)).toBe('null');
    expect(errorText(undefined)).toBe('undefined');
    expect(errorText(0)).toBe('0');
  });
});
