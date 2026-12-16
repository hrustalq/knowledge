import { randomUUID } from 'node:crypto';
import { PRODUCT_VERSION } from '../config/version.js';

/**
 * Headers a provider kind needs on every inference call besides the API key.
 *
 * OpenCode Go refuses an inference call without `x-opencode-session` (400
 * `MissingSessionID`) and keys routing and prompt caching by it (#1761), so
 * every caller that dials a workspace provider — the assistant client, relation
 * extraction and OCR — asks here for the headers rather than only the chat path
 * carrying them (#1788). Both opencode kinds also ask clients to name themselves
 * instead of sending the SDK's generic User-Agent.
 *
 * One call per client instance: the session id is what that instance sends for
 * every call it makes. A client is cached per workspace connection, so a
 * conversation reuses the same id; callers that build a client per turn (OCR)
 * start a new one each turn.
 */
export const OPENCODE_GO_SESSION_HEADER = 'x-opencode-session';

export function providerHeaders(provider: string | null | undefined): Record<string, string> {
  if (provider !== 'opencode' && provider !== 'opencode-go') return {};
  const headers: Record<string, string> = { 'User-Agent': `knowledge-platform/${PRODUCT_VERSION}` };
  if (provider === 'opencode-go') headers[OPENCODE_GO_SESSION_HEADER] = `ses_${randomUUID()}`;
  return headers;
}
