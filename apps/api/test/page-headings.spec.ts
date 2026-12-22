import { describe, expect, it } from 'vitest';
import { pageHeadings } from '../src/common/page-headings.js';

describe('assistant-authored page headings', () => {
  it('removes a matching opening title and preserves siblings across level gaps', () => {
    const source = '# **Сценарий 1**\n\n### Start\n##### A\n##### B\n### End\n';
    const result = '## Start\n### A\n### B\n## End\n';
    expect(pageHeadings(source, 'сценарий 1')).toBe(result);
    expect(pageHeadings(result, 'сценарий 1')).toBe(result);
  });

  it('preserves frontmatter, examples, quotes, links and line endings', () => {
    const yaml = '---\n# Intro\ntags: [guide]\n---\n';
    const examples = '~~~md\r\n# Intro\r\n~~~\r\n\r\n> # Nested\r\n\r\n[doc]: /path\r\n\r\n';
    expect(pageHeadings(yaml + '# Intro\r\n\r\n' + examples + '# Next\r\n', 'Intro'))
      .toBe(yaml + examples + '## Next\r\n');
  });

  it('recognizes a setext title and keeps a distinct section with its subsections', () => {
    expect(pageHeadings('Title\n=====\n\n# Real\n\nDetail\n------\n\n### Next', 'Title'))
      .toBe('## Real\n\n### Detail\n\n#### Next');
  });
});
