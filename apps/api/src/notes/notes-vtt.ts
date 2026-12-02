import type { NoteSegment } from '@knowledge/contracts';

/**
 * A WebVTT transcript as a note's segments (#1491, #1493, docs/features/88 §
 * Ingestion).
 *
 * Domain-free on purpose: Zoom's `TRANSCRIPT` recording file and a `.vtt` a
 * person shares in Slack are the same format, so both adapter doors read it
 * here instead of one importing the other's module or keeping a second parser.
 *
 * The parser keeps only what a note stores: cue boundaries in seconds, the
 * `<v Name>` voice when the file carries one, and the spoken text. It drops
 * the `WEBVTT` header, cue settings after the timestamps, other VTT/timing
 * tags, and any cue whose text is empty — so a file that parses to nothing is
 * the caller's "accepted, nothing to write" case, never an invented segment. It
 * never guesses a language: these VTT files state none, and the note's
 * `language` stays absent.
 */

/** `HH:MM:SS.mmm` or `MM:SS.mmm` on either side of the arrow; any cue settings that follow are ignored. */
const CUE = /^((?:\d{1,3}:)?\d{2}:\d{2})\.(\d{3})\s+-->\s+((?:\d{1,3}:)?\d{2}:\d{2})\.(\d{3})/;

/** A WebVTT clock in seconds. Accepts both the `MM:SS` and `HH:MM:SS` forms. */
function secondsOf(clock: string): number {
  const parts = clock.split(':').map(Number);
  const seconds = parts.pop() ?? 0;
  const minutes = parts.pop() ?? 0;
  const hours = parts.pop() ?? 0;
  return hours * 3600 + minutes * 60 + seconds;
}

/** Three decimals, because a cue is millisecond-precise and a float sum is not. */
const precise = (seconds: number): number => Math.round(seconds * 1000) / 1000;

/**
 * A WebVTT transcript as the note's segments: `{ i, start, end, text }`, in the
 * cue's own order, with `<v Name>` lifted into `speaker`.
 *
 * `i` is assigned from zero over the *kept* cues, so dropping an empty stretch
 * leaves a contiguous transcript rather than a hole a reader must skip. Text
 * is capped at the contract's 10 000 characters and a speaker at its 80 — the
 * same limits `NoteSegmentDto` enforces, applied here because these paths
 * bypass the HTTP body and a cue is never expected to reach them.
 */
export function parseVtt(vtt: string): NoteSegment[] {
  const lines = vtt.replace(/^\uFEFF/, '').split(/\r?\n/);
  const segments: NoteSegment[] = [];
  let at = 0;
  while (at < lines.length) {
    const timing = CUE.exec((lines[at] ?? '').trim());
    if (!timing) {
      at += 1;
      continue;
    }
    const start = secondsOf(timing[1]!) + Number(timing[2]) / 1000;
    const end = secondsOf(timing[3]!) + Number(timing[4]) / 1000;
    at += 1;
    const cue: string[] = [];
    while (at < lines.length && (lines[at] ?? '').trim() !== '') {
      cue.push((lines[at] ?? '').trim());
      at += 1;
    }
    const raw = cue.join(' ');
    if (!raw) continue;
    const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(raw);
    const speaker = voice?.[1]?.trim().slice(0, 80) ?? '';
    // Every remaining tag is inline markup (`<c.foo>`, `</c>`, `<i>`), never speech.
    const text = raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 10_000);
    if (!text) continue;
    segments.push({ i: segments.length, start: precise(start), end: precise(end), text, ...(speaker ? { speaker } : {}) });
  }
  return segments;
}
