import { describe, expect, it } from 'vitest'
import type { SessionRow } from './types'
import { describeUserAgent } from './user-agent'
import { SESSION_SEARCH_THRESHOLD, filterSessions, needsSessionSearch, sessionSearchText, type SessionLabelResolver } from './session-filter'

const session = (overrides: Partial<SessionRow> & Pick<SessionRow, 'id'>): SessionRow => ({
  authMethod: 'password',
  providerName: null,
  ip: null,
  userAgent: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: null,
  current: false,
  ...overrides,
})

const FIREFOX_MACOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0'
const CHROME_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const FIREFOX_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0'

/** The component's own labels: `describeUserAgent` spelled, then the `METHOD` map. */
const METHOD: Record<string, string> = {
  password: 'Password',
  oidc: 'Single sign-on (OIDC)',
  saml: 'Single sign-on (SAML)',
  ldap: 'Directory (LDAP)',
}
const labels: SessionLabelResolver = {
  device: (s) => {
    const d = describeUserAgent(s.userAgent)
    if (!d) return 'Unknown device'
    return d.os ? `${d.browser} on ${d.os}` : d.browser
  },
  method: (s) => METHOD[s.authMethod] ?? METHOD.password!,
}

const laptop = session({
  id: 'deadbeef-0000-4000-8000-000000000001',
  userAgent: FIREFOX_MACOS,
  authMethod: 'password',
  ip: '198.51.100.7',
  current: true,
})
const office = session({
  id: 'deadbeef-0000-4000-8000-000000000002',
  userAgent: CHROME_WINDOWS,
  authMethod: 'oidc',
  providerName: 'Okta',
  ip: '203.0.113.9',
  createdAt: '2026-02-02T00:00:00.000Z',
})
const phone = session({
  id: 'deadbeef-0000-4000-8000-000000000003',
  userAgent: SAFARI_IOS,
  authMethod: 'saml',
  providerName: 'Keycloak',
  ip: '192.0.2.44',
})
const vault = session({
  id: 'deadbeef-0000-4000-8000-000000000004',
  userAgent: null,
  authMethod: 'ldap',
  providerName: 'Corp AD',
})
const desk = session({
  id: 'deadbeef-0000-4000-8000-000000000005',
  userAgent: FIREFOX_WINDOWS,
  authMethod: 'oidc',
  providerName: 'Okta',
  ip: '203.0.113.30',
})
const all = [laptop, office, phone, vault, desk]
const search = (query: string) => filterSessions(all, query, labels).map((s) => s.id)

describe('active-session list search (#1601)', () => {
  it('renders the field only above the threshold of ten', () => {
    expect(SESSION_SEARCH_THRESHOLD).toBe(10)
    expect(needsSessionSearch(10)).toBe(false)
    expect(needsSessionSearch(11)).toBe(true)
  })

  it('honours a caller threshold, so a surface can opt out by raising it', () => {
    expect(needsSessionSearch(3, 2)).toBe(true)
    expect(needsSessionSearch(2, 2)).toBe(false)
    expect(needsSessionSearch(2, 100)).toBe(false)
  })

  it('finds every row whose device sentence names the browser, not just the first', () => {
    expect(search('firefox')).toEqual([laptop.id, desk.id])
    expect(search('safari')).toEqual([phone.id])
  })

  it('finds every row whose device sentence names the OS', () => {
    expect(search('windows')).toEqual([office.id, desk.id])
    expect(search('macos')).toEqual([laptop.id])
    expect(search('ios')).toEqual([phone.id])
  })

  it('finds a row by its unknown-device label when the user agent names nothing', () => {
    expect(search('unknown')).toEqual([vault.id])
  })

  it('finds every row by IP, sign-in method and provider name', () => {
    expect(search('203.0.113')).toEqual([office.id, desk.id])
    expect(search('192.0.2.44')).toEqual([phone.id])
    expect(search('oidc')).toEqual([office.id, desk.id])
    expect(search('ldap')).toEqual([vault.id])
    expect(search('okta')).toEqual([office.id, desk.id])
    expect(search('keycloak')).toEqual([phone.id])
  })

  it('ignores case and surrounding padding', () => {
    expect(search('  FIREFOX  ')).toEqual([laptop.id, desk.id])
    expect(search('  OKTA ')).toEqual([office.id, desk.id])
  })

  it('requires every word of a multi-word query to match the same row', () => {
    expect(search('firefox macos')).toEqual([laptop.id])
    expect(search('okta windows')).toEqual([office.id, desk.id])
    expect(search('firefox windows')).toEqual([desk.id])
    expect(search('firefox macos windows')).toEqual([])
  })

  it('does not search what the row never shows', () => {
    // The session id and the creation date are on the wire, not on the row.
    expect(search('deadbeef')).toEqual([])
    expect(search('2026')).toEqual([])
  })

  it('keeps the current session beside every other match', () => {
    expect(laptop.current).toBe(true)
    expect(search('firefox')).toEqual([laptop.id, desk.id])
    expect(search('windows')).not.toContain(laptop.id)
  })

  it('answers every row, in the given order, for a blank query', () => {
    expect(search('')).toEqual(all.map((s) => s.id))
    expect(search('   ')).toEqual(all.map((s) => s.id))
    expect(filterSessions(all, '', labels)).not.toBe(all)
  })

  it('answers nothing when no row matches', () => {
    expect(search('kubernetes')).toEqual([])
  })

  it('joins exactly the words the row displays', () => {
    expect(sessionSearchText(office, labels)).toBe('Chrome on Windows Single sign-on (OIDC) Okta 203.0.113.9')
    expect(sessionSearchText(vault, labels)).toBe('Unknown device Directory (LDAP) Corp AD ')
  })
})
