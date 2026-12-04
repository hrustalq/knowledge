import { describe, expect, it } from 'vitest'
import { speakerChip } from './speaker-chip'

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
