import { describe, expect, it, vi } from 'vitest';
import { CompareService } from '../src/documents/compare.service.js';
import { diffContext } from '../src/documents/content-lines.js';

describe('diff context', () => {
  it('uses raw line numbers including frontmatter, blank lines and CRLF, without a phantom last line', () => {
    const raw = '---\r\ntitle: A\r\n---\r\n\r\nBody\r\n';
    expect(diffContext(raw, { start: 2, end: 5 })).toEqual(['title: A\r', '---\r', '\r', 'Body\r']);
    expect(() => diffContext(raw, { start: 6, end: 6 })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => diffContext('', { start: 1, end: 1 })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it.each(['', '\n'])('reports exactly the remaining lines before and after caching, with terminator %j', async (terminator) => {
    let cache: unknown = null;
    const prisma = {
      document: { findUnique: async () => ({ kind: 'page' }) },
      documentRevision: { findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id, documentId: 'doc', contentHash: where.id, s3Key: where.id, branch: null,
      }) },
      revisionDiff: {
        findUnique: async () => cache,
        create: async ({ data }: { data: unknown }) => { cache = data; },
      },
    };
    const source = 'new\n1\n2\n3\n4\n5' + terminator;
    const storage = { getObjectText: vi.fn(async (id: string) => id === 'to' ? source : source.replace('new', 'old')) };
    const service = new CompareService(prisma as never, storage as never, {} as never, {} as never);
    const compare = () => service.compare('doc', 'from', 'to', 'direct', { structural: false });
    const result = await compare();
    expect(result.hunks[0]).toMatchObject({ newStart: 1, newLines: 4, trailingContext: 2 });
    expect(diffContext(source, { start: 5, end: 6 })).toEqual(['4', '5']);
    expect((await compare()).hunks).toEqual(result.hunks);
    expect(storage.getObjectText).toHaveBeenCalledTimes(2);
  });
});
