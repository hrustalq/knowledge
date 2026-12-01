import { createHmac, createSign, timingSafeEqual } from 'node:crypto';

/**
 * The two pieces of signing the GitHub App needs, as pure functions
 * (docs/features/30).
 *
 * Kept out of the service so they can be tested without Nest and without a
 * network — which is the only way the `state` round trip below is worth
 * anything, since the callback that verifies it is `@Public()`.
 *
 * No JWT dependency. An App JWT is RS256 over two base64url segments, which
 * `node:crypto` signs in three lines; pulling in a library to do that would buy
 * nothing and is against the house rule that adapters talk plain `fetch` with
 * no per-vendor SDK.
 */

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** An RS256 JWT over `claims`: two base64url segments and their signature. */
export function signRs256Jwt(claims: object, privateKeyPem: string): string {
  const signed = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  return `${signed}.${b64url(createSign('RSA-SHA256').update(signed).end().sign(privateKeyPem))}`;
}

/**
 * Normalises whatever shape the private key arrived in.
 *
 * GitHub hands out a multi-line PKCS#1 PEM. A `.env` file cannot hold newlines,
 * so in practice this arrives one of three ways and all three must work:
 * base64 of the whole PEM (what a secrets manager wants), a single line with
 * literal `\n` escapes (what people paste into a .env), or a real PEM (a file
 * mount, or Docker secrets).
 */
export function parsePrivateKey(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.includes('-----BEGIN')) return value.replace(/\\n/g, '\n');
  // Not a PEM, so it should be base64 of one. Reject anything that decodes to
  // something else rather than handing openssl a garbage buffer later.
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  return decoded.includes('-----BEGIN') ? decoded : null;
}

/**
 * A JWT that authenticates as the App itself, for minting installation tokens.
 *
 * `iat` is backdated a minute because GitHub rejects a token issued in its
 * future and clock skew between us and them is real. That backdating is part of
 * the span GitHub measures: it caps `exp - iat` at ten minutes, so the minute
 * spent on skew has to come out of the other end. Nine minutes total keeps us
 * strictly inside the limit rather than exactly on it, which is far more life
 * than a token used once and discarded needs.
 */
export function appJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  return signRs256Jwt({ iat: seconds - 60, exp: seconds + 480, iss: appId }, privateKeyPem);
}

/** What the OAuth/install round trip has to carry across a redirect we do not control. */
export interface OauthState {
  /**
   * The workspace the flow started in, or `null` when it has none (#1490): a
   * note is its owner's alone, so a Zoom grant belongs to a person and not to a
   * workspace. The field must be **present** — an absent one is a malformed
   * state, never a personal one, and `verifyState` refuses it.
   */
  workspaceId: string | null;
  userId: string;
  /** Where in the web app to land afterwards, so the wizard resumes where it left off. */
  returnTo: string;
  nonce: string;
  /** Unix seconds. */
  exp: number;
}

/**
 * Signs the `state` parameter.
 *
 * This is the only thing standing between the `@Public()` callback and a forged
 * installation: without it, anyone who can reach the callback could bind an
 * arbitrary installation id to an arbitrary workspace. The signature covers the
 * workspace, the user and an expiry, so a captured state is neither replayable
 * into a different workspace nor usable tomorrow.
 */
export function signState<T extends OauthState>(state: T, key: Buffer): string {
  const body = b64url(JSON.stringify(state));
  const mac = b64url(createHmac('sha256', key).update(body).digest());
  return `${body}.${mac}`;
}

/** Null for anything that does not verify — wrong signature, malformed, or expired. */
export function verifyState<T extends OauthState = OauthState>(raw: string, key: Buffer, now = Date.now()): T | null {
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts;

  const expected = Buffer.from(b64url(createHmac('sha256', key).update(body).digest()));
  const actual = Buffer.from(mac);
  // Length must match before timingSafeEqual, which throws on a mismatch rather
  // than returning false.
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
    if (typeof parsed.exp !== 'number' || parsed.exp * 1000 < now) return null;
    // Present, not truthy: `null` is a flow that genuinely has no workspace
    // (#1490), while a state that omits the field never came from `signState`.
    if (parsed.workspaceId === undefined || !parsed.userId) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The codec for a flow that **does** have a workspace (#1490).
 *
 * `verifyState` admits `workspaceId: null` so a flow with no workspace can sign
 * a state; every other flow is typed `workspaceId: string`, and that type alone
 * is a cast at runtime. A state minted for the notes grant could otherwise be
 * presented to the GitHub, Figma or Plaud callback and read as a workspace id
 * that is not one, so this re-asserts what those flows always required: a
 * non-empty string. Empty and null are both refused, exactly as the pre-#1490
 * codec refused them.
 */
export function verifyWorkspaceState<T extends OauthState & { workspaceId: string }>(raw: string, key: Buffer, now = Date.now()): T | null {
  const state = verifyState<T>(raw, key, now);
  return state && typeof state.workspaceId === 'string' && state.workspaceId ? state : null;
}
