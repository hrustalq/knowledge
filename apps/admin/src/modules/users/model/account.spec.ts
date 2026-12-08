import { describe, expect, it } from 'vitest'
import type { UserSummary } from '@knowledge/contracts'
import { accountBadges, credentialKeys } from './account'

const user = (over: Partial<UserSummary> = {}): UserSummary => ({
  userId: 'user-1',
  email: 'user@example.com',
  displayName: 'User',
  avatarUrl: null,
  isAdmin: false,
  disabled: false,
  hasPassword: false,
  emailVerified: true,
  hasApiKey: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSignInAt: null,
  memberships: [],
  ...over,
})

describe('accountBadges', () => {
  it('keeps badge precedence and excludes active from admin or disabled accounts', () => {
    expect(accountBadges(user({ isAdmin: true, disabled: true, emailVerified: false }))).toEqual([
      { key: 'platformAdmin', variant: 'default' },
      { key: 'disabled', variant: 'destructive' },
      { key: 'unverified', variant: 'secondary' },
    ])
    expect(accountBadges(user({ emailVerified: false }))).toEqual([
      { key: 'unverified', variant: 'secondary' },
      { key: 'active', variant: 'outline' },
    ])
    expect(accountBadges(user())).toEqual([{ key: 'active', variant: 'outline' }])
  })
})

describe('credentialKeys', () => {
  it('lists password before API key and supports either or neither', () => {
    expect(credentialKeys(user())).toEqual([])
    expect(credentialKeys(user({ hasPassword: true }))).toEqual(['password'])
    expect(credentialKeys(user({ hasApiKey: true }))).toEqual(['apiKey'])
    expect(credentialKeys(user({ hasPassword: true, hasApiKey: true }))).toEqual(['password', 'apiKey'])
  })
})
