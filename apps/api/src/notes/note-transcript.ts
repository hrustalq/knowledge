import type { NoteSegment } from '@knowledge/contracts';

/**
 * The stored transcript, or null; a row that is not a `NoteSegment[]` reads as
 * no transcript, never as a partial one.
 *
 * Its own module because two sides read a note's transcript without going
 * through the service: `NoteIndexWriter` (#1395) turns it into chunks, and a
 * service importing the writer while the writer imported the service would be
 * a runtime cycle the dependency rules forbid. `NotesService` re-exports it, so
 * every existing caller keeps one import path.
 */
export function transcriptOf(value: unknown): NoteSegment[] | null {
  if (!Array.isArray(value)) return null;
  const segments: NoteSegment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { i, start, end, text, speaker } = item as Record<string, unknown>;
    if (typeof i !== 'number' || typeof start !== 'number' || typeof end !== 'number' || typeof text !== 'string') return null;
    if (speaker !== undefined && typeof speaker !== 'string') return null;
    segments.push({ i, start, end, text, ...(typeof speaker === 'string' ? { speaker } : {}) });
  }
  return segments;
}
