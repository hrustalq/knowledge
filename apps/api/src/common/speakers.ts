import type { MemoSegment, MemoSpeaker, SpeakerMatch } from '@knowledge/contracts';
import { foldName } from './text.js';

/**
 * Matching a recording's speakers to people (#880, docs/features/89 § Matches).
 * One attribution ladder for memos and notes: the rules live here so the memo
 * read, the note read, the write that confirms a match and the secretary's
 * prompt cannot disagree about who a label is. Pure — no I/O except
 * `memberNames`, which is the one membership read the callers share.
 *
 * A match is a person's act and is stored only on their resource
 * (`memos.speakers`). What is "remembered" is derived on read from their
 * earlier memos in the same project, never stored a second time. Machine
 * answers are stored beside the choice (`memos.speaker_matches`,
 * `notes.speaker_matches`) and read in one precedence below them, first match
 * wins.
 */

/** `{ label: userId | null }`: null is "I looked, this is nobody here", which also silences a remembered match. */
export type SpeakerChoices = Record<string, string | null>;

/**
 * A voice this server numbered (`error.memo.speaker`, en and ru). "Speaker 1"
 * in one recording is not "Speaker 1" in the next, so such a label is never
 * remembered or guessed from a name.
 */
const NUMBERED_VOICE = /^(Speaker|Участник) \d+$/;
export const isNumberedVoice = (label: string): boolean => NUMBERED_VOICE.test(label);

/** The labels a transcript uses, in the order they first speak. */
export function speakerLabels(segments: readonly MemoSegment[]): string[] {
  return [...new Set(segments.flatMap((s) => (s.speaker ? [s.speaker] : [])))];
}

export function readChoices(value: unknown): SpeakerChoices {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, v]) => v === null || typeof v === 'string'),
  ) as SpeakerChoices;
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

/** The two auto lines (`SPEAKER_AUTO_THRESHOLD`, `SPEAKER_AUTO_MARGIN`), passed in: the resolver stays pure. */
export interface SpeakerThresholds {
  /** The cosine a `voice` row must reach to become `auto`. */
  auto: number;
  /** The lead it needs over the next distinct candidate; a row with no margin is never auto. */
  margin: number;
}

/** The resource's stored roster, reduced to what the speaker guardrails decide on (#1576). */
export interface SpeakerRoster {
  /** The people the roster names — the count the disagreement rule compares labels against. */
  named: number;
  /** Folded names of the roster rows that are not workspace members. */
  guests: readonly string[];
}

/**
 * `participants` as the guardrails read it (#1576, docs/features/89 § Matches):
 * how many people the roster names, and which of them are guests.
 *
 * Refuses rather than guesses, the shape both `parseParticipants` keep: a value
 * that is not an array, or an entry without a non-empty `name`, is an empty
 * roster — silence, never a partial list. `external` is derived on read, so a
 * row whose `userId` is absent, empty or no longer a member of the workspace is
 * a guest here exactly as it is in `readParticipants`; `source`, `trackKey` and
 * `email` decide neither rule and are ignored.
 */
export function speakerRoster(value: unknown, members: ReadonlyMap<string, string>): SpeakerRoster {
  if (!Array.isArray(value)) return { named: 0, guests: [] };
  const guests = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { named: 0, guests: [] };
    const { name, userId } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim()) return { named: 0, guests: [] };
    const isMember = typeof userId === 'string' && userId !== '' && members.has(userId);
    if (!isMember) guests.add(foldName(name));
  }
  return { named: value.length, guests: [...guests] };
}

export interface SpeakerInput {
  labels: readonly string[];
  /** This resource's own choices. */
  chosen: SpeakerChoices;
  /** The user's earlier memos in the same project, newest first. */
  earlier: readonly SpeakerChoices[];
  /** Who may be matched at all: the workspace's members, by id. */
  members: ReadonlyMap<string, string>;
  /** Triage's guesses from what was said, `{ label: userId }`: only ever a suggestion. */
  guessed?: Readonly<Record<string, string>>;
  /** This resource's stored machine answers; the first row of each kind per label is read. */
  matches?: readonly SpeakerMatch[];
  /**
   * The resource's roster, read by `speakerRoster` (#1576). Optional because a
   * resource without one is no statement: absent and empty both suppress
   * nothing, so a memo or note that names nobody keeps today's answers.
   */
  roster?: SpeakerRoster;
  /**
   * The two auto lines, read from env by the caller. Required: a resolver that
   * defaulted them would turn auto on or off by accident, and `1.0`/`1.0`
   * (auto off) is the schema's default, not this function's.
   */
  thresholds: SpeakerThresholds;
}

/**
 * Each label with who it is, first match wins: the uploader's `confirmed`
 * choice (a `null` choice is "not them" and silences every machine row), a
 * `remembered` answer from the newest earlier memo that names the label, an
 * exact machine row (`track`/`metadata`, both read as `metadata`), then a
 * `voice` row above both auto lines. Below a line the voice row only fills
 * `suggestedUserId` — the question phase 4 shows — and never a `userId`. A
 * numbered voice is never remembered or guessed from its own name; every rung
 * passes through `member`, so a person who left is dropped on read.
 *
 * Two roster guardrails (#1576) sit below the human and exact rungs: a label
 * the roster names as a guest is never `auto` and gets no suggestion at all —
 * the roster already says who it is — and a recording whose distinct labels
 * outnumber its named roster by more than one suppresses `auto` for every label
 * while suggestions stay. An absent or empty roster is no statement and
 * suppresses nothing; `confirmed`, `remembered` and `metadata` keep their
 * precedence in either case.
 */
export function resolveSpeakers(input: SpeakerInput): MemoSpeaker[] {
  const member = (id: string | null | undefined) => (id && input.members.has(id) ? id : null);
  const { exact, voice } = indexMatches(input.matches ?? []);
  const guests = new Set(input.roster?.guests ?? []);
  // One extra label is normal (an unnamed speaker); two or more means the
  // diarizer and the roster are describing different meetings. Only a roster
  // that names someone can disagree.
  const named = input.roster?.named ?? 0;
  const disagree = !!input.roster && named > 0 && new Set(input.labels).size > named + 1;
  return input.labels.map((label) => {
    if (label in input.chosen) return { label, userId: member(input.chosen[label]), source: 'confirmed', suggestedUserId: null };
    const numbered = isNumberedVoice(label);
    // A numbered voice is never remembered or read as a name.
    if (!numbered) {
      const before = input.earlier.find((choices) => label in choices);
      const remembered = member(before?.[label]);
      if (remembered) return { label, userId: remembered, source: 'remembered', suggestedUserId: null };
    }
    const exactMatch = exact.get(label);
    if (exactMatch && member(exactMatch.userId)) return { label, userId: exactMatch.userId, source: 'metadata', suggestedUserId: null };
    const guest = guests.has(foldName(label));
    const voiceMatch = voice.get(label);
    if (voiceMatch) {
      const userId = member(voiceMatch.userId);
      if (userId) {
        // A guest is named by the roster already: never auto, and never a question.
        if (guest) return { label, userId: null, source: null, suggestedUserId: null };
        // Both lines, measured, and no disagreement: a null confidence or margin is never an answer.
        const clears =
          !disagree &&
          voiceMatch.confidence !== null &&
          voiceMatch.confidence >= input.thresholds.auto &&
          voiceMatch.margin !== null &&
          voiceMatch.margin >= input.thresholds.margin;
        // Below a line the stored row is only a question, never a userId.
        return { label, userId: clears ? userId : null, source: clears ? 'auto' : null, suggestedUserId: clears ? null : userId };
      }
    }
    // A guest gets no suggestion: the roster's own row is the name a reader shows.
    if (guest) return { label, userId: null, source: null, suggestedUserId: null };
    // No member-valid voice row: the label's own name (never for a numbered
    // voice) first, then what triage heard.
    const guessed = member(input.guessed?.[label]);
    return { label, userId: null, source: null, suggestedUserId: (numbered ? null : byName(label, input.members)) ?? guessed };
  });
}

/**
 * The stored rows as two indexes by label. `track` beats `metadata` for one
 * label — the manifest said who spoke, a name is a reading — and the first row
 * of a kind wins, so a re-run's duplicates cannot change the answer.
 */
function indexMatches(matches: readonly SpeakerMatch[]): {
  exact: Map<string, SpeakerMatch>;
  voice: Map<string, SpeakerMatch>;
} {
  const exact = new Map<string, SpeakerMatch>();
  const voice = new Map<string, SpeakerMatch>();
  for (const match of matches) {
    if (match.evidence === 'voice') {
      if (!voice.has(match.label)) voice.set(match.label, match);
      continue;
    }
    const seen = exact.get(match.label);
    if (!seen || (seen.evidence === 'metadata' && match.evidence === 'track')) exact.set(match.label, match);
  }
  return { exact, voice };
}

/** One member whose name is the label, or whose first name is and nobody else's: an ambiguous name suggests nobody. */
function byName(label: string, members: ReadonlyMap<string, string>): string | null {
  const wanted = foldName(label);
  if (!wanted) return null;
  const hits = (test: (name: string) => boolean) => [...members].filter(([, name]) => test(foldName(name))).map(([id]) => id);
  const exact = hits((name) => name === wanted);
  if (exact.length === 1) return exact[0]!;
  const first = hits((name) => name.split(' ')[0] === wanted);
  return first.length === 1 ? first[0]! : null;
}

/** What the secretary is told: only matches that hold, as names. */
export function identifiedSpeakers(speakers: readonly MemoSpeaker[], members: ReadonlyMap<string, string>): Array<{ label: string; name: string }> {
  return speakers.flatMap((s) => (s.userId && members.has(s.userId) ? [{ label: s.label, name: members.get(s.userId)!.slice(0, 80) }] : []));
}

/**
 * The workspace's members as `userId -> displayName` (#1416), the one map the
 * memo read, a Plaud import, a roster write, the tracks worker and the note
 * read resolve a name against — so a match and a suggestion can never mean
 * different people. Two reads, capped at the 2000 rows the speaker read has
 * always used.
 */
export async function memberNames(
  prisma: {
    workspaceMember: { findMany(args: object): Promise<Array<{ userId: string }>> };
    user: { findMany(args: object): Promise<Array<{ id: string; displayName: string }>> };
  },
  workspaceId: string,
): Promise<Map<string, string>> {
  const rows = await prisma.workspaceMember.findMany({ where: { workspaceId }, select: { userId: true }, take: 2000 });
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, displayName: true } });
  return new Map(users.map((u) => [u.id, u.displayName]));
}
