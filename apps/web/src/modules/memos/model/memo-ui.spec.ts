import { describe, expect, it } from 'vitest'
import { memoClock } from '@knowledge/contracts'
import { isMemoInFlight } from './memo-ui'

describe('memo-ui', () => {
  it('polls only while a memo is still moving', () => {
    expect(['pending', 'uploaded', 'transcribing', 'transcribed', 'analysing'].every((s) => isMemoInFlight(s as never))).toBe(true)
    expect(isMemoInFlight('done')).toBe(false)
    expect(isMemoInFlight('failed')).toBe(false)
    expect(isMemoInFlight('review')).toBe(false)
  })

  it('spells a moment the way the merge request links do', () => {
    expect(memoClock(61.9)).toBe('1:01')
    expect(memoClock(3725)).toBe('1:02:05')
  })
})
