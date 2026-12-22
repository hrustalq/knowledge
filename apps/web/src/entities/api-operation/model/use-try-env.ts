import { onScopeDispose, reactive } from 'vue'
import { forgetLegacyTryStorage, onForgetSignedIn } from '@/shared/utils/signed-in-storage'

/** One operation's console values — what the code samples print and the console sends. */
export interface TryDraft {
  path: Record<string, string>
  query: Record<string, string>
  headers: Record<string, string>
  body: string | null
  contentType: string | null
}

/** How a request leaves: from this browser, or through the workspace's proxy. */
export type TryVia = 'browser' | 'proxy'

/** Owned by the selected operation panel, keyed by revision and operation row. */
export interface TryEnv {
  serverUrl: string | null
  via: TryVia
  token: string
  apiKey: string
  basicUser: string
  basicPassword: string
  /** Credentials the spec declares as ordinary parameters. */
  headers: Record<string, string>
  query: Record<string, string>
}

const emptyCredentials = () => ({ token: '', apiKey: '', basicUser: '', basicPassword: '', headers: {}, query: {} })

export function useTryEnv(): TryEnv {
  const env = reactive<TryEnv>({ serverUrl: null, via: 'browser', ...emptyCredentials() })
  if (!import.meta.env.SSR) {
    forgetLegacyTryStorage()
    const unsubscribe = onForgetSignedIn(() => forgetCredentials(env))
    onScopeDispose(() => {
      unsubscribe()
      forgetCredentials(env)
    })
  }
  return env
}

export function forgetCredentials(env: TryEnv): void {
  Object.assign(env, emptyCredentials())
}

/** The placeholder slots `@knowledge/contracts` samples name, filled from the env. */
export function credentialSlots(env: TryEnv): Record<string, string> {
  const basic = env.basicUser || env.basicPassword ? base64(`${env.basicUser}:${env.basicPassword}`) : ''
  return { TOKEN: env.token, API_KEY: env.apiKey, BASIC_CREDENTIALS: basic }
}

function base64(s: string): string {
  let bin = ''
  for (const byte of new TextEncoder().encode(s)) bin += String.fromCharCode(byte)
  return btoa(bin)
}
