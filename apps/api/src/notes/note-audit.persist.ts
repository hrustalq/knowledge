import type { NoteAuditFinding, NoteErrorAnalysis, NoteFindingKind } from '@knowledge/contracts';
import { NOTE_FINDING_KINDS } from '@knowledge/contracts';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * What a settled audit cycle leaves behind (#1439, docs/features/88 §
 * Cross-workspace audit): one workspace's finding set replaced, and the note's
 * own stamps moved — in that order, each guarded, so a crash in between is
 * repaired by the next sweep instead of erasing a good set.
 *
 * #1448 adds the note-level error analysis: the pass's answer carries note
 * lines, the writer maps them to the ids of the rows it just created, and the
 * stamp stores `{ wentWrong, cause, fix, findingIds }` in the one guarded write
 * that moves `audited_at`.
 *
 * Plain functions over a `Pick<PrismaService, …>`, the `note-audit.scope.ts`
 * shape: the sweeper calls them and a spec builds them by hand.
 */

/** The house recap cap, the one `readNoteFindings` applies to a pass's summary. */
const MAX_SUMMARY_CHARS = 2_000;
/** The house `detail` cap `note-audit.read.ts` applies to each of the three fields. */
const MAX_ANALYSIS_CHARS = 2_000;

/** One finished pass as the sweeper reads it. */
export interface NoteAuditRunRow {
  id: string;
  workspaceId: string;
  /** `'succeeded' | 'failed' | 'cancelled'` — the `agent_runs` vocabulary. */
  status: string;
  summary: string | null;
  /** `agent_runs.details`; the reading rides on `details.noteAudit`. */
  details: unknown;
}

/** The stored analysis before the written rows exist: note lines, not ids. */
export interface NoteAuditAnalysisReading {
  wentWrong: string;
  cause: string;
  fix: string;
  /** The note lines it rests on — one finding this pass kept answers each. */
  segmentIndices: number[];
}

/** One finished pass's answer as the row holds it. */
export interface NoteAuditDetailsReading {
  findings: NoteAuditFinding[];
  errorAnalysis: NoteAuditAnalysisReading | null;
}

/** What one workspace's replace wrote. */
export interface WorkspaceFindingsWrite {
  written: number;
  /**
   * The analysis with the written rows' real ids, or null when the pass
   * answered none, answered a malformed one, or cited only lines it wrote no
   * row for.
   */
  errorAnalysis: NoteErrorAnalysis | null;
}

/** A row `createManyAndReturn` hands back: the id, and what identifies its line. */
interface WrittenFindingRow {
  id: string;
  kind: string;
  segmentIndex: number;
  documentId: string | null;
}

/**
 * The reading a pass produced, or `null` when the row holds no reading at all.
 *
 * `null` is not an empty reading and the difference is the whole decision: 3.3
 * returns no `details` for a pass that read nothing (no transcript, no model),
 * and such a pass must replace nothing — while a pass that answered zero
 * findings returns `[]`, which is a real reading and replaces the set with the
 * empty set. A malformed answer is `null` too, **fail soft and never throw**:
 * a bad JSON must not fail a note or erase a good set; the next successful
 * pass replaces it.
 *
 * #1448 re-validates the error analysis from the same object: a malformed one
 * reads as absent while the findings still persist, because a broken analysis
 * must not cost the pass its findings. The analysis keeps note lines here —
 * the row's ids do not exist yet — and `replaceWorkspaceFindings` maps them.
 */
export function readAuditDetails(details: unknown): NoteAuditDetailsReading | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const noteAudit = (details as { noteAudit?: unknown }).noteAudit;
  if (!noteAudit || typeof noteAudit !== 'object' || Array.isArray(noteAudit)) return null;
  const raw = (noteAudit as { findings?: unknown }).findings;
  if (!Array.isArray(raw)) return null;
  const findings: NoteAuditFinding[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    if (!isFindingKind(row.kind)) return null;
    // A finding always cites one note line; a non-integer one is a row nothing
    // could re-check, so the whole answer is untrustworthy.
    if (typeof row.segmentIndex !== 'number' || !Number.isInteger(row.segmentIndex)) return null;
    // A page id that is present but not a string is malformed, not a gap: it
    // would become a page-less finding that reads `current` for good. The whole
    // answer is refused instead — fail soft, the previous set survives.
    const documentId = optionalId(row.documentId);
    const revisionId = optionalId(row.revisionId);
    if (documentId === undefined || revisionId === undefined) return null;
    findings.push({
      kind: row.kind,
      segmentIndex: row.segmentIndex,
      documentId,
      revisionId,
      quote: typeof row.quote === 'string' && row.quote !== '' ? row.quote : null,
    });
  }
  return { findings, errorAnalysis: readAnalysisAnswer((noteAudit as { errorAnalysis?: unknown }).errorAnalysis) };
}

/**
 * Replace ONE workspace's set in one transaction, and answer what was written.
 *
 * `deleteMany` then `createManyAndReturn`, in that order, inside
 * `db.$transaction`: a second persist of the same run leaves one set, and a
 * workspace whose owner left loses its findings on the next pass. The pages are
 * read **before** the transaction, one query for every distinct id, because
 * `projectId` is a copy of where the page lives at write time — a page that
 * moved out of the workspace (or was deleted) contributes `null`, never a
 * foreign project id.
 *
 * A `gap` has no `documentId`, so its row carries null ids and a null
 * `projectId`: that is the row the read turns into a page-less `current`.
 * A row with no reading replaces nothing and writes nothing — and, because the
 * empty set still has to clear a previous one, an empty reading runs the delete
 * and skips the insert (`createManyAndReturn` with no data is not a call).
 *
 * The analysis is written **after** the findings and with their real ids: the
 * citation mapping is the rows' own `(kind, segmentIndex, documentId)`, never
 * an array position, because `createManyAndReturn`'s order is not a contract.
 */
export async function replaceWorkspaceFindings(
  db: Pick<PrismaService, 'noteFinding' | 'document' | '$transaction'>,
  noteId: string,
  run: NoteAuditRunRow,
): Promise<WorkspaceFindingsWrite> {
  const reading = readAuditDetails(run.details);
  if (reading === null) return { written: 0, errorAnalysis: null };
  const findings = reading.findings;
  const documentIds = [...new Set(findings.flatMap((finding) => (finding.documentId ? [finding.documentId] : [])))];
  const pages = documentIds.length
    ? await db.document.findMany({
        where: { id: { in: documentIds }, workspaceId: run.workspaceId },
        select: { id: true, projectId: true },
      })
    : [];
  const projectOf = new Map(pages.map((page) => [page.id, page.projectId]));
  const data = findings.map((finding) => ({
    noteId,
    workspaceId: run.workspaceId,
    projectId: finding.documentId ? (projectOf.get(finding.documentId) ?? null) : null,
    documentId: finding.documentId,
    revisionId: finding.revisionId,
    kind: finding.kind,
    quote: finding.quote,
    segmentIndex: finding.segmentIndex,
  }));
  let written: WrittenFindingRow[] = [];
  await db.$transaction(async (tx) => {
    await tx.noteFinding.deleteMany({ where: { noteId, workspaceId: run.workspaceId } });
    if (data.length === 0) return;
    written = await tx.noteFinding.createManyAndReturn({
      data,
      select: { id: true, kind: true, segmentIndex: true, documentId: true },
    });
  });
  return { written: data.length, errorAnalysis: withFindingIds(reading.errorAnalysis, written) };
}

/**
 * Stamp the cycle and clear the lease in one guarded write; `false` means a
 * newer pass owns the note.
 *
 * Guarded on `{ id, auditClaimedAt: claimedAt }` — the value this pass batched,
 * re-read just before persisting — so a re-audit that moved the lease meanwhile
 * keeps it. Never a separate unguarded clear, and never inside the
 * per-workspace transaction: a stamp that rolled back with a replace would
 * leave the set written and the lease held forever.
 *
 * `skipped` is stored as its array, `[]` when nothing was skipped, so a reader
 * can tell “audited everything” from “never audited” by `auditedAt` alone.
 *
 * #1448: `errorAnalysis: undefined` leaves the column as it is (a pass with no
 * reading, or a failed one), `null` clears it to SQL NULL with `Prisma.DbNull`
 * — a plain `null` is refused on a nullable jsonb — and an object writes it.
 * The column is the last successful pass's, never a merge of every pass's.
 */
export async function stampAudit(
  db: Pick<PrismaService, 'note' | 'noteJob' | 'agentRun'>,
  noteId: string,
  stamp: {
    claimedAt: Date;
    auditedAt: Date | null;
    summary: string | null;
    skipped: string[];
    errorAnalysis?: NoteErrorAnalysis | null;
  },
): Promise<boolean> {
  const updated = await db.note.updateMany({
    where: { id: noteId, auditClaimedAt: stamp.claimedAt },
    data: {
      auditedAt: stamp.auditedAt,
      summary: stamp.summary === null ? null : stamp.summary.slice(0, MAX_SUMMARY_CHARS),
      auditSkipped: stamp.skipped as unknown as Prisma.InputJsonValue,
      auditClaimedAt: null,
      ...(stamp.errorAnalysis === undefined
        ? {}
        : {
            errorAnalysis:
              stamp.errorAnalysis === null
                ? Prisma.DbNull
                : (stamp.errorAnalysis as unknown as Prisma.InputJsonValue),
          }),
    },
  });
  return updated.count > 0;
}

/**
 * The stored analysis with the ids of the rows this pass wrote. A row is
 * identified by its own `(kind, segmentIndex, documentId)` — never by the
 * position `createManyAndReturn` returned it in — and a citation names a note
 * line, so every row of that line answers it, in the order the write returned
 * them. An analysis whose citations map to no row is null: the wire type has no
 * analysis without a reference, and the read never composes one.
 */
function withFindingIds(
  analysis: NoteAuditAnalysisReading | null,
  rows: readonly WrittenFindingRow[],
): NoteErrorAnalysis | null {
  if (analysis === null) return null;
  const idsBySegment = new Map<number, string[]>();
  for (const row of rows) {
    const ids = idsBySegment.get(row.segmentIndex);
    if (ids) ids.push(row.id);
    else idsBySegment.set(row.segmentIndex, [row.id]);
  }
  const findingIds = analysis.segmentIndices.flatMap((segmentIndex) => idsBySegment.get(segmentIndex) ?? []);
  if (findingIds.length === 0) return null;
  return { wentWrong: analysis.wentWrong, cause: analysis.cause, fix: analysis.fix, findingIds };
}

/**
 * The stored analysis, re-validated from the row: three non-blank prose fields
 * each capped at the house `detail` cap, and an integer citation list that
 * survives deduplication. Anything else is `null` — fail soft, the findings
 * still persist.
 */
function readAnalysisAnswer(value: unknown): NoteAuditAnalysisReading | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const wentWrong = proseOf(row.wentWrong);
  const cause = proseOf(row.cause);
  const fix = proseOf(row.fix);
  if (wentWrong === null || cause === null || fix === null) return null;
  const raw = Array.isArray(row.segmentIndices) ? row.segmentIndices : null;
  if (!raw || raw.some((index) => typeof index !== 'number' || !Number.isInteger(index))) return null;
  const segmentIndices = [...new Set(raw as number[])].sort((a, b) => a - b);
  if (segmentIndices.length === 0) return null;
  return { wentWrong, cause, fix, segmentIndices };
}

/** A required prose field: trimmed and capped, or null when absent or blank. */
function proseOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_ANALYSIS_CHARS) : null;
}

/** The closed finding-kind set, read from the contract rather than spelled twice. */
function isFindingKind(value: unknown): value is NoteFindingKind {
  return typeof value === 'string' && (NOTE_FINDING_KINDS as readonly string[]).includes(value);
}

/** A stored id, or null: absent and an empty string both mean “no such reference”. */
function optionalId(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === '') return null;
  return typeof value === 'string' ? value : undefined;
}
