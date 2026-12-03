import type { MemoParticipant, MemoTrack, SpeakerMatch } from '@knowledge/contracts';
import { foldName } from '../common/text.js';
import { isNumberedVoice } from './speakers.js';
import { trackLabel } from './transcript.js';

/**
 * The memo roster's read and its exact-rung matching (#1414, #1416,
 * docs/features/89 § Participants, § Matches). The write's pure rules and the
 * membership query live in `common/participants.ts` since the note half became
 * their second consumer (#1551).
 */

/** What `memos.participants` stores: `MemoParticipant` without `external`, which is derived on read. */
export type StoredParticipant = Omit<MemoParticipant, 'external'>;

/**
 * The two exact rungs of the evidence ladder (#1416, docs/features/89 § Evidence
 * ladder), as rows: a label a track produced is `track`, any other named label
 * is `metadata`. A candidate is an exact folded **full** name — a stored
 * participant whose `userId` is still a member, or a member's `displayName` —
 * and exactly one candidate becomes a row. Two members sharing a name, a name
 * nobody matches, a guest and a numbered voice all stay a suggestion: `byName`'s
 * first-name rule is never a match, no model runs, and no user is ever created.
 */
export function speakerMatches(input: {
  /** `speakerLabels(transcript)`: first-speech order. */
  labels: readonly string[];
  participants: readonly { name: string; userId?: string | null }[];
  /** The workspace's members, `userId -> displayName` (`memberNames`). */
  members: ReadonlyMap<string, string>;
  tracks?: readonly Pick<MemoTrack, 'key' | 'participantExternalId'>[];
  /** ISO; the moment this run decided, stored per row. */
  decidedAt: string;
}): SpeakerMatch[] {
  // `trackLabel` already prefers the participant whose folded name is the
  // track's id, so a folded label in this set is exact by construction and a
  // manifest label wins over the metadata reading of the same label.
  const fromTrack = new Set((input.tracks ?? []).map((track) => foldName(trackLabel(input.participants, track))));
  const rows: SpeakerMatch[] = [];
  const emitted = new Set<string>();
  for (const label of input.labels) {
    const wanted = foldName(label);
    if (!wanted || emitted.has(wanted)) continue;
    const track = fromTrack.has(wanted);
    // A numbered voice is never matched from a name. A track label is not read
    // from a name at all — the manifest said who — so the skip does not apply.
    if (!track && isNumberedVoice(label)) continue;
    const candidates = new Set<string>();
    for (const person of input.participants) {
      if (person.userId && input.members.has(person.userId) && foldName(person.name) === wanted) candidates.add(person.userId);
    }
    for (const [userId, name] of input.members) {
      if (foldName(name) === wanted) candidates.add(userId);
    }
    if (candidates.size !== 1) continue;
    emitted.add(wanted);
    rows.push({
      label,
      userId: [...candidates][0]!,
      confidence: null,
      margin: null,
      model: null,
      evidence: track ? 'track' : 'metadata',
      decidedAt: input.decidedAt,
    });
  }
  return rows;
}

const isNullableNumber = (value: unknown): boolean =>
  value === null || (typeof value === 'number' && Number.isFinite(value));

/**
 * The stored `speaker_matches`, or `[]`. Mirrors `parseParticipants`: one
 * entry this code could not have written — no label, no user, an unknown
 * `evidence`, a non-finite score — rejects the whole list rather than reading
 * a partial array, so a malformed row is silence, never an answer. Unknown
 * keys are dropped and every field is emitted.
 */
export function readSpeakerMatches(value: unknown): SpeakerMatch[] {
  if (!Array.isArray(value)) return [];
  const rows: SpeakerMatch[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const { label, userId, confidence, margin, model, evidence, decidedAt } = entry as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim()) return [];
    // A match names someone: an empty or absent id is not an answer.
    if (typeof userId !== 'string' || !userId) return [];
    if (!isNullableNumber(confidence) || !isNullableNumber(margin)) return [];
    if (model !== null && typeof model !== 'string') return [];
    if (evidence !== 'track' && evidence !== 'metadata' && evidence !== 'voice') return [];
    if (typeof decidedAt !== 'string' || !decidedAt) return [];
    rows.push({
      label,
      userId,
      confidence: confidence as number | null,
      margin: margin as number | null,
      model: model as string | null,
      evidence,
      decidedAt,
    });
  }
  return rows;
}
