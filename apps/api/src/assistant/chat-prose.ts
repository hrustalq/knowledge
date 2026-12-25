import { ASSISTANT_TOOL_NAMES, type AnswerCitation } from '@knowledge/contracts';
import { codeSpans } from './citations.js';

const tools = new Set<string>(ASSISTANT_TOOL_NAMES);
const receipt = /^\[Opened merge requests: ![1-9]\d{0,9}(?:, ![1-9]\d{0,9})*\][ \t]*$/gm;
const skipped = /^\[([a-z_]+)\][ \t]+(?:не вызывал[аи]?|(?:was )?not called|skipped):[ \t]+(?=\S)/gim;

/** Clean echoes of old history notes and skipped-tool prefixes. Keep the
 * explanation, normal !references, Markdown links and fenced examples intact.
 * Old rows may already have citation offsets. Adjust only the returned copy. */
export function chatProse(text: string, citations: AnswerCitation[] = []) {
  if (!text.includes('[')) return text;
  const matches = [...text.matchAll(receipt), ...text.matchAll(skipped)];
  if (!matches.length) return text;
  const code = codeSpans(text);
  const cuts = matches
    .filter(m => (!m[1] || tools.has(m[1])) && !code.some(s => m.index >= s.start && m.index < s.end))
    .sort((a, b) => b.index - a.index);
  for (const m of cuts) {
    const end = m.index + m[0].length;
    const after = text.slice(end);
    const replacement = m[1] ? after.replace(/^[а-яё](?=[а-яё])/u, c => c.toUpperCase()) : after;
    text = text.slice(0, m.index) + replacement;
    for (const c of citations) {
      if (c.start > m.index) c.start -= Math.min(c.start, end) - m.index;
      if (c.end > m.index) c.end -= Math.min(c.end, end) - m.index;
    }
  }
  return text;
}

/** Hold a possible annotation across provider chunks. Ordinary prose and
 * citations stream immediately. The done frame supplies the final answer. */
export function chatDeltas(emit: (text: string) => void) {
  let round = '';
  let pending = '';
  function send(text: string) {
    round += text;
    if (text) emit(text);
  }
  function release() {
    // Include earlier lines only to check whether the line is fenced code.
    if (pending) send(chatProse(round + pending).slice(round.length));
    pending = '';
  }
  function flush() {
    release();
    round = '';
  }
  function delta(chunk: string) {
    for (const part of chunk.split(/(?<=\n)/)) {
      if (!pending && ((round && !round.endsWith('\n')) || !part.startsWith('['))) {
        send(part);
        continue;
      }
      pending += part;
      const name = /^\[([a-z_]+)\]/.exec(pending)?.[1];
      const possible = /^\[[a-z_]{0,64}$/i.test(pending) || pending.startsWith('[Opened ') || (name && tools.has(name));
      if (!possible || pending.endsWith('\n')) release();
    }
  }
  return { delta, flush };
}
