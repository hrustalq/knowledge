import { readCapped } from '../../common/read-capped.js';
import { safeFetch } from '../../common/safe-fetch.js';

/**
 * Slack's OAuth v2 and Web API surface for the notes adapter (#1493,
 * docs/features/88 § Ingestion).
 *
 * Fixed in code, so these are the operator's URLs and never a person's. The
 * client carries exactly the calls a per-person grant and one delivery need —
 * `authorizeUrl`, `exchange`, `refresh`, `userInfo`, `fileInfo` and `download`
 * — and deliberately no listing, pagination or history API: the delivery names
 * the file, and the module only fetches it bounded.
 *
 * Three facts the caller must not re-derive:
 *
 * - **The scopes are user scopes.** `files:read` and `users:read` go in
 *   `user_scope`, not `scope`: Slack reads `scope` as bot scopes, and an app
 *   with no bot user (this one has none) answers a bot scope request with an
 *   install flow that ends in a token nobody here can use. The answer to a
 *   user-scope flow is `authed_user.access_token` and no top-level
 *   `access_token`.
 * - **The token endpoint takes the client id and secret in the body**, Slack's
 *   own form, not HTTP Basic. There is no PKCE and no public-client variant, so
 *   nothing here has a code verifier.
 * - **`ok` is Slack's success flag.** Every method answers HTTP 200 with
 *   `{ ok: false, error }` on a refusal, so `res.ok` alone would read a refusal
 *   as a live grant.
 */

export const SLACK_OAUTH_ORIGIN = 'https://slack.com';
export const SLACK_API = 'https://slack.com/api';

const TIMEOUT_MS = 30_000;
/** A transcript is a file fetch, not a round trip: one wait's ceiling, shared by the grant and the door. */
export const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The user scopes the app must be configured with; named here so the doc and the code agree. */
export const SLACK_OAUTH_SCOPES = ['files:read', 'users:read'] as const;

/**
 * What `oauth.v2.access` answers. A user-scope flow carries the token under
 * `authed_user`; the top-level pair is read too, because Slack omits
 * `authed_user.access_token` on a bot-scope answer.
 */
export interface SlackTokenResponse {
  ok?: boolean;
  error?: string;
  access_token?: string;
  token_type?: string;
  /**
   * Only when the app turns token rotation on, which this repo does not. Slack
   * puts it at the top level of the answer; a user-token answer may carry it
   * under `authed_user`, so the grant reads both.
   */
  refresh_token?: string;
  /** Seconds; absent unless rotation is on. */
  expires_in?: number;
  scope?: string;
  team?: { id?: string; name?: string };
  authed_user?: { id?: string; access_token?: string; refresh_token?: string; scope?: string; token_type?: string };
}

/** What `users.info` answers, as far as the grant reads it. */
export interface SlackUser {
  ok?: boolean;
  user?: {
    id?: string;
    name?: string;
    real_name?: string;
    profile?: { real_name?: string; email?: string; display_name?: string };
  };
}

/** What `files.info` answers, as far as a delivery reads it. */
export interface SlackFile {
  ok?: boolean;
  file?: {
    id?: string;
    name?: string;
    title?: string;
    filetype?: string;
    mimetype?: string;
    /** Epoch seconds, when Slack shares the file. */
    timestamp?: number;
    /** The private download URL, fetched with the grant's bearer and never stored. */
    url_private_download?: string;
    /** The human-facing link; never stored either, and a leak sweep greps for it. */
    permalink?: string;
  };
}

/**
 * The URL the browser is sent to. `state` is already signed by the service —
 * this function never sees the key.
 */
export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    user_scope: SLACK_OAUTH_SCOPES.join(','),
    redirect_uri: redirectUri,
    state,
  });
  return `${SLACK_OAUTH_ORIGIN}/oauth/v2/authorize?${params.toString()}`;
}

/** Redeems the code. Null for a refusal or an unreachable Slack, never a throw: the caller is a redirect. */
export function exchange(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<SlackTokenResponse | null> {
  return postForm({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri });
}

/** Trades the refresh token for a new pair; only an app with rotation on ever has one. */
export function refresh(clientId: string, clientSecret: string, refreshToken: string): Promise<SlackTokenResponse | null> {
  return postForm({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken });
}

/** Who the access token belongs to. Null when Slack refuses it or answers something this version does not read. */
export async function userInfo(accessToken: string, userId: string): Promise<SlackUser | null> {
  const body = await get<SlackUser>(`${SLACK_API}/users.info?user=${encodeURIComponent(userId)}`, accessToken);
  return typeof body?.user?.id === 'string' ? body : null;
}

/** One file's metadata, its private download URL included. Null for a refusal, a missing file or an outage. */
export async function fileInfo(accessToken: string, fileId: string): Promise<SlackFile | null> {
  const body = await get<SlackFile>(`${SLACK_API}/files.info?file=${encodeURIComponent(fileId)}`, accessToken);
  return typeof body?.file?.id === 'string' ? body : null;
}

/**
 * The private download URL's bytes, fetched with `bearer` and bounded by
 * `maxBytes`.
 *
 * `safeFetch`, because the URL comes from Slack's answer rather than from us: a
 * file that named a private address must not turn this into a fetch of whatever
 * answers there. A `Content-Length` over the cap is refused before the body is
 * read, but only as a courtesy — the header is the sender's claim, and the real
 * bound is `readCapped`, where a body that keeps growing past `maxBytes` is the
 * same `overCap: true`.
 *
 * `bytes: null` for a non-2xx, an empty body or the cap; `status: 0` for an
 * unreachable or refused fetch — the shape Zoom's client answers with, so the
 * door tells a refused token (401) from an outage. The bearer never leaves this
 * module.
 */
export async function download(
  url: string,
  bearer: string,
  maxBytes: number,
): Promise<{ status: number; bytes: Uint8Array | null; overCap: boolean }> {
  try {
    const res = await safeFetch(url, {
      headers: { authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status, bytes: null, overCap: false };
    }
    if (Number(res.headers.get('content-length')) > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status, bytes: null, overCap: true };
    }
    const { bytes, whole } = await readCapped(res, maxBytes);
    if (!whole) return { status: res.status, bytes: null, overCap: true };
    if (bytes.byteLength === 0) return { status: res.status, bytes: null, overCap: false };
    return { status: res.status, bytes, overCap: false };
  } catch {
    return { status: 0, bytes: null, overCap: false };
  }
}

/** One Slack API call whose refusal is a body, not a status: `ok === true` is the only success. */
async function get<T extends { ok?: boolean }>(url: string, accessToken: string): Promise<T | null> {
  try {
    const res = await safeFetch(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as T;
    return body?.ok === true ? body : null;
  } catch {
    return null;
  }
}

/** The token exchange: a form body with the client's own proof in it, never Basic. */
async function postForm(form: Record<string, string>): Promise<SlackTokenResponse | null> {
  try {
    const res = await safeFetch(`${SLACK_API}/oauth.v2.access`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as SlackTokenResponse;
    return body?.ok === true ? body : null;
  } catch {
    return null;
  }
}
