import type { NoteSegment } from '@knowledge/contracts';

/**
 * Plain-text transcripts as a note's segments (#1493, docs/features/88 §
 * Ingestion).
 *
 * A `.vtt` is not this module's: it goes through `parseVtt` (`../notes-vtt.ts`),
 * which both adapter doors share. This one reads the formats that carry no
 * timings at all — a `.txt` or `.md` a person shares, and a `/note` command's
 * text — where the best structure available is the writer's own blank lines.
 *
 * **No segment claims a time.** `NoteSegment` requires `start` and `end` as
 * non-negative numbers and this source names none, so every segment is
 * `start: 0, end: 0` and the note's `durationSeconds` stays null: a zero-length
 * cue is honest silence, while an invented timeline would be a length the note
 * never had. There is no speaker either — nothing in the text says who spoke,
 * and the first line is a heading as often as a line of speech.
 */

/** What a shared file's name and Slack `filetype` say it is, or null for anything that is not a transcript. */
export type TranscriptKind = 'vtt' | 'text';

/** `NoteSegmentDto`'s limit, applied here because this path bypasses the HTTP body. */
const TEXT_MAX = 10_000;

/**
 * Which reader a shared file needs, from Slack's `filetype` or the name's
 * extension — `vtt` first, then `text`/`txt`/`md`.
 *
 * Both signals are read because Slack reports `filetype: 'text'` for a `.md`
 * and sometimes for a `.vtt` uploaded from an unknown client; a file that
 * names neither is not a transcript (`mp4`, `pdf`, `png`), and the caller
 * answers it 200 with nothing.
 */
export function transcriptKindOf(filetype: string | null | undefined, name: string | null | undefined): TranscriptKind | null {
  const type = (filetype ?? '').trim().toLowerCase();
  const extension = extensionOf(name);
  if (type === 'vtt' || extension === 'vtt') return 'vtt';
  if (type === 'text' || type === 'txt' || type === 'md' || extension === 'txt' || extension === 'md') return 'text';
  return null;
}

/** The treated text as paragraphs on blank lines, and as one segment per line when the text has no blank line. */
export function splitTranscript(text: string): NoteSegment[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  // A "blank line" is one that holds nothing but whitespace; the writer's own
  // paragraph break is the only structure a plain-text transcript has.
  const paragraphs = lines.some((line) => line.trim() === '');
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (!paragraphs) {
      blocks.push(line);
      continue;
    }
    if (line.trim() === '') {
      blocks.push(current.join(' '));
      current = [];
      continue;
    }
    current.push(line.trim());
  }
  if (paragraphs) blocks.push(current.join(' '));

  const segments: NoteSegment[] = [];
  for (const block of blocks) {
    const value = block.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
    if (!value) continue;
    segments.push({ i: segments.length, start: 0, end: 0, text: value });
  }
  return segments;
}

/** The file's extension, lower-case, from the name's last dot — empty when it has none. */
function extensionOf(name: string | null | undefined): string {
  const base = (name ?? '').trim();
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}
