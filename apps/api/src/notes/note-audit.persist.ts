import type { NoteAuditFinding, NoteFindingKind } from '@knowledge/contracts';
import { NOTE_FINDING_KINDS } from '@knowledge/contracts';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * What a settled audit cycle leaves behind (#1439, docs/features/88 §
 * Cross-workspace audit): one workspace's finding set replaced, and the note's
 * own stamps moved — in that order, each guarded, so a crash in between is
 * repaired by the next sweep instead of erasing a good set.
 *
 * Plain functions over a `Pick<PrismaService, …>`, the `note-audit.scope.ts`
 * shape: the sweeper calls them and a spec builds them by hand.
 */

/** The house recap cap, the one `readNoteFindings` applies to a pass's summary. */
const MAX_SUMMARY_CHARS = 2_000;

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
 */
export function readAuditDetails(details: unknown): NoteAuditFinding[] | null {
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
  return findings;
}

/**
 * Replace ONE workspace's set in one transaction, and answer what was written.
 *
 * `deleteMany` then `createMany`, in that order, inside `db.$transaction`: a
 * second persist of the same run leaves one set, and a workspace whose owner
 * left loses its findings on the next pass. The pages are read **before** the
 * transaction, one query for every distinct id, because `projectId` is a copy
 * of where the page lives at write time — a page that moved out of the
 * workspace (or was deleted) contributes `null`, never a foreign project id.
 *
 * A `gap` has no `documentId`, so its row carries null ids and a null
 * `projectId`: that is the row the read turns into a page-less `current`.
 * A row with no reading replaces nothing and writes nothing.
 */
export async function replaceWorkspaceFindings(
  db: Pick<PrismaService, 'noteFinding' | 'document' | '$transaction'>,
  noteId: string,
  run: NoteAuditRunRow,
): Promise<number> {
  const findings = readAuditDetails(run.details);
  if (findings === null) return 0;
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
  await db.$transaction(async (tx) => {
    await tx.noteFinding.deleteMany({ where: { noteId, workspaceId: run.workspaceId } });
    await tx.noteFinding.createMany({ data });
  });
  return data.length;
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
 */
export async function stampAudit(
  db: Pick<PrismaService, 'note' | 'noteJob' | 'agentRun'>,
  noteId: string,
  stamp: { claimedAt: Date; auditedAt: Date | null; summary: string | null; skipped: string[] },
): Promise<boolean> {
  const updated = await db.note.updateMany({
    where: { id: noteId, auditClaimedAt: stamp.claimedAt },
    data: {
      auditedAt: stamp.auditedAt,
      summary: stamp.summary === null ? null : stamp.summary.slice(0, MAX_SUMMARY_CHARS),
      auditSkipped: stamp.skipped as unknown as Prisma.InputJsonValue,
      auditClaimedAt: null,
    },
  });
  return updated.count > 0;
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
