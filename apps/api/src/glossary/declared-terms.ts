import { marked, type Tokens } from 'marked';
import { MAX_DEFINITION_CHARS, MAX_TERM_CHARS } from './glossary.dto.js';

export function glossaryPriority(title: string, category: string): number {
  if (/^(?:glossary|глоссарий)(?:$|\s|[:—–-])/iu.test(title.trim())) return 0;
  return category === 'erd' ? 1 : 2;
}

/** Read explicit definitions in document order. Only top-level blocks count, never examples in fences or quotes. */
export function declaredTerms(source: string, title: string, category: string) {
  const entries: { term: string; definition: string }[] = [];
  const add = (term: string, definition: string) => {
    if (term && definition && term.length <= MAX_TERM_CHARS && definition.length <= MAX_DEFINITION_CHARS) {
      entries.push({ term, definition });
    }
  };

  const blocks = marked.lexer(source).filter((block) => block.type !== 'space');
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'table') {
      const table = block as Tokens.Table;
      const headers = table.header.map((cell) => cell.text.trim().toLowerCase());
      const key = headers.findIndex((name) => /^(term|термин)$/.test(name));
      const value = headers.findIndex((name) => /^(definition|meaning|определение|значение)$/.test(name));
      if (key < 0 || value < 0) continue;
      for (const row of table.rows) add(row[key].text.trim(), row[value].text.trim());
    }
    if (category === 'erd' && block.type === 'heading' && /^(definition|определение)$/iu.test(block.text.trim())) {
      const paragraph = blocks[index + 1];
      if (paragraph?.type === 'paragraph') add(title.replace(/^L1-\d+\s+/i, '').trim(), paragraph.text.trim());
    }
  }
  return entries;
}
