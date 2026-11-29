import { describe, expect, it } from 'vitest';
import type { NoteSegment } from '@knowledge/contracts';
import { buildNoteAuditQuery } from '../src/notes/note-audit.query.js';

/**
 * The audit's query (#1437, docs/features/88 § Cross-workspace audit): one
 * note-derived text a pass searches with, and the segment lines it carries so a
 * finding can cite one. Pure — no masker, no config, no read.
 */

function segment(i: number, text: string, speaker?: string): NoteSegment {
  return { i, start: i * 10, end: i * 10 + 10, text, ...(speaker ? { speaker } : {}) };
}

describe('buildNoteAuditQuery', () => {
  it('carries the title and the segments in `i` order with ascending indices', () => {
    const query = buildNoteAuditQuery({
      title: '  Deploy failed on friday  ',
      transcript: [segment(2, 'the third line'), segment(0, 'the first line'), segment(1, 'the second line')],
    });
    expect(query).toEqual({
      text: 'Deploy failed on friday\nthe first line\nthe second line\nthe third line',
      segmentIndices: [0, 1, 2],
    });
  });

  it('is null for an empty transcript, a null one and a title alone', () => {
    expect(buildNoteAuditQuery({ title: 'A thought', transcript: null })).toBeNull();
    expect(buildNoteAuditQuery({ title: 'A thought', transcript: [] })).toBeNull();
    expect(buildNoteAuditQuery({ title: 'A thought', transcript: [segment(0, '   '), segment(1, '\n')] })).toBeNull();
    expect(
      buildNoteAuditQuery({ title: 'A thought', transcript: [], errorAnalysis: 'it broke' }),
    ).toBeNull();
  });

  it('skips a blank segment and leaves its index out', () => {
    const query = buildNoteAuditQuery({
      title: 't',
      transcript: [segment(0, 'kept'), segment(1, '  \n '), segment(2, ' also kept ')],
    });
    expect(query?.text).toBe('t\nkept\nalso kept');
    expect(query?.segmentIndices).toEqual([0, 2]);
  });

  it('keeps the first 8,000 and the last 4,000 characters with a cut marker between', () => {
    const query = buildNoteAuditQuery({
      title: '',
      transcript: [segment(0, 'A'.repeat(9_000)), segment(1, 'M'.repeat(2_000)), segment(2, 'Z'.repeat(4_000))],
    });
    const text = query?.text ?? '';
    expect(text).toBe(`${'A'.repeat(8_000)}\n[…]\n${'Z'.repeat(4_000)}`);
    // The 12,000 cap bounds the note's own text; the marker is the only extra thing the text carries.
    expect(text.replace('\n[…]\n', '')).toHaveLength(12_000);
    expect(text.length).toBeLessThanOrEqual(12_005);
    // The middle never reached the text, so no finding may cite it; the head's own line counts even cut.
    expect(query?.segmentIndices).toEqual([0, 2]);
  });

  it('clips the title at the house cap of 300 characters', () => {
    const query = buildNoteAuditQuery({ title: ` ${'T'.repeat(400)} `, transcript: [segment(0, 'body')] });
    expect(query?.text).toBe(`${'T'.repeat(300)}\nbody`);
  });

  it('appends the error analysis as a final line, clipped, and omits it when null', () => {
    expect(buildNoteAuditQuery({ title: 't', transcript: [segment(0, 'body')], errorAnalysis: '  it broke  ' })?.text).toBe(
      't\nbody\nit broke',
    );
    expect(buildNoteAuditQuery({ title: 't', transcript: [segment(0, 'body')], errorAnalysis: null })?.text).toBe('t\nbody');
    expect(
      buildNoteAuditQuery({ title: 't', transcript: [segment(0, 'b')], errorAnalysis: 'E'.repeat(3_000) })?.text,
    ).toBe(`t\nb\n${'E'.repeat(2_000)}`);
  });

  it('leaves the speaker out: the query is what was said, not who said it', () => {
    expect(buildNoteAuditQuery({ title: 't', transcript: [segment(0, 'ship it', 'Ann')] })?.text).toBe('t\nship it');
  });
});
