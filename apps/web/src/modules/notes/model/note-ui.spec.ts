import { describe, expect, it } from 'vitest'
import {
  NOTE_AUDIT_STATUSES,
  NOTE_FINDING_KINDS,
  NOTE_FINDING_STATES,
  NOTE_SOURCES,
  NOTE_STATUSES,
} from '@knowledge/contracts'
import {
  NOTE_AUDIT_STATUS_LABEL,
  NOTE_FINDING_KIND_LABEL,
  NOTE_FINDING_STATE_CLASS,
  NOTE_FINDING_STATE_LABEL,
  NOTE_SOURCE_LABEL,
  NOTE_STATUS_CLASS,
  NOTE_STATUS_ICON,
  NOTE_STATUS_LABEL,
  isNoteInFlight,
  isNoteUnfiled,
} from './note-ui'

/**
 * The notes model (#1452): the lifecycle as the list reads it, and the two
 * predicates its filters and rows rest on. Every map is checked value by value,
 * because a missing entry renders a raw key on screen and no gate fails.
 */
describe('note-ui', () => {
  it('polls only while a machine step is moving', () => {
    for (const status of NOTE_STATUSES) {
      const expected = status === 'transcribing' || status === 'indexing'
      expect(isNoteInFlight(status), status).toBe(expected)
    }
    // A draft waits for its owner's upload, not for a machine; a failed note
    // waits for a decision. Neither changes by being polled.
    expect(isNoteInFlight('draft')).toBe(false)
    expect(isNoteInFlight('failed')).toBe(false)
  })

  it('has an icon, a class and a label for every status', () => {
    for (const status of NOTE_STATUSES) {
      expect(NOTE_STATUS_ICON[status], `${status} icon`).toBeTruthy()
      expect(NOTE_STATUS_CLASS[status], `${status} class`).toBeTruthy()
      expect(NOTE_STATUS_LABEL[status], `${status} label`).toBe(`notes.status.${status}`)
    }
    // And nothing else: a status the set does not have is a stale map.
    expect(Object.keys(NOTE_STATUS_LABEL).sort()).toEqual([...NOTE_STATUSES].sort())
  })

  it('names every source the wire can carry', () => {
    for (const source of NOTE_SOURCES) {
      expect(NOTE_SOURCE_LABEL[source], `${source} label`).toBe(`notes.source.${source}`)
    }
    expect(Object.keys(NOTE_SOURCE_LABEL).sort()).toEqual([...NOTE_SOURCES].sort())
  })

  it('calls a note unfiled only when it is filed to no workspace', () => {
    // The API's own predicate is `workspaceId: null`; a note filed to a
    // workspace without a project is still filed.
    expect(isNoteUnfiled({ workspaceId: null })).toBe(true)
    expect(isNoteUnfiled({ workspaceId: 'w1' })).toBe(false)
  })

  /**
   * The detail's three vocabularies (#1453). A missing entry renders the raw key
   * on screen — a `withheld` finding would read "notes.findingState.withheld" —
   * and no gate would fail, so every value the wire can carry is checked, and
   * the map is checked for extras too.
   */
  it('names every audit state', () => {
    for (const status of NOTE_AUDIT_STATUSES) {
      expect(NOTE_AUDIT_STATUS_LABEL[status], `${status} label`).toBe(`notes.auditStatus.${status}`)
    }
    expect(Object.keys(NOTE_AUDIT_STATUS_LABEL).sort()).toEqual([...NOTE_AUDIT_STATUSES].sort())
  })

  it('names every finding kind', () => {
    const expected: Record<string, string> = {
      relevant: 'notes.findingKind.relevant',
      contradiction: 'notes.findingKind.contradiction',
      'stale-reference': 'notes.findingKind.staleReference',
      gap: 'notes.findingKind.gap',
      resource: 'notes.findingKind.resource',
    }
    for (const kind of NOTE_FINDING_KINDS) {
      expect(NOTE_FINDING_KIND_LABEL[kind], `${kind} label`).toBe(expected[kind])
    }
    expect(Object.keys(NOTE_FINDING_KIND_LABEL).sort()).toEqual([...NOTE_FINDING_KINDS].sort())
  })

  it('names and tints every finding state', () => {
    for (const state of NOTE_FINDING_STATES) {
      expect(NOTE_FINDING_STATE_LABEL[state], `${state} label`).toBe(`notes.findingState.${state}`)
      expect(NOTE_FINDING_STATE_CLASS[state], `${state} class`).toBeTruthy()
    }
    expect(Object.keys(NOTE_FINDING_STATE_LABEL).sort()).toEqual([...NOTE_FINDING_STATES].sort())
    expect(Object.keys(NOTE_FINDING_STATE_CLASS).sort()).toEqual([...NOTE_FINDING_STATES].sort())
  })
})
