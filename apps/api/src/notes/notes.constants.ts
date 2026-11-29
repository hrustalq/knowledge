import { NOTE_FORMATS } from '@knowledge/contracts';

/** The note queue (#1425): one job per note that has work to do, `transcribe` today. */
export const NOTES_QUEUE = 'note';

/**
 * The content type a note's recording is stored under: the format's own first
 * type, never the header or the client's claim (#1425, #1427). Generic when a
 * stored key outlived its format — the service and the worker both name the
 * type this way, so a fetched recording and an uploaded one agree.
 */
export function noteContentTypeOf(extension: string): string {
  return NOTE_FORMATS.find((f) => f.extension === extension)?.contentTypes[0] ?? 'application/octet-stream';
}
