import type { Component } from 'vue'
import { CircleCheck, CircleDashed, CircleHelp, FileAudio, Loader2, Sparkles, TriangleAlert, Upload } from 'lucide-vue-next'
import type { MemoSpeaker, MemoStatus, SpeakerMatch, VoiceProfileState } from '@knowledge/contracts'

/**
 * Memos (#551): how a memo's status reads. Icon plus hue, never hue alone —
 * the `connector-ui.ts` shape. The lifecycle emerald/amber/red belong to
 * indexing (DESIGN.md), so in-flight work takes the primary ink and the end
 * states take the panel ramp.
 */
export const MEMO_STATUS_ICON: Record<MemoStatus, Component> = {
  pending: Upload,
  uploaded: CircleDashed,
  transcribing: Loader2,
  transcribed: FileAudio,
  review: CircleHelp,
  analysing: Sparkles,
  done: CircleCheck,
  failed: TriangleAlert,
}

export const MEMO_STATUS_CLASS: Record<MemoStatus, string> = {
  pending: 'text-muted-foreground',
  uploaded: 'text-muted-foreground',
  transcribing: 'text-primary',
  transcribed: 'text-primary',
  review: 'text-primary',
  analysing: 'text-primary',
  done: 'text-panel-tip-ink',
  failed: 'text-destructive',
}

/** Still moving: the list and the page poll while any memo is. One in `review` waits for its owner, not for a machine. */
export function isMemoInFlight(status: MemoStatus): boolean {
  return status !== 'done' && status !== 'failed' && status !== 'review'
}

/**
 * How a speaker's name was decided, as the rail's badge prints it (#1569).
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

/**
 * Whether the rail offers this person an enrollment link (#1571, docs/features/89
 * § Consent). The panel can only know the viewer's own profile: another
 * person's enrollment is deliberately unreadable (the admin answer is a count),
 * and a guest has no profile at all. An unknown state — the feature off, an
 * error, the first render — offers nothing.
 */
export function enrollPromptFor(
  meId: string | undefined,
  speaker: Pick<MemoSpeaker, 'userId' | 'suggestedUserId'>,
  profile: Pick<VoiceProfileState, 'enrolled'> | undefined,
): boolean {
  if (!meId || !profile || profile.enrolled) return false
  return speaker.userId === meId || speaker.suggestedUserId === meId
}
