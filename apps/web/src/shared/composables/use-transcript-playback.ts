import { ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue'
import { segmentAt } from '../utils/segment-at'

/** The shape a line has to have: an `i` to answer, and the seconds it starts at. */
export interface PlaybackSegment {
  i: number
  start: number
  end: number
}

/**
 * Everything a transcript page needs to drive its inline `<audio>` (#1453,
 * shared by the memo detail and the note detail).
 *
 * `seek` no-ops on a player that is not mounted — the time chips render before
 * the element when a note has no recording — and swallows `play()`'s rejection
 * because a browser may refuse to start audio outside a gesture; the seek has
 * already happened, and an unhandled rejection would surface as a console error
 * for a press that did most of its job. `onTime` is the element's `timeupdate`
 * handler; `segmentIndexAt` answers the same mapping on demand, for an opening
 * instruction such as the memo's `?t=`.
 *
 * The segments are read through `toValue`, so a page may hand it a computed
 * that swaps when the route's id changes rather than a snapshot.
 */
export function useTranscriptPlayback(
  segments: MaybeRefOrGetter<ReadonlyArray<PlaybackSegment>>,
  player: Ref<HTMLAudioElement | null>,
): {
  playing: Ref<number | null>
  seek(seconds: number, play?: boolean): void
  onTime(): void
  segmentStart(i: number): number
  segmentIndexAt(seconds: number): number | null
} {
  /** The line under the playhead, or null before the first one. */
  const playing = ref<number | null>(null)

  function seek(seconds: number, play = true): void {
    const audio = player.value
    if (!audio) return
    audio.currentTime = seconds
    if (play) void audio.play().catch(() => undefined)
  }

  function onTime(): void {
    playing.value = segmentAt(toValue(segments), player.value?.currentTime ?? 0)
  }

  /** Where a line begins; an `i` the transcript does not carry starts at zero. */
  function segmentStart(i: number): number {
    return toValue(segments).find((s) => s.i === i)?.start ?? 0
  }

  function segmentIndexAt(seconds: number): number | null {
    return segmentAt(toValue(segments), seconds)
  }

  return { playing, seek, onTime, segmentStart, segmentIndexAt }
}
