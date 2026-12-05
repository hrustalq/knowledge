import { describe, expect, it } from 'vitest'
import { CONNECTIONS_TAB, readOauthLanding } from './oauth-landing'

describe('readOauthLanding (#564)', () => {
  it('reads a completed flow and keeps its signed return path', () => {
    expect(readOauthLanding('github', 'installed', '/projects/p1?tab=sources')).toEqual({
      provider: 'github',
      name: 'GitHub',
      outcome: 'installed',
      ok: true,
      back: '/projects/p1?tab=sources',
    })
  })

  it('reads a Zoom grant landing, which is a person’s own and not a workspace connection (#1490, #1595)', () => {
    expect(readOauthLanding('zoom', 'connected', CONNECTIONS_TAB)).toEqual({
      provider: 'zoom',
      name: 'Zoom',
      outcome: 'connected',
      ok: true,
      back: '/settings/connectors?tab=connections',
    })
  })

  it('reads a Slack grant landing, the person-level sign-in beside Zoom (#1493, #1595)', () => {
    expect(readOauthLanding('slack', 'connected', CONNECTIONS_TAB)).toEqual({
      provider: 'slack',
      name: 'Slack',
      outcome: 'connected',
      ok: true,
      back: '/settings/connectors?tab=connections',
    })
    // A failed connect lands on the same page and says why in words.
    expect(readOauthLanding('slack', 'auth-failed', CONNECTIONS_TAB)).toMatchObject({
      name: 'Slack',
      outcome: 'auth-failed',
      ok: false,
    })
  })

  it('sends a notes grant with no signed path back to the Connections tab, and every other provider to the list', () => {
    // A forged or expired state carries no `returnTo`: the notes rows are drawn
    // on the Connections tab now, and a connector account still belongs to the
    // list rather than to one tab of it.
    expect(readOauthLanding('zoom', 'error', undefined).back).toBe('/settings/connectors?tab=connections')
    expect(readOauthLanding('slack', 'error', null).back).toBe('/settings/connectors?tab=connections')
    expect(readOauthLanding('github', 'error', undefined).back).toBe('/settings/connectors')
    expect(readOauthLanding('figma', 'connected', '//evil.test/x').back).toBe('/settings/connectors')
  })

  it('reads anything unexpected as an error and never follows an off-site return path', () => {
    expect(readOauthLanding('figma', 'nonsense', '//evil.test/x')).toMatchObject({ outcome: 'error', ok: false, back: '/settings/connectors' })
    expect(readOauthLanding('figma', 'connected', '/\\evil.test')).toMatchObject({ ok: true, back: '/settings/connectors' })
    expect(readOauthLanding('gitlab', 'connected', '/x')).toMatchObject({ provider: null, outcome: 'error', ok: false })
    expect(readOauthLanding(undefined, undefined, undefined)).toMatchObject({ outcome: 'error', back: '/settings/connectors' })
  })
})
