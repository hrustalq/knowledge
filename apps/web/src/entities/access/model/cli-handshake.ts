/**
 * The browser half of `knowledge init --auth browser` (#1781): the CLI opens
 * this page with `?cli_callback=http://127.0.0.1:<port>/callback` and waits on
 * that loopback URL for the key the wizard minted.
 *
 * Only a loopback `http://…/callback` is ever posted to: a query string must
 * not be able to point the key at an arbitrary host. When the POST fails the
 * key stays on screen, which is exactly the paste fallback the CLI offers.
 */
export const CLI_CALLBACK_QUERY = 'cli_callback'

/** The loopback callback a `?cli_callback=` names, or null when it is not one. */
export function cliCallbackOf(query: Record<string, unknown>): string | null {
  const raw = query[CLI_CALLBACK_QUERY]
  if (typeof raw !== 'string' || raw.length > 200) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:') return null
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null
  if (url.username || url.password) return null
  if (url.pathname !== '/callback') return null
  return url.toString()
}

/** POST the freshly minted key to the CLI's loopback listener; false when it could not be delivered. */
export async function sendKeyToCli(callback: string, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(callback, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
      credentials: 'omit',
      redirect: 'error',
      mode: 'cors',
    })
    return res.ok
  } catch {
    return false
  }
}
