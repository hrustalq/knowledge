import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useTranscriptPlayback } from './use-transcript-playback'

/**
 * The playback composable (#1453), over a plain object cast to an
 * `HTMLAudioElement`: `apps/web`'s vitest has no DOM, so the fixture is the two
 * members the composable reads — `currentTime` and `play`.
 */
function fakeAudio(currentTime = 0) {
  return { currentTime, play: vi.fn().mockResolvedValue(undefined) } as unknown as HTMLAudioElement
}

const segments = [
  { i: 0, start: 0.4, end: 4 },
  { i: 1, start: 7.3, end: 12 },
  { i: 2, start: 61, end: 70 },
]

describe('useTranscriptPlayback', () => {
  it('seeks the player and starts it when asked', () => {
    const audio = fakeAudio()
    const { seek } = useTranscriptPlayback(segments, ref(audio))

    seek(7.3)

    expect(audio.currentTime).toBe(7.3)
    expect(audio.play).toHaveBeenCalledTimes(1)
  })

  it('seeks without playing when `play` is false — the `?t=` opening', () => {
    const audio = fakeAudio()
    const { seek } = useTranscriptPlayback(segments, ref(audio))

    seek(61, false)

    expect(audio.currentTime).toBe(61)
    expect(audio.play).not.toHaveBeenCalled()
  })

  it('is a no-op with no player mounted, so a chip can render before the audio', () => {
    const { seek, onTime } = useTranscriptPlayback(segments, ref(null))

    expect(() => seek(1)).not.toThrow()
    expect(() => onTime()).not.toThrow()
  })

  it('maps the playhead to the line, holding the last one through a pause', () => {
    const audio = fakeAudio(22)
    const { onTime, playing } = useTranscriptPlayback(segments, ref(audio))

    onTime()
    expect(playing.value).toBe(1)

    audio.currentTime = 8 * 60
    onTime()
    expect(playing.value).toBe(2)

    audio.currentTime = 0
    onTime()
    expect(playing.value).toBeNull()
  })

  it("answers a line's start, and zero for an id the transcript does not carry", () => {
    const { segmentStart } = useTranscriptPlayback(segments, ref(fakeAudio()))

    expect(segmentStart(1)).toBe(7.3)
    expect(segmentStart(99)).toBe(0)
  })

  it('maps a time on demand, as `segmentAt` would', () => {
    const { segmentIndexAt } = useTranscriptPlayback(segments, ref(fakeAudio()))

    expect(segmentIndexAt(0)).toBeNull()
    expect(segmentIndexAt(5)).toBe(0)
    expect(segmentIndexAt(3600)).toBe(2)
  })

  it('reads a getter, so the page may swap the transcript under it', () => {
    const first = ref(segments)
    const { segmentIndexAt, playing, onTime } = useTranscriptPlayback(() => first.value, ref(fakeAudio(8)))

    expect(segmentIndexAt(8)).toBe(1)
    first.value = [{ i: 7, start: 0, end: 30 }]
    onTime()
    expect(playing.value).toBe(7)
  })
})
