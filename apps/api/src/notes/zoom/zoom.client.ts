import { readCapped } from '../../common/read-capped.js';
import { safeFetch } from '../../common/safe-fetch.js';

/**
 * Zoom's OAuth surface, plus the one recording fetch the event door needs
 * (#1490, #1492, docs/features/88 § Ingestion).
 *
 * Fixed in code, so these are the operator's URLs and never a person's. The
 * client carries the four calls the grant needs — `authorizeUrl`, `exchange`,
 * `refresh`, `me` — and `download`, which reads one recording file's bytes
 * under a caller-supplied cap. It is deliberately **not** a recordings API: no
 * listing, no pagination, no report. The delivery names the file and its URL,
 * and this module only fetches it bounded.
 *
 * Two facts 7.2 must not re-derive:
 *
 * - **The authorize URL carries no `scope`.** Zoom reads the user-level scopes
 *   from the Marketplace app's configuration (`recording:read`, `user:read`),
 *   so a `scope` parameter here would be ignored at best and a mismatch at
 *   worst. The app is the registration; this is only the redirect.
 * - **Zoom is a confidential client.** The token endpoint authenticates with
 *   HTTP Basic over `client_id:client_secret` and a form body; there is no PKCE
 *   and no public-client variant, so nothing here has a code verifier.
 */

export const ZOOM_OAUTH_ORIGIN = 'https://zoom.us';
export const ZOOM_API = 'https://api.zoom.us/v2';

const TIMEOUT_MS = 30_000;
/** A recording is a file fetch, not a round trip: one wait's ceiling, shared by the client's download and the door's transcript read. */
export const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The pair the Marketplace app must be configured with; named here so the doc and the code agree. */
export const ZOOM_OAUTH_SCOPES = ['recording:read', 'user:read'] as const;

/** What Zoom's token endpoint answers: an hour's access token and a rotated refresh token. */
export interface ZoomTokenResponse {
  access_token?: string;
  token_type?: string;
  /** Long-lived, and replaced on every refresh. */
  refresh_token?: string;
  /** Seconds. About an hour for an access token. */
  expires_in?: number;
  scope?: string;
}

/** What `GET /v2/users/me` answers, as far as the grant reads it. */
export interface ZoomUser {
  id?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
}

/**
 * The URL the browser is sent to. `state` is already signed by the service —
 * this function never sees the key.
 */
export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state });
  return `${ZOOM_OAUTH_ORIGIN}/oauth/authorize?${params.toString()}`;
}

/** Redeems the code. Null for a refusal or an unreachable Zoom, never a throw: the caller is a redirect. */
export function exchange(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<ZoomTokenResponse | null> {
  return postToken(clientId, clientSecret, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
}

/** Trades the refresh token for a new pair. Zoom rotates the refresh token, so the answer's one replaces the stored one. */
export function refresh(clientId: string, clientSecret: string, refreshToken: string): Promise<ZoomTokenResponse | null> {
  return postToken(clientId, clientSecret, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

/** Who the access token belongs to. Null when Zoom refuses it or answers something this version does not read. */
export async function me(accessToken: string): Promise<ZoomUser | null> {
  try {
    const res = await safeFetch(`${ZOOM_API}/users/me`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as ZoomUser;
    return typeof body?.id === 'string' && body.id ? body : null;
  } catch {
    return null;
  }
}

/**
 * One recording file's bytes, fetched with `bearer` and bounded by `maxBytes`
 * (#1492).
 *
 * `safeFetch`, because the URL comes from a delivery rather than from us: a
 * delivery that named a private address must not turn this into a fetch of
 * whatever answers there. A `Content-Length` over the cap is refused before the
 * body is read, but only as a courtesy — the header is the sender's claim, and
 * the real bound is `readCapped`, where a body that keeps growing past
 * `maxBytes` is the same `overCap: true`.
 *
 * `bytes: null` for a non-2xx, an empty body or the cap; `status: 0` for an
 * unreachable or refused fetch — the shape the event door's transcript read
 * already answers with, so the caller tells a refused token (401) from an
 * outage. The bearer never leaves this module.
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

async function postToken(clientId: string, clientSecret: string, form: Record<string, string>): Promise<ZoomTokenResponse | null> {
  try {
    const res = await safeFetch(`${ZOOM_OAUTH_ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: {
        // The confidential-client proof; Zoom has no PKCE variant to fall back to.
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as ZoomTokenResponse;
  } catch {
    return null;
  }
}
