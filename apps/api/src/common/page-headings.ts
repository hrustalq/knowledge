import { marked, type Token } from 'marked';
import { parseMarkdown, replaceSourceBody } from './frontmatter.js';

function label(tokens: Token[] = []): string {
  return tokens.map((token): string => {
    if (token.type === 'strong' || token.type === 'em' || token.type === 'link') return label(token.tokens);
    if (token.type === 'codespan' || token.type === 'text') return token.text;
    return token.raw;
  }).join('');
}

/** The page title is H1. Only rewrite top-level Markdown headings in an authored body. */
export function pageHeadings(source: string, ...titles: string[]): string {
  const { body } = parseMarkdown(source);
  const normalize = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  const names = new Set(titles.map(normalize));
  const levels: number[] = [];
  const lines = body.split(/(?<=\n)|(?<=\r)(?!\n)/);
  let line = 0;
  let start = 0;
  let opening = true;
  // Marked handles fences, HTML, quotes, lists and setext headings. Edit the
  // original lines so the lexer never re-serializes code, links or frontmatter.
  for (const token of marked.lexer(body)) {
    const first = line;
    line += token.raw.split('\n').length - 1;
    if (token.type === 'space') continue;
    if (token.type !== 'heading') {
      opening = false;
      continue;
    }
    const last = first + token.raw.trimEnd().split('\n').length - 1;
    if (opening && (names.has(normalize(token.text)) || names.has(normalize(label(token.tokens))))) {
      start = last + 1;
      while (start < lines.length && !lines[start].trim()) start++;
      continue;
    }
    opening = false;
    // Keep siblings at the same depth even after a jump, e.g. H2, H5, H5.
    while (levels.length && levels[levels.length - 1] >= token.depth) levels.pop();
    levels.push(token.depth);
    const depth = Math.min(6, levels.length + 1);
    if (depth === token.depth) continue;
    if (last === first) {
      lines[first] = lines[first].replace(/^( {0,3})#{1,6}/, '$1' + '#'.repeat(depth));
    } else {
      // A setext heading under a section needs ATX syntax to reach H3.
      const ending = lines[last].match(/(?:\r\n?|\n)$/)?.[0] ?? '';
      lines[first] = '#'.repeat(depth) + ' ' + token.text.replace(/\s*\n\s*/g, ' ') + ending;
      lines.fill('', first + 1, last + 1);
    }
  }
  return replaceSourceBody(source, body, lines.slice(start).join(''));
}
