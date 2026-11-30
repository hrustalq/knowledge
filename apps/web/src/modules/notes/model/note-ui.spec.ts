import { describe, expect, it } from 'vitest'
import { NOTE_SOURCES, NOTE_STATUSES } from '@knowledge/contracts'
import {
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
})
