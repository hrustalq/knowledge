import type { MemoParticipant, MemoTrack, SpeakerMatch } from '@knowledge/contracts';
import { foldName, isNumberedVoice } from './speakers.js';
import { trackLabel } from './transcript.js';

/**
 * The uploader's manual roster (#1414, docs/features/89 § Participants): the
 * pure part of the write and the one read that resolves a person from an
 * address. No service state, so the service, the spec and a future provider
 * adapter can share the same rules.
 */

/** One person as a request carries them: what a list can state, never an id. */
export interface ParticipantInput {
  name: string;
  email?: string | null;
}

/** What `memos.participants` stores: `MemoParticipant` without `external`, which is derived on read. */
export type StoredParticipant = Omit<MemoParticipant, 'external'>;

/**
 * The address as a key: trimmed, lower-cased — `users.email` is stored that way
 * (`auth-flow.service.ts:88`), so the match is exact on the folded key. A blank
 * or absent address has no key and is not compared.
 */
export function emailKey(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null;
  return email.trim().toLowerCase() || null;
}

/**
 * Dedupe by address first, then by the folded name `speakers.ts` already uses;
 * the first occurrence wins and input order is kept. The passes are separate:
 * an addressed person can shadow a later same-name entry that has no address,
 * which is the list saying the same person twice.
 */
export function dedupeParticipants(list: readonly ParticipantInput[]): ParticipantInput[] {
  const emails = new Set<string>();
  const byAddress = list.filter((person) => {
    const key = emailKey(person.email);
    if (!key) return true;
    if (emails.has(key)) return false;
    emails.add(key);
    return true;
  });
  const names = new Set<string>();
  return byAddress.filter((person) => {
    const key = foldName(person.name);
    if (names.has(key)) return false;
    names.add(key);
    return true;
  });
}

/**
 * The rows to store: deduped, `name`/`email` trimmed, `userId` for each address
 * that is a VERIFIED `users.email` of a member of `workspaceId`. One query, no
 * per-person read. An unknown, unverified or non-member address, and a
 * name-only entry, stay `userId: null` — a guest is never auto-created and a
 * display name never resolves an id.
 */
export async function storedParticipants(
  prisma: { user: { findMany(args: object): Promise<Array<{ id: string; email: string }>> } },
  opts: { workspaceId: string; list: readonly ParticipantInput[]; source: 'manual' | 'metadata' },
): Promise<StoredParticipant[]> {
  const people = dedupeParticipants(opts.list);
  const keys = [
    ...new Set(
      people.flatMap((person) => {
        const key = emailKey(person.email);
        return key ? [key] : [];
      }),
    ),
  ];
  const users = keys.length
    ? await prisma.user.findMany({
        where: {
          email: { in: keys },
          emailVerifiedAt: { not: null },
          memberships: { some: { workspaceId: opts.workspaceId } },
        },
        select: { id: true, email: true },
      })
    : [];
  const byEmail = new Map(users.map((user) => [user.email, user.id]));
  return people.map((person) => {
    const key = emailKey(person.email);
    return {
      name: person.name.trim(),
      email: person.email?.trim() || null,
      userId: (key && byEmail.get(key)) || null,
      source: opts.source,
      trackKey: null,
    };
  });
}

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
