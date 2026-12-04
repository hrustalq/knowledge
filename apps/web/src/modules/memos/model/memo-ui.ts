import type { Component } from 'vue'
import { CircleCheck, CircleDashed, CircleHelp, FileAudio, Loader2, Sparkles, TriangleAlert, Upload } from 'lucide-vue-next'
import type { MemoSpeaker, MemoStatus, VoiceProfileState } from '@knowledge/contracts'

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
