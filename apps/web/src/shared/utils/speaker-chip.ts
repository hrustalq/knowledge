import type { MemoSpeaker, SpeakerMatch } from '@knowledge/contracts'

/**
 * How a speaker's name was decided, as a panel's badge prints it (#1569).
 * `rejected` is the uploader's stored "not them" (#1571) — a statement, not an
 * unknown voice; `unknown`: no rung resolved the label.
 */
export type SpeakerChipSource = 'confirmed' | 'remembered' | 'metadata' | 'auto' | 'suggested' | 'rejected' | 'unknown'

/** One speaker row's chip: who it is, whether that is still a question, and the score only a voice rung has. */
export interface SpeakerChip {
  /** The label’s fallback (`Speaker 3`) and the row’s accessible name. */
  label: string
  /** The resolved or suggested person’s name; null when nobody is known. */
  name: string | null
  /** A suggestion is a question: the page renders `name?`. */
  suggested: boolean
  source: SpeakerChipSource
  /** The cosine behind `auto`/`suggested`; null for every exact rung. */
  confidence: number | null
}

/**
 * One speaker row's chip (#1569, docs/features/89 § Matches): the person and
 * how the name was decided, or the label when nobody is known. Only `auto`
 * and a below-threshold `suggested` read a score; `confirmed`, `remembered`
 * and `metadata` are exact and show none, even beside a stale voice row.
 *
 * A `confirmed` row with no `userId` is the uploader's stored `null` choice
 * — "not them" (#1571). It reads as `rejected`, never as `unknown`: a label
 * the person answered is a statement, while `unknown` means no rung resolved
 * it at all.
 */
export function speakerChip(
  speaker: MemoSpeaker,
  match: Pick<SpeakerMatch, 'confidence'> | undefined,
  nameOf: (id: string) => string,
): SpeakerChip {
  if (speaker.userId) {
    const source = speaker.source ?? 'unknown'
    return {
      label: speaker.label,
      name: nameOf(speaker.userId),
      suggested: false,
      source,
      confidence: source === 'auto' ? (match?.confidence ?? null) : null,
    }
  }
  if (speaker.source === 'confirmed') {
    return { label: speaker.label, name: null, suggested: false, source: 'rejected', confidence: null }
  }
  if (speaker.suggestedUserId) {
    return {
      label: speaker.label,
      name: nameOf(speaker.suggestedUserId),
      suggested: true,
      source: 'suggested',
      confidence: match?.confidence ?? null,
    }
  }
  return { label: speaker.label, name: null, suggested: false, source: 'unknown', confidence: null }
}
