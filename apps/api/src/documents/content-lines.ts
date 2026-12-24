import { BadRequestException } from '@nestjs/common';
import type { DocumentContentResponse } from '@knowledge/contracts';
import { formatPageRef, type LineSpan } from '@knowledge/editor-schema/markdown';
import { t } from '../i18n/t.js';

/** `?lines=40-52` or `?lines=40` (#708); anything else is a 400. */
export function parseLinesParam(raw: string): LineSpan {
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
  if (!match) throw new BadRequestException(t('error.document.linesInvalid', { lines: raw }));
  return { start: Number(match[1]), end: Number(match[2] ?? match[1]) };
}

/** A diff counts the YAML block, and a final newline terminates the last line. */
export function diffContext(raw: string, span: LineSpan): string[] {
  const lines = raw.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return sliceLines(lines, span);
}

function sliceLines(lines: string[], span: LineSpan): string[] {
  if (span.start < 1 || span.end < span.start || span.end > lines.length) {
    throw new BadRequestException(
      t('error.document.linesOutOfRange', { start: span.start, end: span.end, total: lines.length }),
    );
  }
  return lines.slice(span.start - 1, span.end);
}

/**
 * Lines `span` of a content read (#708): 1-based lines of `markdown` as
 * returned (frontmatter excluded), plus the passage link to cite — pinned to
 * the revision, so the lines it names never move. Out of range is a 400.
 */
export function contentLines(content: DocumentContentResponse, span: LineSpan, webBaseUrl: string): DocumentContentResponse {
  const lines = content.markdown.split('\n');
  const web = webBaseUrl.replace(/\/+$/, '');
  return {
    ...content,
    markdown: sliceLines(lines, span).join('\n'),
    startLine: span.start,
    endLine: span.end,
    totalLines: lines.length,
    reference: `${web}/documents/${content.documentId}?revision=${content.revisionId}#${formatPageRef(span)}`,
  };
}
