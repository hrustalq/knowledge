import { OAUTH_OUTCOMES, type OauthOutcome } from '@knowledge/contracts'

/**
 * Providers whose callback lands on /oauth/:provider (#564), by display name.
 * `zoom` and `slack` are the notes grants (#1490, #1493): a person's own
 * sign-in, never a workspace connection — the rows live in the Connections tab
 * now (#1595).
 */
const PROVIDERS: Record<string, string> = { github: 'GitHub', figma: 'Figma', plaud: 'Plaud', zoom: 'Zoom', slack: 'Slack' }

/** The two providers whose rows a person connects on the Connections tab. */
const NOTES_PROVIDERS = new Set(['zoom', 'slack'])

/** The settings page the connector accounts — and the personal recording apps — are managed on. */
const CONNECTORS_PAGE = '/settings/connectors'

/**
 * Where a notes grant's round trip comes back to (#1595): the Connections tab,
 * the only surface that draws the Zoom and Slack rows. The provider adapter
 * sends this as the signed `returnTo`, and the landing falls back to it when a
 * callback carried no path — one spelling of the path, so the row's authorize
 * read and the page it returns to cannot disagree.
 */
export const CONNECTIONS_TAB = `${CONNECTORS_PAGE}?tab=connections`

export interface OauthLanding {
  provider: 'github' | 'figma' | 'plaud' | 'zoom' | 'slack' | null
  /** The display name, for messages. */
  name: string
  outcome: OauthOutcome
  ok: boolean
  /** Where "Go back" leads: the signed return path, or the provider's own settings surface. */
  back: string
}

/**
 * Reads the landing's query. Anything unexpected reads as `error`, and a
 * return path is followed only when it is a same-origin path: the API signed
 * it, but the query is still text anyone can type.
 *
 * With no signed path, a notes grant lands on the Connections tab that draws
 * its row; every other provider lands on the connectors list.
 */
export function readOauthLanding(provider: unknown, outcome: unknown, returnTo: unknown): OauthLanding {
  const known = typeof provider === 'string' && provider in PROVIDERS ? (provider as 'github' | 'figma' | 'plaud' | 'zoom' | 'slack') : null
  const said = (OAUTH_OUTCOMES as readonly unknown[]).includes(outcome) ? (outcome as OauthOutcome) : 'error'
  const result = known ? said : 'error'
  const safe = typeof returnTo === 'string' && /^\/(?![/\\])/.test(returnTo)
  return {
    provider: known,
    name: known ? PROVIDERS[known] : '',
    outcome: result,
    ok: result === 'connected' || result === 'installed',
    back: safe ? returnTo : known && NOTES_PROVIDERS.has(known) ? CONNECTIONS_TAB : CONNECTORS_PAGE,
  }
}
