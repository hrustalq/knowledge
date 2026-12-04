import { describe, expect, it } from 'vitest'
import { memoClock } from '@knowledge/contracts'
import { enrollPromptFor, isMemoInFlight, speakerChip } from './memo-ui'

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

describe('speakerChip (#1569)', () => {
  const nameOf = (id: string) => ({ u1: 'Anna Petrova', u2: 'Ivan Orlov' })[id] ?? id
  const speaker = (over: Record<string, unknown> = {}) =>
    ({ label: 'Speaker 3', userId: null, source: null, suggestedUserId: null, ...over }) as never

  it('shows an auto match with its cosine', () => {
    expect(speakerChip(speaker({ label: 'Anna', userId: 'u1', source: 'auto' }), { confidence: 0.91 }, nameOf)).toEqual({
      label: 'Anna',
      name: 'Anna Petrova',
      suggested: false,
      source: 'auto',
      confidence: 0.91,
    })
  })

  it('marks a below-threshold suggestion as a question, with its score', () => {
    expect(speakerChip(speaker({ label: 'Ivan', suggestedUserId: 'u2' }), { confidence: 0.72 }, nameOf)).toEqual({
      label: 'Ivan',
      name: 'Ivan Orlov',
      suggested: true,
      source: 'suggested',
      confidence: 0.72,
    })
  })

  it('shows no number on the exact rungs, even beside a stale voice row', () => {
    expect(speakerChip(speaker({ label: 'Anna', userId: 'u1', source: 'metadata' }), { confidence: 0.91 }, nameOf).confidence).toBeNull()
    expect(speakerChip(speaker({ label: 'Anna', userId: 'u1', source: 'confirmed' }), { confidence: 0.91 }, nameOf)).toEqual({
      label: 'Anna',
      name: 'Anna Petrova',
      suggested: false,
      source: 'confirmed',
      confidence: null,
    })
    // A `remembered` answer arrives with no match of its own; the stale voice
    // row passed in is not its score.
    expect(speakerChip(speaker({ label: 'Anna', userId: 'u1', source: 'remembered' }), { confidence: 0.88 }, nameOf).confidence).toBeNull()
  })

  it('falls back to the label when nobody is known', () => {
    expect(speakerChip(speaker(), undefined, nameOf)).toEqual({
      label: 'Speaker 3',
      name: null,
      suggested: false,
      source: 'unknown',
      confidence: null,
    })
  })

  it('reads a stored “not them” as rejected, never as an unknown voice (#1571)', () => {
    const chip = speakerChip(speaker({ label: 'Speaker 1', userId: null, source: 'confirmed' }), { confidence: 0.91 }, nameOf)
    expect(chip).toEqual({ label: 'Speaker 1', name: null, suggested: false, source: 'rejected', confidence: null })
    expect(chip.source).not.toBe('unknown')
    // The stale voice row passed in is not this label's score: the choice silenced it.
    expect(chip.confidence).toBeNull()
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
