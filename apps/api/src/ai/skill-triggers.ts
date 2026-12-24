import { stringArray } from '@knowledge/utils/string-array';

function normalize(text: string) {
  return text.normalize('NFC').toLowerCase().replace(/[^\S\r\n]+/gu, ' ').trim();
}

// Strip material people commonly paste for discussion. Leave a separator so
// removing a link or example cannot assemble a trigger from two fragments.
export function requestProse(message: string) {
  return normalize(message
    .replace(/(?:```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*(?:`|\n|$))/g, '\n')
    .replace(/^[ \t]*>.*$|<span\s+data-kn-[^>]*>[^<]*<\/span>|<[^<>\n]+>/gim, '\n')
    .replace(/\[[^\]\n[]*\]\([^()\n]*\)|(?:https?:\/\/|www\.)\S+|(?<!\S)\S+@\S+/gi, '\n')
    .replace(/"[^"\n]*"|«[^»\n]*»|“[^”\n]*”|‘[^’\n]*’|(?<!\p{L})'[^'\n]*'(?!\p{L})/gu, '\n'));
}

// Be conservative in requests that decline a procedure or talk about a trigger.
const EXCLUDED = /(?<![\p{L}\p{N}])(?:no|not|never|without|avoid|skip|ignore|disable|don['’]t|do\s+not|не|нет|без|никогда|отключи|пропусти|игнорируй|trigger words?|trigger phrase|триггер\p{L}*|ключев\p{L}* слов\p{L}*)(?![\p{L}\p{N}])/u;
const NEIGHBOR = /[\p{L}\p{N}\p{M}\p{Pc}\p{Pd}@#/\\]/u;

/** Classify once per request. A rejected literal must never be revived by semantic selection. */
export function skillTriggers(message: string) {
  const raw = normalize(message);
  const prose = requestProse(message);
  const excluded = !!raw && (!prose || EXCLUDED.test(prose));
  return (triggers: unknown): 'direct' | 'match' | 'blocked' | 'absent' => {
    if (excluded) return 'blocked';
    let result: 'match' | 'blocked' | 'absent' = 'absent';
    for (const value of stringArray(triggers)) {
      const phrase = normalize(value);
      if (!/[\p{L}\p{N}]/u.test(phrase) || !raw.includes(phrase)) continue;
      if (result === 'absent') result = 'blocked';
      for (let at = prose.indexOf(phrase); at >= 0; at = prose.indexOf(phrase, at + 1)) {
        const end = at + phrase.length;
        const before = prose[at - 1] ?? '';
        const after = prose[end] ?? '';
        if (NEIGHBOR.test(before) || NEIGHBOR.test(after)) continue;
        if ((before === '.' && NEIGHBOR.test(prose[at - 2] ?? '')) ||
            (after === '.' && NEIGHBOR.test(prose[end + 1] ?? ''))) continue;
        if (!at && (/^[.!]*$/.test(prose.slice(end)) || after === ':')) return 'direct';
        result = 'match';
        break;
      }
    }
    return result;
  };
}
