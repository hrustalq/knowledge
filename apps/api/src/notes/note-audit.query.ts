import type { NoteSegment } from '@knowledge/contracts';

/**
 * The audit's query for one note: the text a pass searches with, plus the
 * transcript lines that text carries, so a finding can cite one (docs/features/88
 * § Cross-workspace audit). Note-derived and workspace-independent — a pass adds
 * its own scope and project filter, never another workspace's text.
 */
export interface NoteAuditQuery {
  text: string;
  /** The `NoteSegment.i` values whose text is inside `text`, ascending. */
  segmentIndices: number[];
}

export interface NoteAuditQueryInput {
  title: string;
  /** The stored, already masked segments; null or empty means no query at all. */
  transcript: readonly NoteSegment[] | null;
  /** Phase 4 (#1395) supplies this once `notes.error_analysis` exists; no column today. */
  errorAnalysis?: string | null;
}

/** The house title cap — what the create DTO accepts, so a title never arrives longer than this. */
const MAX_TITLE_CHARS = 300;
/** What a pass searches with: the note's whole content bounded, not a prompt. */
const MAX_QUERY_CHARS = 12_000;
/** A voice note's decisions sit at both ends; a long recording loses its middle, never an edge. */
const HEAD_CHARS = 8_000;
const TAIL_CHARS = 4_000;
/** The house `detail` cap, the same one a finding's own text gets. */
const MAX_ERROR_ANALYSIS_CHARS = 2_000;
/** Where a bounded body was cut — a line of its own, so neither half runs into the marker. */
const CUT_MARKER = '[…]';

interface Line {
  i: number;
  text: string;
  /** Where this line starts in the joined body. */
  start: number;
}

/**
 * The note's query, or null when there is nothing to audit: no transcript, no
 * non-blank segment, or nothing at all — a title is not content, so such a note
 * produces no pass and spends nothing. The text is the title, then the segments
 * in `i` order (blank ones dropped), bounded to the first `HEAD_CHARS` and the
 * last `TAIL_CHARS`, then the error analysis when a caller has one.
 *
 * Segments arrive masked (phase 1 masks once, at write); this never re-masks.
 * `segmentIndices` is exactly what the text carried, so a finding can only cite
 * a line the pass saw.
 */
export function buildNoteAuditQuery(input: NoteAuditQueryInput): NoteAuditQuery | null {
  const lines = usableLines(input.transcript);
  if (lines.length === 0) return null;

  const total = lines.reduce((end, line) => line.start + line.text.length, 0);
  const body = lines.map((line) => line.text).join('\n');
  const kept =
    total <= MAX_QUERY_CHARS
      ? [{ from: 0, to: total }]
      : [
          { from: 0, to: HEAD_CHARS },
          { from: total - TAIL_CHARS, to: total },
        ];
  const text = [
    input.title.trim().slice(0, MAX_TITLE_CHARS),
    total <= MAX_QUERY_CHARS ? body : boundedBody(body),
    (input.errorAnalysis ?? '').trim().slice(0, MAX_ERROR_ANALYSIS_CHARS),
  ].filter(Boolean);

  return { text: text.join('\n'), segmentIndices: indicesIn(lines, kept) };
}

/** The non-blank segments, `i` order, each with where it starts in the joined body. */
function usableLines(transcript: readonly NoteSegment[] | null): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const segment of [...(transcript ?? [])].sort((a, b) => a.i - b.i)) {
    const text = segment.text.trim();
    if (!text) continue;
    if (lines.length > 0) start += 1; // the newline joining this line to the previous one
    lines.push({ i: segment.i, text, start });
    start += text.length;
  }
  return lines;
}

/** The first `HEAD_CHARS` and the last `TAIL_CHARS` of the body, with the cut marker between. */
function boundedBody(body: string): string {
  return [body.slice(0, HEAD_CHARS), CUT_MARKER, body.slice(-TAIL_CHARS)].join('\n');
}

/**
 * The `i` values whose text reached a kept range — ascending and unique. A line
 * the cut split counts: part of it was read, and the finding it answers cites
 * the line, not the character.
 */
function indicesIn(lines: readonly Line[], kept: readonly { from: number; to: number }[]): number[] {
  const indices = new Set<number>();
  for (const line of lines) {
    const end = line.start + line.text.length;
    if (kept.some((range) => line.start < range.to && end > range.from)) indices.add(line.i);
  }
  return [...indices].sort((a, b) => a - b);
}
