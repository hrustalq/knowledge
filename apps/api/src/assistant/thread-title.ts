import { createMasker } from '../common/mask.js';
import { t } from '../i18n/t.js';

const MAX_TITLE = 60;
const GREETING = /^(?:hi|hello|hey|greetings|how are you|как дела|всем привет|good (?:morning|evening|afternoon)|thanks?|thank you|ok(?:ay)?|привет(?:ик)?|здравствуй(?:те)?|добрый (?:день|вечер)|доброе утро|спасибо|ок)(?: there| everyone| всем| how are you| как дела)?$/iu;
const UNSAFE = /[\p{C}<>@[\]{}`*_#|\\/=]|\b(?:sk-|www\.)|\p{L}\.\p{L}{2,}|\d{7}|[\w-]{25}|\b(?:bearer|password|passwd|secret|token|api[ -]?key|authorization)\b|парол|секрет|токен|ignore previous|system prompt|игнориру/iu;

// Use only the opening line of the request. Replies may quote private sources,
// even when this particular turn has no attachments or tool calls.
export function titleExcerpt(question: string): string {
  const line = question.trim().split(/[\r\n\u2028\u2029]/u, 1)[0]!.normalize('NFKC');
  if (!line || line.length > 2000) return '';
  const text = createMasker()(line).replace(/\[[A-Z]+_\d+\]|\S*(?:@|:\/\/|www\.)\S*/giu, ' ').replace(/\s+/gu, ' ').trim();
  if (UNSAFE.test(text) || !/\p{L}/u.test(text)) return '';
  return text.length <= 240 ? text : text.slice(0, 240).replace(/\s+\S*$/u, '');
}

export function openingTitle(question: string): string {
  const text = titleExcerpt(question);
  if (!text) return t('assistant.newChat');
  return text.length <= MAX_TITLE ? text : text.slice(0, MAX_TITLE - 1).replace(/\s+\S*$/u, '') + '…';
}

export function substantive(text: string): boolean {
  const words = text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return words.length >= 5 && words.includes(' ') && !GREETING.test(words);
}

export function suggestedTitle(raw: string, excerpt: string): string | null {
  if (raw.length > MAX_TITLE) return null;
  const text = raw.normalize('NFKC').trim();
  if (!text || text.length > MAX_TITLE || /[\r\n\u2028\u2029]/u.test(raw) || UNSAFE.test(text)
    || createMasker()(text) !== text || !/\p{L}/u.test(text) || GREETING.test(text)) return null;
  if (/[а-яё]/iu.test(excerpt) !== /[а-яё]/iu.test(text)) return null;
  return text;
}
