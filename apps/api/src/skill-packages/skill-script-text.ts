import { SECRET_PATTERNS } from '../common/secret-scan.js';
import { pathCarriesCredentialShape } from './skill-preflight.js';

// Include URL tickets, reset, SCIM and OAuth credentials beyond the common scanner.
export const knowledgeToken = /k(?:[nsrtv]|scim|o[rc]?)_[A-Za-z0-9_-]{20,}/;

export function maskScriptText(text: string) {
  // A PEM header match alone would leave the key material in the stream.
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*/g, '[redacted]')
    .replace(new RegExp(knowledgeToken.source, 'g'), '[redacted]')
    .replace(/\bBearer\s+\S+/gi, '[redacted]');
  for (const [, pattern] of SECRET_PATTERNS) text = text.replace(new RegExp(pattern.source, 'g'), '[redacted]');
  if (pathCarriesCredentialShape(text)) text = '[redacted]';
  return text;
}
