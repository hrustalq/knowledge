import {
  NOTE_FINDING_KINDS,
  type NoteAuditDropReason,
  type NoteAuditFinding,
  type NoteFindingKind,
} from '@knowledge/contracts';

/**
 * The note-auditor's drop rules (#1394, docs/features/88 § Cross-workspace
 * audit): what one pass's JSON answer may keep. The model's answer is a
 * *proposal* — a page id is kept only when this pass's own tool calls returned
 * it, a quote only when it is that page's text, and a note line only when the
 * pass's query carried it. `readMemoProposals`' rule, with a verbatim quote
 * added: a finding is a claim about a page, and an invented quotation is the
 * one a person cannot check.
 */

/** A page this pass read: the head the tool returned, and the text it handed back. */
export interface NoteAuditPassPage {
  /** The revision the read answered — always the read's, never the model's. */
  revisionId: string | null;
  /** What the model was shown. Empty means the page was returned but not read. */
  text: string;
}

export interface NoteAuditPassContext {
  /** The lines the pass's query carried; a citation outside them was never seen. */
  allowedIndices: ReadonlySet<number>;
  /** Pages read this pass, by id — the only pages a finding may name. */
  retrieved: ReadonlyMap<string, NoteAuditPassPage>;
  max: number;
}

export interface NoteAuditReading {
  summary: string | null;
  findings: NoteAuditFinding[];
  dropped: Array<{ reason: NoteAuditDropReason }>;
}

/** The house `detail` cap, the same one a memo proposal's detail gets. */
const MAX_QUOTE_CHARS = 2_000;
/** A summary is a recap, not a page. */
const MAX_SUMMARY_CHARS = 2_000;

/**
 * The findings the model's answer may keep, each validated rather than
 * trusted, and every dropped entry kept beside its reason.
 *
 * A `gap` that names a page is normalised rather than refused — a gap is the
 * *absence* of a page, so the id it arrived with cannot be cited and is
 * stored as null on both fields. That is deliberate and is not a silent
 * rewrite of anything a person reads: the finding keeps its kind, its line and
 * its summary, and loses only a reference that could not be a reference.
 *
 * A quote is kept `verbatim modulo whitespace`: runs of whitespace collapse and
 * the ends are trimmed on both sides before the containment test, because a
 * model re-wraps a paragraph and a person reading a page cannot tell the
 * difference. A quote that differs by a word is not kept — for a
 * `contradiction` that costs the finding (`quote-not-verbatim`), for every
 * other kind it costs only the quote, because “this page is relevant” stands
 * on the page and the line, not on the exact passage.
 *
 * `revisionId` always comes from the read the pass made, so a finding cannot
 * claim a revision the model never saw.
 */
export function readNoteFindings(value: unknown, ctx: NoteAuditPassContext): NoteAuditReading {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim().slice(0, MAX_SUMMARY_CHARS)
      : null;
  const entries = Array.isArray(raw.findings) ? raw.findings : [];
  const findings: NoteAuditFinding[] = [];
  const dropped: NoteAuditReading['dropped'] = [];
  const drop = (reason: NoteAuditDropReason) => dropped.push({ reason });

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      drop('unknown-kind');
      continue;
    }
    const row = entry as Record<string, unknown>;
    const kind = kindOf(row.kind);
    if (!kind) {
      drop('unknown-kind');
      continue;
    }
    const segmentIndex = row.segmentIndex;
    if (typeof segmentIndex !== 'number' || !Number.isInteger(segmentIndex) || !ctx.allowedIndices.has(segmentIndex)) {
      drop('unknown-segment');
      continue;
    }

    // A gap names no page, whatever it arrived with: it is knowledge the
    // workspace does not have.
    if (kind === 'gap') {
      if (findings.length >= ctx.max) {
        drop('over-limit');
        continue;
      }
      findings.push({ kind, segmentIndex, documentId: null, revisionId: null, quote: null });
      continue;
    }

    const documentId = typeof row.documentId === 'string' && row.documentId ? row.documentId : '';
    if (!documentId) {
      drop('unknown-page');
      continue;
    }
    const page = ctx.retrieved.get(documentId);
    if (!page) {
      // A page the run never read is a guess — even one that exists.
      drop('unknown-page');
      continue;
    }
    if (!page.text.trim()) {
      // Returned but unreadable: it cannot be quoted, and a finding resting on
      // a page nobody read rests on nothing.
      drop('unread-page');
      continue;
    }

    // The whole quote is tested, and only then capped: slicing first would let a
    // genuine opening and an invented tail pass as one verbatim passage.
    const quote = typeof row.quote === 'string' ? row.quote.trim() : '';
    const verbatim = quote !== '' && isVerbatim(quote, page.text);
    if (!verbatim && kind === 'contradiction') {
      drop(quote === '' ? 'quote-missing' : 'quote-not-verbatim');
      continue;
    }
    if (findings.length >= ctx.max) {
      drop('over-limit');
      continue;
    }
    findings.push({
      kind,
      segmentIndex,
      documentId,
      revisionId: page.revisionId,
      // A prefix of a verbatim quote is still verbatim; the cap is the house `detail` cap.
      quote: verbatim ? quote.slice(0, MAX_QUOTE_CHARS) : null,
    });
  }
  return { summary, findings, dropped };
}

/** The finding kind the answer names, or null when it is not one of the closed set. */
function kindOf(value: unknown): NoteFindingKind | null {
  return typeof value === 'string' && (NOTE_FINDING_KINDS as readonly string[]).includes(value)
    ? (value as NoteFindingKind)
    : null;
}

/**
 * Whether `quote` occurs in `text` once both have had their whitespace
 * collapsed — the “verbatim modulo whitespace” rule the pass stores by.
 */
function isVerbatim(quote: string, text: string): boolean {
  return collapse(text).includes(collapse(quote));
}

/** Runs of whitespace become one space; the ends are trimmed. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
