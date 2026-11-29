import { describe, expect, it } from 'vitest';
import { NOTE_AUDIT_DROP_REASONS, NOTE_FINDING_KINDS, type NoteAuditDropReason } from '@knowledge/contracts';
import {
  readNoteFindings,
  type NoteAuditPassContext,
  type NoteAuditReading,
} from '../src/notes/note-audit.read.js';

/**
 * The note-auditor's drop rules (#1438, docs/features/88 § Cross-workspace
 * audit). One case per rule, each asserting that exactly its own reason lands
 * and that no finding survives — a rule that quietly overlaps another would
 * keep a finding the code believes it refused.
 */

const PAGE_TEXT =
  'Deploying the billing service requires a database migration first. ' +
  'The migration runs from the release job, and the rollback is manual.';

/** A pass whose query carried segments 0 and 1, having read one page. */
function pass(overrides: Partial<NoteAuditPassContext> = {}): NoteAuditPassContext {
  return {
    allowedIndices: new Set([0, 1]),
    retrieved: new Map([
      ['d1', { revisionId: 'rev-1', text: PAGE_TEXT }],
      // Returned by the search but never read: a page nobody saw.
      ['d2', { revisionId: 'rev-2', text: '   ' }],
    ]),
    max: 10,
    ...overrides,
  };
}

/** The finding the model answered with, for a page it read. */
const finding = (overrides: Record<string, unknown> = {}) => ({
  kind: 'relevant',
  segmentIndex: 0,
  documentId: 'd1',
  quote: 'the migration runs from the release job',
  ...overrides,
});

const reasons = (reading: NoteAuditReading): NoteAuditDropReason[] => reading.dropped.map((entry) => entry.reason);

describe('readNoteFindings — the drop rules', () => {
  it('drops a non-object entry and a kind outside the closed set as unknown-kind', () => {
    const reading = readNoteFindings(
      { summary: 's', findings: [null, 'relevant', [], finding({ kind: 'vibes' }), finding()] },
      pass(),
    );

    expect(reasons(reading)).toEqual(['unknown-kind', 'unknown-kind', 'unknown-kind', 'unknown-kind']);
    expect(reading.findings).toHaveLength(1);
  });

  it('drops a segment the query did not carry, and a non-integer one, as unknown-segment', () => {
    const reading = readNoteFindings(
      { findings: [finding({ segmentIndex: 2 }), finding({ segmentIndex: '0' }), finding({ segmentIndex: 0.5 }), finding()] },
      pass(),
    );

    expect(reasons(reading)).toEqual(['unknown-segment', 'unknown-segment', 'unknown-segment']);
    expect(reading.findings).toHaveLength(1);
  });

  it('drops a page the pass never returned as unknown-page', () => {
    const reading = readNoteFindings(
      { findings: [finding({ documentId: 'd9' }), finding({ documentId: undefined }), finding()] },
      pass(),
    );

    expect(reasons(reading)).toEqual(['unknown-page', 'unknown-page']);
    expect(reading.findings).toHaveLength(1);
  });

  it('drops a page returned but not readable as unread-page', () => {
    const reading = readNoteFindings({ findings: [finding({ documentId: 'd2' })] }, pass());

    expect(reasons(reading)).toEqual(['unread-page']);
    expect(reading.findings).toHaveLength(0);
  });

  it('drops a contradiction with no quote, and one whose quote differs by a word', () => {
    const reading = readNoteFindings(
      {
        findings: [
          finding({ kind: 'contradiction', quote: '   ' }),
          finding({ kind: 'contradiction', quote: 'the migration runs from the release job, and rollback is automatic' }),
        ],
      },
      pass(),
    );

    expect(reasons(reading)).toEqual(['quote-missing', 'quote-not-verbatim']);
    expect(reading.findings).toHaveLength(0);
  });

  it('keeps a quote that differs only in whitespace, normalised and trimmed', () => {
    const reading = readNoteFindings(
      { findings: [finding({ quote: '  The migration\n runs   from the release job ' })] },
      pass(),
    );

    expect(reasons(reading)).toEqual([]);
    expect(reading.findings[0]!.quote).toBe('The migration\n runs   from the release job');
  });

  it('keeps any other kind whose quote is not verbatim, with the quote dropped', () => {
    const reading = readNoteFindings(
      { findings: [finding({ kind: 'relevant', quote: 'a paraphrase of the page' })] },
      pass(),
    );

    expect(reasons(reading)).toEqual([]);
    expect(reading.findings[0]).toMatchObject({ kind: 'relevant', documentId: 'd1', quote: null });
  });

  it('keeps a gap that names a page, as a gap of no page', () => {
    const reading = readNoteFindings(
      { findings: [finding({ kind: 'gap', documentId: 'd1', quote: 'anything' })] },
      pass(),
    );

    expect(reasons(reading)).toEqual([]);
    expect(reading.findings[0]).toMatchObject({ kind: 'gap', segmentIndex: 0, documentId: null, revisionId: null, quote: null });
  });

  it('takes the revision from the read, never from the model', () => {
    const reading = readNoteFindings({ findings: [finding({ revisionId: 'rev-model' })] }, pass());

    expect(reading.findings[0]!.revisionId).toBe('rev-1');
  });

  it('drops everything past the cap as over-limit, and keeps the first `max`', () => {
    // Distinct passages, so “the first two” is observable: an implementation
    // that kept the last two would answer a different pair.
    const quotes = [
      'Deploying the billing service',
      'requires a database migration first',
      'The migration runs from the release job',
      'the rollback is manual',
    ];
    const reading = readNoteFindings(
      { findings: quotes.map((quote) => finding({ quote })) },
      pass({ max: 2 }),
    );

    expect(reading.findings.map((entry) => entry.quote)).toEqual(quotes.slice(0, 2));
    expect(reasons(reading)).toEqual(['over-limit', 'over-limit']);
    expect(reading.findings).toHaveLength(2);
  });

  it('checks the whole quote before capping it, so an invented tail cannot ride on a genuine opening', () => {
    // 2 000 characters of the page, then a sentence the page never says: a
    // slice-then-test implementation cuts the tail and calls the rest verbatim.
    const longPage = 'the release job runs the migration. '.repeat(90);
    const invented = `${longPage.slice(0, 2_000)} and the rollback is automatic`;
    const reading = readNoteFindings(
      { findings: [finding({ kind: 'contradiction', quote: invented })] },
      pass({ retrieved: new Map([['d1', { revisionId: 'rev-1', text: longPage }]]) }),
    );

    expect(reasons(reading)).toEqual(['quote-not-verbatim']);
    expect(reading.findings).toHaveLength(0);
  });

  it('answers a valid finding only after every rule it could fail', () => {
    // A capped finding that is also wrong is dropped for what is wrong with it:
    // `over-limit` describes a good finding the pass had no room for.
    const reading = readNoteFindings(
      { findings: [finding({ segmentIndex: 9 }), finding({ documentId: 'd9' }), finding()] },
      pass({ max: 1 }),
    );

    expect(reasons(reading)).toEqual(['unknown-segment', 'unknown-page']);
    expect(reading.findings).toHaveLength(1);
  });

  it.each([...NOTE_FINDING_KINDS])('keeps a %s finding that names a page it read and cites a line', (kind) => {
    const reading = readNoteFindings(
      { findings: [finding({ kind, quote: 'The migration runs from the release job' })] },
      pass(),
    );

    expect(reading.dropped).toEqual([]);
    expect(reading.findings).toHaveLength(1);
    expect(reading.findings[0]!.kind).toBe(kind);
    // A gap is the one kind that names no page: its reference is normalised away,
    // and it keeps no quote either — a gap is an absence, not a citation.
    expect(reading.findings[0]!.documentId).toBe(kind === 'gap' ? null : 'd1');
    expect(reading.findings[0]!.quote).toBe(kind === 'gap' ? null : 'The migration runs from the release job');
  });

  it('clips the summary and reads a missing or blank one as none', () => {
    expect(readNoteFindings({ summary: `  ${'x'.repeat(2_100)}  ` }, pass()).summary).toHaveLength(2_000);
    expect(readNoteFindings({ summary: '   ' }, pass()).summary).toBeNull();
    expect(readNoteFindings({}, pass()).summary).toBeNull();
    expect(readNoteFindings(null, pass())).toMatchObject({ summary: null, findings: [], dropped: [] });
  });
});

describe('the drop vocabulary', () => {
  it('is closed and every member is reachable by a case above', () => {
    expect([...NOTE_AUDIT_DROP_REASONS].sort()).toEqual(
      [
        'over-limit',
        'quote-missing',
        'quote-not-verbatim',
        'unknown-kind',
        'unknown-page',
        'unknown-segment',
        'unread-page',
      ].sort(),
    );
  });
});
