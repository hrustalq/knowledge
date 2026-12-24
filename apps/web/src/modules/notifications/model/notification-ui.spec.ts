import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { NotificationEntry } from '@knowledge/contracts'
import en from '@/shared/i18n/messages/en.json'
import { notificationLink, notificationMessageKey } from './notification-ui'

/**
 * Every event phrase in the catalog is reachable through the key this module
 * builds. The phrases are flat dotted keys, so a key built with a bare dot
 * resolved none of them and every row printed its raw type.
 */
describe('notificationMessageKey', () => {
  const { t } = createI18n({ legacy: false, locale: 'en', missingWarn: false, messages: { en } }).global
  const entry = (type: string) => ({ type, reason: 'watching' }) as unknown as NotificationEntry

  it.each(Object.keys(en.notifications.event).filter((type) => type.includes('.')))('resolves %s', (type) => {
    const key = notificationMessageKey(entry(type))
    expect(t(key)).toBe(en.notifications.event[type as keyof typeof en.notifications.event])
  })
})

it('links an agent answer to the page discussion', () => {
  const entry = { type: 'document.comment.updated', documentId: 'doc', metadata: { threadId: 'discussion' } } as unknown as NotificationEntry
  expect(notificationLink(entry)).toBe('/documents/doc?thread=discussion')
  expect(notificationLink({ ...entry, metadata: {} })).toBe('/documents/doc')
})
