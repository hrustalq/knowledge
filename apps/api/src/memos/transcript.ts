import type { MemoSegment, MemoTrack } from '@knowledge/contracts';
import { foldName } from '../common/text.js';

/**
 * A memo that arrived as separate tracks (#1415, docs/features/89 § Separate
 * tracks): reading the stored manifest, naming a track's label, and joining N
 * per-track transcripts into the one the memo stores. Pure — the service, the
 * worker and the spec share the same rules, and nothing here reads a row.
 */

/** What `memos.tracks` parses to: no manifest, a usable one, or one this code refuses. */
export type TracksParse =
  | { kind: 'none' } // null / undefined / [] — the mixed file's path
  | { kind: 'tracks'; tracks: MemoTrack[] } // a valid manifest
  | { kind: 'invalid' }; // stored, but not a manifest this code will act on

/**
 * The stored manifest, refused rather than guessed (#1415): every entry an
 * object with a non-empty `key` and `participantExternalId`, `key` unique, and an
 * `audioKey` under `workspaces/{ws}/memos/{id}/` with no `..` segment. `[]` is
 * no manifest; anything else malformed is `invalid`, never a partial list.
 */
export function readTracks(value: unknown, where: { workspaceId: string; memoId: string }): TracksParse {
  if (value === null || value === undefined) return { kind: 'none' };
  if (!Array.isArray(value)) return { kind: 'invalid' };
  if (value.length === 0) return { kind: 'none' };
  const prefix = `workspaces/${where.workspaceId}/memos/${where.memoId}/`;
  const keys = new Set<string>();
  const tracks: MemoTrack[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { kind: 'invalid' };
    const { key, participantExternalId, audioKey } = entry as Record<string, unknown>;
    if (typeof key !== 'string' || !key.trim()) return { kind: 'invalid' };
    if (typeof participantExternalId !== 'string' || !participantExternalId.trim()) return { kind: 'invalid' };
    // The object key is the server's, and only a key under this memo's own
    // prefix belongs to this memo: a stored one that points elsewhere (or walks
    // up with `..`) is a manifest no writer here could have produced.
    if (typeof audioKey !== 'string' || !audioKey.startsWith(prefix) || audioKey.split('/').includes('..')) {
      return { kind: 'invalid' };
    }
    if (keys.has(key)) return { kind: 'invalid' };
    keys.add(key);
    tracks.push({ key, participantExternalId, audioKey });
  }
  return { kind: 'tracks', tracks };
}

/** The label a track's segments carry: the participant whose folded name is the track's id, else the track's key. */
export function trackLabel(
  participants: readonly { name: string }[],
  track: Pick<MemoTrack, 'key' | 'participantExternalId'>,
): string {
  const wanted = foldName(track.participantExternalId);
  const match = wanted ? participants.find((person) => foldName(person.name) === wanted) : undefined;
  return match ? match.name : track.key;
}

/** One transcript from N tracks: chronological, ties in manifest order, renumbered from 0, each segment's speaker kept. */
export function mergeTrackTranscripts(parts: readonly { speaker: string; segments: readonly MemoSegment[] }[]): MemoSegment[] {
  // Every segment keeps the order of the track it came from, which breaks a tie
  // between two tracks speaking at the same instant.
  const rows = parts.flatMap((part, order) => part.segments.map((segment) => ({ order, segment })));
  rows.sort((a, b) => a.segment.start - b.segment.start || a.order - b.order || a.segment.i - b.segment.i);
  return rows.map(({ order, segment }, i) => ({
    i,
    start: segment.start,
    end: segment.end,
    text: segment.text,
    speaker: parts[order]!.speaker,
  }));
}
