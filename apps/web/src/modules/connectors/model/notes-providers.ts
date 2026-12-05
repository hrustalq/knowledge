import type { NoteProviderCheckResponse, NoteSlackLinkResponse, NoteZoomLinkResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { CONNECTIONS_TAB } from './oauth-landing'

/**
 * The two personal connection rows on the Connections tab of
 * `/settings/connectors` (#1494, #1595, docs/features/88 § Ingestion): each
 * grant's calls and the state machine its card draws.
 *
 * Plain TypeScript on purpose — no `ref`, no `useQuery`, no Vue import — so
 * `notes-providers.spec.ts` runs under `apps/web`'s vitest with no Vue plugin.
 * The component owns the `ref`s and calls in here; every rule a reviewer would
 * otherwise have to re-derive from a template is a function below.
 *
 * **The card never renders a secret.** No token, no authorize URL and no
 * account id crosses this module's boundary: `status` answers the label,
 * `authorize` answers a URL the caller hands straight to the tab and never
 * stores, and `check` answers the label or one sentence.
 */

export type ProviderId = 'zoom' | 'slack'

/**
 * One provider's status read. The two contracts are the same shape on purpose
 * (`NoteSlackLinkResponse` says so), so both adapters answer this one.
 */
export type ProviderSnapshot = NoteZoomLinkResponse | NoteSlackLinkResponse

/**
 * What a row is doing right now. `granted` is separate because it answers a
 * different question — whether a grant exists — and the two disagree on
 * purpose: a reconnect keeps the grant while the state is `connecting`, and a
 * running test keeps it while the state is `testing`.
 */
export type ProviderState = 'idle' | 'connecting' | 'connected' | 'testing' | 'error'

export interface ProviderStep {
  state: ProviderState
  /** Whether the provider holds the person's grant — the pill, and what enables Disconnect. */
  granted: boolean
  /** The provider's own name for the account, when one is known. */
  accountLabel: string | null
  /** The one line under the row: a check's message, or the caller's sentence. */
  message: string | null
}

/** One provider, over the sessions routes 7.1–7.4 shipped. */
export interface ProviderAdapter {
  id: ProviderId
  /** The row's name as a message key (`notes.providers.<id>`); the card translates it. */
  label: string
  /** The status route, which is also the page's cache key — one read, one entry. */
  url: '/v1/zoom' | '/v1/slack'
  status(): Promise<ProviderSnapshot>
  /** The authorization URL, fetched at click time and never stored; null when the deployment has no app. */
  authorize(): Promise<string | null>
  check(): Promise<NoteProviderCheckResponse>
  disconnect(): Promise<void>
}

/** The two rows, in the order the card draws them, each naming its own copy. */
const PROVIDERS: Record<ProviderId, { label: string; url: '/v1/zoom' | '/v1/slack' }> = {
  zoom: { label: 'notes.providers.zoom', url: '/v1/zoom' },
  slack: { label: 'notes.providers.slack', url: '/v1/slack' },
}

/**
 * One provider's adapter. The route names are literals (`/v1/zoom`, `/v1/slack`)
 * rather than a template of `url`, so the generated client typechecks each call
 * against the operation it actually is.
 *
 * The authorize read names the return path it wants the API to sign: the
 * Connections tab that draws the row (#1595). Without it the API falls back to
 * `/notes`, a library page with no provider card on it.
 */
export function providerAdapter(id: ProviderId): ProviderAdapter {
  const { label, url } = PROVIDERS[id]
  if (id === 'zoom') {
    return {
      id,
      label,
      url,
      status: () => api.get('/v1/zoom'),
      authorize: async () => (await api.get('/v1/zoom/authorize', { query: { returnTo: CONNECTIONS_TAB } })).url,
      check: () => api.post('/v1/zoom/check'),
      disconnect: async () => {
        await api.delete('/v1/zoom')
      },
    }
  }
  return {
    id,
    label,
    url,
    status: () => api.get('/v1/slack'),
    authorize: async () => (await api.get('/v1/slack/authorize', { query: { returnTo: CONNECTIONS_TAB } })).url,
    check: () => api.post('/v1/slack/check'),
    disconnect: async () => {
      await api.delete('/v1/slack')
    },
  }
}

/**
 * The page's read of one provider, as `useQuery` takes it.
 *
 * The key is the route's url in the shape the app's `apiQueryOptions` builds
 * (`[url, path, query]`), so the adapter is the only reader of the route and an
 * invalidation by url prefix reaches the same cache entry as every other read.
 */
export function providerQuery(provider: ProviderAdapter) {
  return { queryKey: [provider.url, null, null] as const, queryFn: () => provider.status() }
}

/** Where a row starts: from the status read the page already holds, or idle while it is unknown. */
export function stepFromStatus(snapshot: ProviderSnapshot | null | undefined): ProviderStep {
  const granted = snapshot?.connected === true
  return { state: granted ? 'connected' : 'idle', granted, accountLabel: snapshot?.accountLabel ?? null, message: null }
}

/** A connect was asked for: the tab is opening, and a grant already there is still there. */
export function beginConnect(step: ProviderStep): ProviderStep {
  return { ...step, state: 'connecting', message: null }
}

/** The connect never started — the authorize read failed, or the deployment lost its app. */
export function connectFailed(message: string): ProviderStep {
  return { state: 'error', granted: false, accountLabel: null, message }
}

/**
 * The delete was refused. Nothing about the row moved: the grant is still the
 * person's, so the pill keeps it and only the line changes.
 */
export function disconnectFailed(step: ProviderStep, message: string): ProviderStep {
  return { ...step, message }
}

/**
 * What a fresh status read does to a row — the focus return after the tab, and
 * nothing else.
 *
 * An answer that names a grant moves the row to `connected` from anywhere but a
 * running check, which owns the row until it answers. An answer with no grant
 * leaves the row where it is, with two exceptions: a `connecting` row lands
 * `idle` (they came back and no grant did, so the button is theirs again), and
 * a row that had no grant stays `idle`. A `connected` row therefore never
 * flickers off on one stale read, and an `error` keeps its sentence until the
 * person acts on it.
 */
export function applyStatus(step: ProviderStep, snapshot: ProviderSnapshot | null | undefined): ProviderStep {
  if (step.state === 'testing') return step
  if (snapshot?.connected === true) {
    return { state: 'connected', granted: true, accountLabel: snapshot.accountLabel ?? step.accountLabel, message: null }
  }
  if (step.state === 'connecting') return { state: 'idle', granted: false, accountLabel: null, message: null }
  return step
}

/** A test was asked for: the pill keeps the grant it had. */
export function beginTest(step: ProviderStep): ProviderStep {
  return { ...step, state: 'testing', message: null }
}

/**
 * The check's answer.
 *
 * A success takes the account's own name. A refusal is **not** a disconnect:
 * whatever the state was doing, a row that holds a grant keeps `connected` and
 * shows the sentence, because only the person's Disconnect deletes the row. A
 * row with no grant behind it (a test nobody should have been offered) falls to
 * `error` instead of claiming one.
 */
export function applyCheck(step: ProviderStep, answer: NoteProviderCheckResponse): ProviderStep {
  if (answer.ok) {
    return { state: 'connected', granted: true, accountLabel: answer.accountLabel ?? step.accountLabel, message: null }
  }
  return {
    state: step.granted ? 'connected' : 'error',
    granted: step.granted,
    accountLabel: step.accountLabel,
    message: answer.message,
  }
}

/** The grant is gone: the row is disconnected without a reload, and no note was touched. */
export function applyDisconnect(): ProviderStep {
  return { state: 'idle', granted: false, accountLabel: null, message: null }
}
