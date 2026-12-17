import { describe, expect, it } from 'vitest'
import { cliCallbackOf, sendKeyToCli } from './cli-handshake'

describe('cli handshake', () => {
  it('accepts a loopback callback and normalises it', () => {
    expect(cliCallbackOf({ cli_callback: 'http://127.0.0.1:43127/callback' })).toBe('http://127.0.0.1:43127/callback')
    expect(cliCallbackOf({ cli_callback: 'http://localhost:8080/callback' })).toBe('http://localhost:8080/callback')
    expect(cliCallbackOf({ cli_callback: 'http://[::1]:8080/callback' })).toBe('http://[::1]:8080/callback')
  })

  it('refuses anything that is not a loopback callback', () => {
    expect(cliCallbackOf({})).toBeNull()
    expect(cliCallbackOf({ cli_callback: 42 })).toBeNull()
    expect(cliCallbackOf({ cli_callback: ['http://127.0.0.1:1/callback'] })).toBeNull()
    expect(cliCallbackOf({ cli_callback: 'https://127.0.0.1:1/callback' })).toBeNull()
    expect(cliCallbackOf({ cli_callback: 'http://evil.test/callback' })).toBeNull()
    expect(cliCallbackOf({ cli_callback: 'http://127.0.0.1:1/other' })).toBeNull()
    expect(cliCallbackOf({ cli_callback: 'http://user:pass@127.0.0.1:1/callback' })).toBeNull()
    expect(cliCallbackOf({ cli_callback: `http://127.0.0.1:1/callback?${'x'.repeat(300)}` })).toBeNull()
  })

  it('posts the key and reports whether the CLI received it', async () => {
    const seen: { url: string; init: RequestInit }[] = []
    const ok = await sendKeyToCli('http://127.0.0.1:1/callback', 'kn_abc', (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response('ok')
    }) as unknown as typeof fetch)
    expect(ok).toBe(true)
    expect(seen[0]!.url).toBe('http://127.0.0.1:1/callback')
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ apiKey: 'kn_abc' })
    expect(seen[0]!.init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' })

    const failed = await sendKeyToCli('http://127.0.0.1:1/callback', 'kn_abc', (async () => {
      throw new Error('refused')
    }) as unknown as typeof fetch)
    expect(failed).toBe(false)
  })
})
