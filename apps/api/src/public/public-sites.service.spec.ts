import { describe, expect, it } from 'vitest';
import { readingOrder } from './public-sites.service.js';

// #1776: readingOrder walks snapshot rows depth first; a cyclic parentId set
// must terminate instead of recursing without bound.
const row = (documentId: string, parentId: string | null, position = 0) => ({
  documentId,
  parentId,
  position,
  title: documentId,
});

describe('readingOrder', () => {
  it('orders a tree depth first, siblings by position then title', () => {
    const rows = [row('b', null, 1), row('a', null, 0), row('a1', 'a', 0)];
    expect(readingOrder(rows).map((r) => r.documentId)).toEqual(['a', 'a1', 'b']);
  });

  it('terminates on a cyclic parent set', () => {
    const rows = [row('b', 'c'), row('c', 'b'), row('a', null, 0)];
    expect(readingOrder(rows).map((r) => r.documentId)).toEqual(['a']);
  });

  it('terminates when duplicate ids line up as a cycle', () => {
    const rows = [row('a', null), row('a', 'a'), row('a', 'a')];
    const out = readingOrder(rows);
    expect(out.map((r) => r.documentId)).toEqual(['a']);
  });
});
