import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The personal connection rows' model (#1494, #1595, docs/features/88
 * § Ingestion): the two adapters' routes and the state machine the card draws.
 *
 * The rows are this file's whole subject, so each transition is pinned where it
 * can be — `apps/web`'s vitest has no Vue plugin and no DOM, which is why the
 * model carries every rule and the component only calls it.
 *
 * The return path the authorize read asks for is pinned as a literal, not as
 * the shared constant: it is the wire contract the API signs into the OAuth
 * state, and a constant asserted against itself would pass over a wrong value.
 */
vi.mock('@/shared/api/client', () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
const { api } = await import('@/shared/api/client')
const get = vi.mocked(api.get)
const post = vi.mocked(api.post)
const remove = vi.mocked(api.delete)

const {
  applyCheck,
  applyDisconnect,
  applyStatus,
  beginConnect,
  beginTest,
  connectFailed,
  disconnectFailed,
  providerAdapter,
  providerQuery,
  stepFromStatus,
} = await import('./notes-providers')

const CONNECTED = { available: true, connected: true, accountLabel: 'owner@example.test', expiresAt: null }
const DISCONNECTED = { available: true, connected: false, accountLabel: null, expiresAt: null }

// Each case asserts on the calls it made, so no case inherits the one before it.
beforeEach(() => {
  get.mockReset()
  post.mockReset()
  remove.mockReset()
})

describe('the two adapters', () => {
  it('calls Zoom’s own session routes and answers what they answer', async () => {
    const zoom = providerAdapter('zoom')
    get.mockResolvedValueOnce(CONNECTED).mockResolvedValueOnce({ url: 'https://zoom.us/oauth/authorize?x=1' })
    post.mockResolvedValueOnce({ ok: true, accountLabel: 'owner@example.test', message: null })
    remove.mockResolvedValueOnce(undefined)

    expect(zoom.id).toBe('zoom')
    expect(zoom.label).toBe('notes.providers.zoom')
    expect(await zoom.status()).toEqual(CONNECTED)
    expect(await zoom.authorize()).toBe('https://zoom.us/oauth/authorize?x=1')
    expect(await zoom.check()).toEqual({ ok: true, accountLabel: 'owner@example.test', message: null })
    await zoom.disconnect()

    expect(get.mock.calls.map((call) => call[0])).toEqual(['/v1/zoom', '/v1/zoom/authorize'])
    // The authorize read signs the Connections tab as the return path (#1595):
    // without it the API's own fallback is `/notes`, a page with no card.
    expect(get.mock.calls[1]?.[1]).toEqual({ query: { returnTo: '/settings/connectors?tab=connections' } })
    expect(post.mock.calls.map((call) => call[0])).toEqual(['/v1/zoom/check'])
    expect(remove.mock.calls.map((call) => call[0])).toEqual(['/v1/zoom'])
  })

  it('calls Slack’s routes, not Zoom’s — the twin is a second adapter, not a copy', async () => {
    const slack = providerAdapter('slack')
    get.mockResolvedValueOnce(DISCONNECTED).mockResolvedValueOnce({ url: null })
    post.mockResolvedValueOnce({ ok: false, accountLabel: null, message: 'nope' })
    remove.mockResolvedValueOnce(undefined)

    expect(slack.id).toBe('slack')
    expect(slack.label).toBe('notes.providers.slack')
    expect(await slack.status()).toEqual(DISCONNECTED)
    // A deployment with no Slack app answers no URL; the card draws that as a
    // failed connect rather than opening a tab on nothing.
    expect(await slack.authorize()).toBeNull()
    expect(await slack.check()).toEqual({ ok: false, accountLabel: null, message: 'nope' })
    await slack.disconnect()

    expect(get.mock.calls.map((call) => call[0])).toEqual(['/v1/slack', '/v1/slack/authorize'])
    expect(get.mock.calls[1]?.[1]).toEqual({ query: { returnTo: '/settings/connectors?tab=connections' } })
    expect(post.mock.calls.map((call) => call[0])).toEqual(['/v1/slack/check'])
    expect(remove.mock.calls.map((call) => call[0])).toEqual(['/v1/slack'])
  })

  it('keys the page’s read by the route, in the shape the app’s query helper builds', () => {
    const zoom = providerAdapter('zoom')
    expect(providerQuery(zoom).queryKey).toEqual(['/v1/zoom', null, null])
    expect(providerQuery(providerAdapter('slack')).queryKey).toEqual(['/v1/slack', null, null])
  })
})

describe('the row’s state machine', () => {
  it('starts idle without a grant, and connected when the status read names one', () => {
    expect(stepFromStatus(undefined)).toEqual({ state: 'idle', granted: false, accountLabel: null, message: null })
    expect(stepFromStatus(DISCONNECTED)).toEqual({ state: 'idle', granted: false, accountLabel: null, message: null })
    expect(stepFromStatus(CONNECTED)).toEqual({
      state: 'connected',
      granted: true,
      accountLabel: 'owner@example.test',
      message: null,
    })
    // A deployment with no app never reaches this function with a grant: the
    // page and the card both check `available`, and the browser gate proves a
    // non-configured provider renders nothing (`notes-providers.spec.ts`, the
    // two cases at the end). Asserting it here would be a tautology — the row
    // only reads `connected`, and `available: false` already means no row.
  })

  it('goes idle → connecting → connected on a connect, and keeps the grant the whole way', () => {
    const idle = stepFromStatus(DISCONNECTED)
    const connecting = beginConnect(idle)
    expect(connecting.state).toBe('connecting')
    expect(connecting.granted).toBe(false)

    const connected = applyStatus(connecting, { ...CONNECTED, accountLabel: 'rec@example.test' })
    expect(connected).toEqual({
      state: 'connected',
      granted: true,
      accountLabel: 'rec@example.test',
      message: null,
    })
  })

  it('keeps a grant through a reconnect — the old row is live until the new one lands', () => {
    const connected = stepFromStatus(CONNECTED)
    const reconnecting = beginConnect(connected)
    expect(reconnecting.state).toBe('connecting')
    expect(reconnecting.granted).toBe(true)
    expect(reconnecting.accountLabel).toBe('owner@example.test')
  })

  it('answers a connect that never started with the caller’s sentence', () => {
    const failed = connectFailed('The connection could not be started. Try again.')
    expect(failed).toEqual({
      state: 'error',
      granted: false,
      accountLabel: null,
      message: 'The connection could not be started. Try again.',
    })
  })

  it('lands back on idle when the person returns and no grant did', () => {
    const waiting = beginConnect(stepFromStatus(DISCONNECTED))
    expect(applyStatus(waiting, DISCONNECTED).state).toBe('idle')
  })

  it('does not flap: a stale read never drops a connected row, and two reads settle once', () => {
    const connected = stepFromStatus(CONNECTED)
    // One read that says otherwise (a cache that has not seen the grant yet) is
    // not a disconnect: only the person's Disconnect is.
    expect(applyStatus(connected, DISCONNECTED)).toEqual(connected)

    // Two rapid re-reads of a row waiting for its tab land in one place, and the
    // second does not move it again.
    const first = applyStatus(beginConnect(stepFromStatus(DISCONNECTED)), DISCONNECTED)
    expect(first.state).toBe('idle')
    expect(applyStatus(first, DISCONNECTED)).toEqual(first)

    // And a running check owns the row: a status read that arrives while it runs
    // does not overwrite the answer the check is about to give.
    const testing = beginTest(connected)
    expect(applyStatus(testing, DISCONNECTED)).toEqual(testing)
  })

  it('test success takes the account’s own name', () => {
    const checked = applyCheck(beginTest(stepFromStatus(CONNECTED)), {
      ok: true,
      accountLabel: 'renamed@example.test',
      message: null,
    })
    expect(checked).toEqual({
      state: 'connected',
      granted: true,
      accountLabel: 'renamed@example.test',
      message: null,
    })

    // An answer with no label keeps the one the row had rather than blanking it.
    const kept = applyCheck(beginTest(stepFromStatus(CONNECTED)), { ok: true, accountLabel: null, message: null })
    expect(kept.accountLabel).toBe('owner@example.test')
  })

  it('test ok: false shows the message and stays connected — a grant that cannot be read is not a disconnect', () => {
    const failed = applyCheck(beginTest(stepFromStatus(CONNECTED)), {
      ok: false,
      accountLabel: null,
      message: 'The Zoom account could not be read. Reconnect it in Settings.',
    })
    expect(failed).toEqual({
      state: 'connected',
      granted: true,
      accountLabel: 'owner@example.test',
      message: 'The Zoom account could not be read. Reconnect it in Settings.',
    })

    // The rule is the grant's, not the state's: a refusal on a connected row
    // outside a test round keeps `connected` too, because the row still exists.
    expect(applyCheck(stepFromStatus(CONNECTED), { ok: false, accountLabel: null, message: 'nope' }).state).toBe('connected')
  })

  it('a test on a row with no grant falls to error rather than claiming one', () => {
    const failed = applyCheck(stepFromStatus(DISCONNECTED), { ok: false, accountLabel: null, message: 'nope' })
    expect(failed.state).toBe('error')
    expect(failed.granted).toBe(false)
    expect(failed.message).toBe('nope')
  })

  it('disconnect flips the row to idle, and a later read that names a grant is honoured', () => {
    const after = applyDisconnect()
    expect(after).toEqual({ state: 'idle', granted: false, accountLabel: null, message: null })
    // A read that says the grant is back is not a resurrection to hide: the API
    // answered it, and the row follows the API rather than its own memory.
    expect(applyStatus(after, CONNECTED).state).toBe('connected')
  })

  it('a refused delete keeps the grant and only changes the line', () => {
    const connected = stepFromStatus(CONNECTED)
    const refused = disconnectFailed(connected, 'The account could not be disconnected: 500')
    expect(refused).toEqual({
      state: 'connected',
      granted: true,
      accountLabel: 'owner@example.test',
      message: 'The account could not be disconnected: 500',
    })
  })
})
