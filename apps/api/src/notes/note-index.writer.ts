import { Inject, Injectable, Logger } from '@nestjs/common';
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from '../embedding/embedding.provider.js';
import { GraphService } from '../graph/graph.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NOTE_INDEX_BATCH, noteChunkEmbedText } from './notes.constants.js';
import { transcriptOf } from './note-transcript.js';

/**
 * The only writer and deleter of `NoteChunk` vertices (#1395,
 * docs/features/88 § The index).
 *
 * A note's chunks are built from **whole segments, never mid-segment**, so a
 * search hit always cites a `segmentIndex` the transcript has — the invariant
 * the references and findings share. The vertex stores the segment's own text;
 * the model is given `noteChunkEmbedText(title, text)`, so a query naming the
 * note's title ranks its segments.
 *
 * Both callers — a transcript create and a transcription settle — treat the
 * index as an enhancement: the lexical leg needs nothing but the stored
 * transcript, so a failed embed never fails a note. This class may throw; the
 * callers are the ones that catch, log the note id and continue.
 */
@Injectable()
export class NoteIndexWriter {
  private readonly logger = new Logger(NoteIndexWriter.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
  ) {}

  /**
   * Replace the note's chunks with one per non-blank segment.
   *
   * The delete comes first: a re-index of a note whose transcript changed must
   * not leave the old lines searchable, and a crashed earlier attempt may have
   * written a prefix of this set. That ordering is what makes this idempotent —
   * a retry deletes whatever the failure left and starts over.
   *
   * A note with no transcript, or one whose segments are all blank, is a note
   * the vector leg cannot help: its chunks are removed and nothing is
   * embedded.
   */
  async indexNote(noteId: string): Promise<void> {
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      select: { id: true, ownerId: true, title: true, transcript: true, status: true },
    });
    // The note vanished between its settle and this read: nothing to index, and
    // the caller's guarded flip reports it.
    if (!note) return;
    const segments = transcriptOf(note.transcript) ?? [];
    const embeddable = segments.filter((segment) => segment.text.trim() !== '');
    // Before the first write, not trusting an unrelated ingestion job to have
    // created the type on this install (docs/features/88 § The index).
    await this.graph.ensureNoteChunks(this.embeddings.dimension);
    await this.graph.deleteNoteChunks(note.id);
    if (embeddable.length === 0) return;

    const writtenAt = Date.now();
    for (let at = 0; at < embeddable.length; at += NOTE_INDEX_BATCH) {
      const batch = embeddable.slice(at, at + NOTE_INDEX_BATCH);
      const vectors = await this.embeddings.embedBatch(batch.map((segment) => noteChunkEmbedText(note.title, segment.text)));
      // A provider that answers fewer vectors than texts would silently write a
      // chunk with none — a vertex the index refuses, failing every later batch.
      if (vectors.length !== batch.length) {
        throw new Error(`embedBatch answered ${vectors.length} vectors for ${batch.length} segments`);
      }
      // Written as soon as the batch is embedded: a mid-way failure leaves the
      // earlier batches behind, and the next index deletes them first.
      await this.graph.writeNoteChunks(
        note.ownerId,
        note.id,
        batch.map((segment, offset) => ({ segmentIndex: segment.i, text: segment.text, embedding: vectors[offset]! })),
        writtenAt,
      );
    }
  }

  /** Every chunk of the note, gone — after the row it described (#1395, decision: vectors follow the row). */
  async deleteNote(noteId: string): Promise<void> {
    await this.graph.deleteNoteChunks(noteId);
  }
}
