import type { Prisma } from '@prisma/client';
import type { MentionedReferenceRow } from './note-references.js';

/**
 * The one writer of a note's mentioned references (#1446, decision 8).
 *
 * Replace, never append: `deleteMany` of the note's `origin: 'mentioned'` set,
 * then `createMany` when there is anything to write. A retried transcription
 * therefore replaces its mentions instead of doubling them, and a re-settle
 * whose transcript lost every mention still clears the old set.
 *
 * The caller owns the transaction — the create's insert and the settle's
 * `ready` write each run it inside their own `$transaction`, so the references
 * land with the transcript they came from or not at all. The parameter is typed
 * against the transaction client so the signature says which client it expects;
 * a plain `PrismaService` is structurally assignable to this `Pick`, so the
 * call sites — and their specs — are what keep the write inside the boundary.
 */
export type ReferenceTransaction = Pick<Prisma.TransactionClient, 'noteReference'>;

export async function replaceMentionedReferences(
  tx: ReferenceTransaction,
  noteId: string,
  rows: readonly MentionedReferenceRow[],
): Promise<number> {
  await tx.noteReference.deleteMany({ where: { noteId, origin: 'mentioned' } });
  if (rows.length > 0) {
    await tx.noteReference.createMany({
      data: rows.map((row) => ({
        noteId,
        origin: row.origin,
        kind: row.kind,
        label: row.label,
        segmentIndex: row.segmentIndex,
        documentId: row.documentId,
        revisionId: row.revisionId,
        url: row.url,
      })),
    });
  }
  return rows.length;
}
