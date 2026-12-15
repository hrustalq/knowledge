// What both users pages read off an account: no component of its own, so it is
// a couple of functions here rather than an entity.
import type { UserSummary } from '@knowledge/contracts'

type AccountBadge = { key: string; variant: 'default' | 'destructive' | 'secondary' | 'outline' }

/** Status badges, in the order they read. */
export function accountBadges(user: UserSummary): AccountBadge[] {
  const badges: AccountBadge[] = []
  if (user.isAdmin) badges.push({ key: 'platformAdmin', variant: 'default' })
  if (user.disabled) badges.push({ key: 'disabled', variant: 'destructive' })
  if (!user.emailVerified) badges.push({ key: 'unverified', variant: 'secondary' })
  if (!user.disabled && !user.isAdmin) badges.push({ key: 'active', variant: 'outline' })
  return badges
}

/** How the person can sign in: password, API key, both or neither. */
export function credentialKeys(user: UserSummary): string[] {
  const keys: string[] = []
  if (user.hasPassword) keys.push('password')
  if (user.hasApiKey) keys.push('apiKey')
  return keys
}
