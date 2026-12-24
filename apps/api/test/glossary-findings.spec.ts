import { describe, expect, it, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import type { AgentRun } from '@prisma/client';
import type { AgentFinding, GlossaryTermSuggestion } from '@knowledge/contracts';
import { GlossaryService } from '../src/glossary/glossary.service.js';
import { BUILT_IN_AGENT_DEFAULTS } from '../src/agents/built-in-agents.js';
import { AgentExecutor } from '../src/agents/agent.executor.js';
import { AgentFindingsService } from '../src/ai/agent-findings.service.js';

/**
 * Glossary from content (#74, phase 6).
 *
 * What is pinned:
 * 1. **The glossarist carries the term.** A finding holds the entry `suggest`
 *    drafted, in the project of the page it was found on, so adding it needs
 *    no second model call. A term already in that glossary is not proposed.
 * 2. **It walks the workspace.** A page whose head an earlier run read is
 *    skipped; a page named on the run is read anyway; a page `suggest` failed
 *    on is not recorded as read.
 * 3. **Add to glossary writes once**, through `GlossaryService.create`, as the
 *    caller, into the finding's project. A second press is a 409, and a
 *    failed write releases the claim so it can be retried.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const P1 = '22222222-2222-4222-8222-222222222222';
const P2 = '33333333-3333-4333-8333-333333333333';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const PROJECT_OF: Record<string, string> = { [A]: P1, [B]: P2, [C]: P1 };
const HEAD: Record<string, string> = { [A]: 'rev-a', [B]: 'rev-b', [C]: 'rev-c' };

const suggestion = (term: string, over: Partial<GlossaryTermSuggestion> = {}): GlossaryTermSuggestion => ({
  term,
  aliases: [],
  definition: `${term} means something.`,
  occurrences: 2,
  existingTermId: null,
  ...over,
});

const SCOPE_OF_CALLER = { workspaceId: '11111111-1111-4111-8111-111111111111', userId: 'u2' };

describe('the glossarist run', () => {
  function harness(over: {
    scanned?: string[];
    failOn?: string;
    input?: Record<string, unknown>;
    pages?: { id: string; title: string; category: string; markdown: string }[];
    offsets?: Record<string, number>;
  } = {}) {
    const ids = (over.input?.documentIds as string[] | undefined) ?? [A, B, C];
    const pages = over.pages ?? ids.map((id) => ({ id, title: `Page ${id[0]}`, category: 'other' }));
    const prisma = {
      agentRun: { updateMany: vi.fn() },
      document: {
        findMany: vi.fn(async () => pages.map(({ id, title, category }) => ({
          id, title, category, defaultBranch: 'main', branches: [{ name: 'main', headRevisionId: HEAD[id] ?? id }],
        }))),
        findUnique: async () => ({ workspaceId: WS, projectId: P1 }),
      },
      project: { findUnique: async () => null },
      glossaryTerm: { findMany: async () => [{ id: 'old', term: 'Known', aliases: [] }] },
      $queryRaw: vi.fn(async () => [
        ...(over.scanned ?? []).map((id) => ({ id, offset: null })),
        ...Object.entries(over.offsets ?? {}).map(([id, offset]) => ({ id, offset })),
      ]),
    };
    const glossary = {
      suggest: vi.fn(async ({ documentId }: { documentId: string }) => {
        if (documentId === over.failOn) throw new Error('model timed out');
        const suggestions: Record<string, GlossaryTermSuggestion[]> = {
          [A]: [suggestion('Merge base', { aliases: ['base'] }), suggestion('Branch', { existingTermId: 'term-1' })],
          [B]: [suggestion('Merge base'), suggestion('Outbox')],
          [C]: [suggestion('Sweeper')],
        };
        return { enabled: true, projectId: PROJECT_OF[documentId], suggestions: suggestions[documentId] ?? [] };
      }),
    };
    const chat = vi.fn(async () => JSON.stringify({ terms: Array.from({ length: 20 }, (_, i) => suggestion(`L${i}`)) }));
    const getContent = vi.fn(async (id: string) => ({ markdown: over.pages!.find((page) => page.id === id)!.markdown }));
    const real = new GlossaryService(
      prisma as never, {} as never, { getContent } as never, {} as never, { chat } as never,
      { resolve: async () => ({ ...BUILT_IN_AGENT_DEFAULTS.glossarist, enabled: true, config: { enabled: true } }) } as never,
      { assertWithinBudget: async () => undefined } as never, {} as never,
    );
    const exec = new AgentExecutor(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      (over.pages ? real : glossary) as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { scopeFor: async () => ({ workspaceId: WS, bypass: true }), audienceScope: async (s: unknown) => s } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const run = { id: 'run-1', workspaceId: WS, agentKey: 'glossarist', createdBy: 'u1', locale: 'en', input: over.input ?? {} } as unknown as AgentRun;
    const agent = { key: 'glossarist', instructions: '', skillIds: [], config: { enabled: true }, missing: [], enabled: true };
    const go = () => exec.run(run, agent as never, { userId: 'u1' } as never, vi.fn(async () => undefined));
    return { go, glossary, prisma, chat, getContent };
  }

  it('reads the glossary and entity definitions even when a newer handoff fills all 20 slots', async () => {
    const pages = Array.from({ length: 50 }, (_, index) => ({
      id: String(index), title: 'HANDOFF', category: 'reference', markdown: Array.from({ length: 20 }, (_, i) => `L${i}`).join(' '),
    }));
    pages[10] = { id: B, title: 'L1-02 Программа обучения', category: 'erd', markdown: '# L1-02 Программа обучения\n\n## Определение\n\nПредложение в каталоге.' };
    pages[22] = { id: A, title: 'L1-01 Университет', category: 'erd', markdown: '# L1-01 Университет\n\n## Определение\n\nУчебное заведение.' };
    pages[40] = {
      id: C, title: 'Глоссарий', category: 'reference',
      markdown: [
        '| Термин | Значение | Подробнее |', '| --- | --- | --- |', '| Known | Already defined | |',
        '| Университет | Учебное заведение Китая. | L1-01 |', '| Программа обучения | Запись каталога. | L1-02 |',
        ...Array.from({ length: 35 }, (_, i) => `| Термин ${i} | Определение ${i} | |`),
      ].join('\n'),
    };
    const h = harness({ pages });
    const first = await h.go();
    expect(h.getContent.mock.calls.map(([id]) => id)).toEqual([C, B, A]);
    expect(h.chat).not.toHaveBeenCalled();
    expect(h.getContent).toHaveBeenCalledWith(C, 'rev-c');
    expect(first.findings).toHaveLength(20);
    expect(first.findings.map((f) => f.title)).toEqual(expect.arrayContaining(['Университет', 'Программа обучения', 'Термин 0']));
    expect(first.findings[0]).toMatchObject({ documentIds: [C, A], term: { definition: 'Учебное заведение Китая.' } });
    expect(first.findings[1]).toMatchObject({ documentIds: [C, B], term: { definition: 'Запись каталога.' } });
    expect(first.details?.glossaryScanned).toEqual(['rev-b', 'rev-a']);
    expect(first.details?.glossaryOffsets).toEqual({ 'rev-c': 21 });
    const next = await harness({ pages: [pages[40]], offsets: first.details?.glossaryOffsets }).go();
    expect(next.findings[0].title).toBe('Термин 18');
    expect(next.findings).toHaveLength(17);
    expect(new Set([...first.findings, ...next.findings].map((f) => f.title)).size).toBe(37);
    expect(next.details?.glossaryScanned).toEqual(['rev-c']);
  });

  it('keeps the glossary definition and cites the entity, ignoring attributed examples and code', async () => {
    const h = harness({ pages: [
      { id: A, category: 'erd', title: 'L1-01 University', markdown: '# University\n\n## Definition\n\nAn entity.' },
      { id: C, category: 'reference', title: 'Glossary', markdown: [
        '```', '| Term | Definition |', '| --- | --- |', '| Code | Sample |', '```', '',
        '> | Term | Definition |', '> | --- | --- |', '> | Quote | Sample |', '',
        '| Meaning | Term |', '| --- | --- |', '| A higher education institution. | University |',
      ].join('\n') },
    ] });
    const res = await h.go();
    expect(res.findings).toMatchObject([{
      title: 'University', documentIds: [C, A], term: { definition: 'A higher education institution.' },
    }]);
    expect(h.chat).not.toHaveBeenCalled();
  });

  it('uses the model on unstructured pages and retries failed revision reads', async () => {
    const h = harness({ pages: [
      { id: A, category: 'erd', title: 'University', markdown: 'University' },
      { id: B, category: 'reference', title: 'Handoff', markdown: 'L1' },
    ] });
    h.getContent.mockRejectedValueOnce(new Error('offline'));
    const res = await h.go();
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(res.details?.glossaryScanned).toEqual(['rev-b']);
    expect(res.findings.map((f) => f.title)).toEqual(['L1']);
  });

  it('shares the finding limit across named pages even when both model replies are full', async () => {
    const h = harness({ input: { documentIds: [A, C] } });
    h.glossary.suggest.mockImplementation(async ({ documentId }) => ({
      enabled: true, projectId: P1, suggestions: Array.from({ length: 20 }, (_, i) => suggestion(`${documentId}-${i}`)),
    }));
    const res = await h.go();
    expect(res.findings).toHaveLength(20);
    expect(res.findings.some((f) => f.documentIds.includes(C))).toBe(true);
  });

  it('carries each new term with the project of the page it was found on, once per run', async () => {
    const res = await harness().go();
    expect(res.findings.map((f) => f.title)).toEqual(['Merge base', 'Outbox', 'Sweeper']);
    expect(res.findings[0].term).toEqual({ term: 'Merge base', aliases: ['base'], definition: 'Merge base means something.', projectId: P1 });
    expect(res.findings[1].term?.projectId).toBe(P2);
    // "Branch" is already defined in that project: proposing it again is noise.
    expect(res.findings.some((f) => f.title === 'Branch')).toBe(false);
    expect(res.details?.glossaryScanned).toEqual(['rev-a', 'rev-b', 'rev-c']);
  });

  it('skips a page whose head an earlier run read, and says so when nothing is left', async () => {
    const h = harness({ scanned: ['rev-a', 'rev-c'] });
    const res = await h.go();
    expect(h.glossary.suggest).toHaveBeenCalledTimes(1);
    expect(h.glossary.suggest.mock.calls[0][0]).toMatchObject({ documentId: B });
    expect(res.details?.glossaryScanned).toEqual(['rev-b']);

    const done = harness({ scanned: ['rev-a', 'rev-b', 'rev-c'] });
    const none = await done.go();
    expect(done.glossary.suggest).not.toHaveBeenCalled();
    expect(none.findings).toEqual([]);
    expect(none.details).toBeUndefined();
  });

  it('reads a page named on the run even if it was read before', async () => {
    const h = harness({ scanned: ['rev-a', 'rev-b', 'rev-c'], input: { documentIds: [A] } });
    await h.go();
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(h.glossary.suggest).toHaveBeenCalled();
  });

  it('does not record a page it could not read, so the next run tries it again', async () => {
    const res = await harness({ failOn: B }).go();
    expect(res.details?.glossaryScanned).toEqual(['rev-a', 'rev-c']);
  });
});

describe('Add to glossary', () => {
  const termFinding = (over: Partial<AgentFinding> = {}): AgentFinding => ({
    kind: 'gap',
    severity: 'info',
    title: 'Merge base',
    detail: 'The nearest common ancestor.',
    documentIds: [B],
    documentTitles: ['Page b'],
    term: { term: 'Merge base', aliases: ['base'], definition: 'The nearest common ancestor.', projectId: P2 },
    ...over,
  });

  /** An agent_runs row whose findings the guarded `jsonb_set` statements really update. */
  function service(finding: AgentFinding, create?: (dto: Record<string, unknown>) => Promise<unknown>) {
    const findings: Array<Record<string, unknown>> = [{ ...finding }];
    const prisma = {
      agentRun: { findUnique: vi.fn(async () => ({ id: 'run-1', workspaceId: WS, agentKey: 'glossarist', findings: structuredClone(findings) })) },
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        const f = findings[Number(values[0])];
        if (sql.includes("'proposedAt'") && sql.includes('COALESCE')) {
          if (f.proposedAt || f.mergeRequestId) return 0;
          f.proposedAt = values[1];
          return 1;
        }
        if (sql.includes("'termId'")) f.termId = values[1];
        else if (sql.includes("'proposedAt'")) f.proposedAt = null;
        return 1;
      }),
    };
    const glossary = {
      create: vi.fn(create ?? (async (dto: Record<string, unknown>) => ({ termId: 'term-new', term: dto.term, projectId: dto.projectId }))),
    };
    const svc = new AgentFindingsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      glossary as never,
      {} as never,
      { scopeFor: vi.fn(async () => SCOPE_OF_CALLER) } as never,
    );
    return { svc, glossary, findings };
  }

  it('creates an AI-sourced term in the cited page\'s project, as the caller, with the person\'s edits', async () => {
    const { svc, glossary, findings } = service(termFinding());
    const res = await svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never, { definition: 'Edited.' });
    expect(glossary.create).toHaveBeenCalledWith(
      { workspaceId: WS, projectId: P2, term: 'Merge base', definition: 'Edited.', aliases: ['base'], source: 'ai' },
      // The caller's own scope, never the system's (#1140): the glossary asks edit on P2.
      SCOPE_OF_CALLER,
      'u2',
    );
    expect(res).toEqual({ termId: 'term-new', term: 'Merge base', projectId: P2 });
    expect(findings[0].termId).toBe('term-new');
  });

  it('refuses a second press with a 409 naming the term', async () => {
    const { svc, glossary } = service(termFinding());
    await svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never);
    await expect(svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never)).rejects.toMatchObject({
      response: { reason: 'already-added', termId: 'term-new' },
    });
    expect(glossary.create).toHaveBeenCalledTimes(1);
  });

  it('passes the glossary\'s own 409 through and releases the claim, so a retry is possible', async () => {
    let calls = 0;
    const { svc, findings } = service(termFinding(), async (dto) => {
      if (calls++ === 0) throw new ConflictException(`"${String(dto.term)}" is already in this glossary`);
      return { termId: 'term-2', term: dto.term, projectId: dto.projectId };
    });
    await expect(svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never)).rejects.toBeInstanceOf(ConflictException);
    expect(findings[0].proposedAt).toBeNull();
    await expect(svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never, { term: 'Merge-base' })).resolves.toMatchObject({ termId: 'term-2' });
  });

  it('refuses a finding that proposes no term', async () => {
    const { svc } = service(termFinding({ term: undefined }));
    await expect(svc.addTerm(WS, 'run-1', 0, { userId: 'u2' } as never)).rejects.toMatchObject({ status: 400 });
  });
});
