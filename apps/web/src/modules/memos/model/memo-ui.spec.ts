import { describe, expect, it } from 'vitest'
import { memoClock } from '@knowledge/contracts'
import { enrollPromptFor, isMemoInFlight } from './memo-ui'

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

describe('enrollPromptFor (#1571)', () => {
  const notEnrolled = { enrolled: false }
  const enrolled = { enrolled: true }

  it('offers the link on the viewer’s own resolved or suggested row while they are not enrolled', () => {
    expect(enrollPromptFor('u1', { userId: 'u1', suggestedUserId: null }, notEnrolled)).toBe(true)
    expect(enrollPromptFor('u1', { userId: null, suggestedUserId: 'u1' }, notEnrolled)).toBe(true)
  })

  it('offers nothing once the viewer is enrolled', () => {
    expect(enrollPromptFor('u1', { userId: 'u1', suggestedUserId: null }, enrolled)).toBe(false)
    expect(enrollPromptFor('u1', { userId: null, suggestedUserId: 'u1' }, enrolled)).toBe(false)
  })

  it('offers nothing for another member, a guest, an absent viewer or an unread profile', () => {
    expect(enrollPromptFor('u1', { userId: 'u2', suggestedUserId: null }, notEnrolled)).toBe(false)
    expect(enrollPromptFor('u1', { userId: null, suggestedUserId: 'u2' }, notEnrolled)).toBe(false)
    // A guest row names nobody.
    expect(enrollPromptFor('u1', { userId: null, suggestedUserId: null }, notEnrolled)).toBe(false)
    // `/v1/me` not loaded yet.
    expect(enrollPromptFor(undefined, { userId: 'u1', suggestedUserId: null }, notEnrolled)).toBe(false)
    // The feature off (404), a failed read, or the first render.
    expect(enrollPromptFor('u1', { userId: 'u1', suggestedUserId: null }, undefined)).toBe(false)
  })
})
