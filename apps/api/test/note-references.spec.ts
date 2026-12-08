import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import type { NoteSegment } from '@knowledge/contracts';
import type { Principal } from '../src/auth/principal.js';
import type { AccessScope } from '../src/permissions/access-scope.js';
import {
  extractMentionedReferences,
  MAX_MENTIONED_REFERENCES,
  readableWorkspaceScopes,
  resolveMentionedReferences,
  unresolvedMentionedReferences,
} from '../src/notes/note-references.js';
import { replaceMentionedReferences } from '../src/notes/note-references.writer.js';

/**
 * A note's mentions (#1446, docs/features/88 § Model): the extractor's
 * punctuation, extension and dedupe rules; the resolution that promotes a path
 * to a page only when exactly one page the owner can open carries it; and the
 * writer that replaces a note's mentioned set on the caller's transaction.
 *
 * The fakes apply the `where` they are given — a `document.findMany` that
 * returned its fixtures regardless of workspace and path would make “two
 * readable pages stay a file” pass for the wrong reason, and a membership
 * enumeration that ignored `role` would never prove a guest is excluded.
 */

const principal = { userId: 'u1', locale: 'en', mode: 'session', isAdmin: false } as Principal;

const scope = (over: Partial<AccessScope> = {}): AccessScope => ({
  workspaceId: 'ws1',
  userId: 'u1',
  role: 'viewer',
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set(),
  denied: new Set(),
  granted: new Set(),
  ...over,
});

const segment = (i: number, text: string, speaker?: string): NoteSegment => ({
  i,
  start: i,
  end: i + 1,
  text,
  ...(speaker !== undefined ? { speaker } : {}),
});

const listed = (segments: NoteSegment[]) => extractMentionedReferences(segments).map((m) => [m.kind, m.label, m.segmentIndex]);

/* -------------------------------------------------------------------------- */
/* extractMentionedReferences                                                 */
/* -------------------------------------------------------------------------- */

describe('extractMentionedReferences', () => {
  it('reads a URL as written and trims the punctuation the sentence left on it', () => {
    expect(listed([segment(0, 'See (https://example.test/runbook).')])).toEqual([
      ['url', 'https://example.test/runbook', 0],
    ]);
    expect(listed([segment(0, 'see https://example.test/a?b=1, then https://example.test/c; done')])).toEqual([
      ['url', 'https://example.test/a?b=1', 0],
      ['url', 'https://example.test/c', 0],
    ]);
  });

  it('reads a path with a slash and a bare file name, and refuses a bare word', () => {
    expect(listed([segment(0, 'the page docs/features/88-notes.md and README.md, not runbook')])).toEqual([
      ['file', 'docs/features/88-notes.md', 0],
      ['file', 'README.md', 0],
    ]);
  });

  it('refuses v1.2 and e.g.: a dot alone is not an extension', () => {
    expect(listed([segment(0, 'v1.2 shipped, e.g. the parser')])).toEqual([]);
  });

  it('counts a path inside a URL once, as the URL', () => {
    expect(listed([segment(0, 'at https://github.com/hrustalq/knowledge/blob/dev/docs/features/88-notes.md ok')])).toEqual([
      ['url', 'https://github.com/hrustalq/knowledge/blob/dev/docs/features/88-notes.md', 0],
    ]);
  });

  it('does not split a URL on a masked placeholder beside or inside it', () => {
    // The masker's own output: a placeholder is filled before storage, and a
    // regex that treated `[...]` as a delimiter would cut the address in two.
    expect(listed([segment(0, 'login [EMAIL_1], address https://example.test/runbook.')])).toEqual([
      ['url', 'https://example.test/runbook', 0],
    ]);
    expect(listed([segment(0, 'address https://example.test/[SECRET_1]/notes')])).toEqual([
      ['url', 'https://example.test/[SECRET_1]/notes', 0],
    ]);
  });

  it('dedupes by kind and label exactly, keeping the first segment', () => {
    const mentions = extractMentionedReferences([
      segment(0, 'https://example.test/a and README.md'),
      segment(1, 'again https://example.test/a and README.md, but https://example.test/A is another'),
    ]);
    expect(mentions.map((m) => [m.kind, m.label, m.segmentIndex])).toEqual([
      ['url', 'https://example.test/a', 0],
      ['file', 'README.md', 0],
      ['url', 'https://example.test/A', 1],
    ]);
  });

  it(`stops at ${MAX_MENTIONED_REFERENCES} rows`, () => {
    const many = Array.from({ length: MAX_MENTIONED_REFERENCES + 1 }, (_, i) => `https://example.test/${i}`).join(' ');
    const mentions = extractMentionedReferences([segment(0, many)]);
    expect(mentions).toHaveLength(MAX_MENTIONED_REFERENCES);
    expect(mentions[0]!.label).toBe('https://example.test/0');
    expect(mentions.at(-1)!.label).toBe(`https://example.test/${MAX_MENTIONED_REFERENCES - 1}`);
  });

  it('reads segments in i order and only their text — a speaker label is not speech', () => {
    const mentions = extractMentionedReferences([
      segment(1, 'later https://example.test/second'),
      segment(0, 'first https://example.test/first', 'docs/features/88-notes.md'),
    ]);
    expect(mentions.map((m) => [m.segmentIndex, m.label])).toEqual([
      [0, 'https://example.test/first'],
      [1, 'https://example.test/second'],
    ]);
  });

  it('answers no mention for a null or empty transcript', () => {
    expect(extractMentionedReferences(null)).toEqual([]);
    expect(extractMentionedReferences([])).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* resolveMentionedReferences                                                 */
/* -------------------------------------------------------------------------- */

interface MemberRow {
  workspaceId: string;
  userId: string;
  role: string;
  workspace: { deletedAt: Date | null };
}

interface PageFixture {
  id: string;
  workspaceId: string;
  projectId: string;
  path: string;
  restrictedBy: string[];
}

const member = (over: Partial<MemberRow> = {}): MemberRow => ({
  workspaceId: 'ws1',
  userId: 'u1',
  role: 'viewer',
  workspace: { deletedAt: null },
  ...over,
});

const page = (over: Partial<PageFixture> = {}): PageFixture => ({
  id: 'd1',
  workspaceId: 'ws1',
  projectId: 'p1',
  path: 'docs/features/88-notes.md',
  restrictedBy: [],
  ...over,
});

function harness(
  options: {
    members?: MemberRow[];
    pages?: PageFixture[];
    scopes?: Record<string, AccessScope | Error>;
  } = {},
) {
  const members = options.members ?? [member()];
  const pages = options.pages ?? [];
  const calls = { members: 0, documents: 0 };
  const prisma = {
    workspaceMember: {
      findMany: vi.fn(async (args: { where: { userId: string; role?: { not: string }; workspace?: { deletedAt: null } } }) => {
        calls.members += 1;
        return members
          .filter((row) => row.userId === args.where.userId)
          .filter((row) => args.where.role?.not === undefined || row.role !== args.where.role.not)
          .filter((row) => args.where.workspace?.deletedAt !== null || row.workspace.deletedAt === null)
          .map((row) => ({ workspaceId: row.workspaceId }));
      }),
    },
    document: {
      findMany: vi.fn(async (args: { where: { workspaceId: { in: string[] }; path: { in: string[] } } }) => {
        calls.documents += 1;
        return pages.filter(
          (row) => args.where.workspaceId.in.includes(row.workspaceId) && args.where.path.in.includes(row.path),
        );
      }),
    },
  };
  const scopeFor = vi.fn(async (_principal: Principal, workspaceId: string) => {
    const answer = options.scopes?.[workspaceId];
    if (answer instanceof Error) throw answer;
    return answer ?? scope({ workspaceId });
  });
  const permissions = { scopeFor };
  return { prisma, permissions, calls, scopeFor };
}

describe('resolveMentionedReferences', () => {
  it('promotes a path to the one page the owner can open, label unchanged', async () => {
    const { prisma, permissions } = harness({ pages: [page()] });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 2 },
    ]);

    expect(rows).toEqual([
      {
        kind: 'page',
        label: 'docs/features/88-notes.md',
        segmentIndex: 2,
        documentId: 'd1',
        revisionId: null,
        url: null,
        origin: 'mentioned',
      },
    ]);
  });

  it('leaves the same path in two readable workspaces a file: ambiguity picks nothing', async () => {
    const { prisma, permissions } = harness({
      members: [member(), member({ workspaceId: 'ws2' })],
      pages: [page(), page({ id: 'd2', workspaceId: 'ws2' })],
    });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 0 },
    ]);

    expect(rows[0]).toMatchObject({ kind: 'file', documentId: null, revisionId: null, url: null });
  });

  it('leaves a restricted page the owner cannot open a file', async () => {
    const denied = scope({ denied: new Set(['node-1']) });
    const { prisma, permissions } = harness({ pages: [page({ restrictedBy: ['node-1'] })], scopes: { ws1: denied } });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 0 },
    ]);

    expect(rows[0]).toMatchObject({ kind: 'file', documentId: null });
  });

  it('drops a workspace whose scopeFor refuses it, and never queries a page in it', async () => {
    const { prisma, permissions } = harness({
      members: [member(), member({ workspaceId: 'ws2' })],
      // The path exists as a page in BOTH workspaces: only the refusal keeps
      // the ws2 one out, so this case fails if the workspace is not dropped.
      pages: [page(), page({ id: 'd2', workspaceId: 'ws2' })],
      scopes: { ws2: new ForbiddenException('not a member') },
    });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 0 },
      { kind: 'file', label: 'elsewhere.md', segmentIndex: 1 },
    ]);

    expect(rows.map((row) => [row.kind, row.documentId])).toEqual([
      ['page', 'd1'],
      ['file', null],
    ]);
    expect(prisma.document.findMany.mock.calls[0]![0].where.workspaceId.in).toEqual(['ws1']);
  });

  it('never resolves a URL to a page', async () => {
    const { prisma, permissions, calls } = harness({ pages: [page()] });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'url', label: 'https://example.test/docs/features/88-notes.md', segmentIndex: 0 },
    ]);

    expect(rows).toEqual([
      {
        kind: 'url',
        label: 'https://example.test/docs/features/88-notes.md',
        segmentIndex: 0,
        documentId: null,
        revisionId: null,
        url: 'https://example.test/docs/features/88-notes.md',
        origin: 'mentioned',
      },
    ]);
    expect(calls.members).toBe(0);
    expect(calls.documents).toBe(0);
  });

  it('excludes a guest membership and a deleted workspace before reading any page', async () => {
    const { prisma, permissions, calls } = harness({
      members: [
        member({ workspaceId: 'ws1', role: 'guest' }),
        member({ workspaceId: 'ws2', workspace: { deletedAt: new Date('2026-01-01T00:00:00.000Z') } }),
      ],
      pages: [page({ workspaceId: 'ws1' }), page({ id: 'd2', workspaceId: 'ws2' })],
    });

    const rows = await resolveMentionedReferences(prisma as never, permissions as never, principal, [
      { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 0 },
    ]);

    expect(rows[0]).toMatchObject({ kind: 'file', documentId: null });
    expect(calls.members).toBe(1);
    expect(calls.documents).toBe(0);
  });

  it('propagates a scope failure that is not a refusal: an outage is not “no readable workspace”', async () => {
    const { prisma, permissions } = harness({ scopes: { ws1: new Error('pg down') } });

    await expect(
      resolveMentionedReferences(prisma as never, permissions as never, principal, [
        { kind: 'file', label: 'README.md', segmentIndex: 0 },
      ]),
    ).rejects.toThrow('pg down');
  });

  it('costs no read for a transcript with no mention', async () => {
    const { prisma, permissions, calls } = harness();
    await expect(resolveMentionedReferences(prisma as never, permissions as never, principal, [])).resolves.toEqual([]);
    expect(calls.members).toBe(0);
    expect(calls.documents).toBe(0);
  });
});

describe('readableWorkspaceScopes', () => {
  it('asks for the owner’s reader memberships over live workspaces, one scope each', async () => {
    const { prisma, permissions, scopeFor } = harness({ members: [member(), member({ workspaceId: 'ws2' })] });

    const scopes = await readableWorkspaceScopes(prisma as never, permissions as never, principal);

    expect([...scopes.keys()]).toEqual(['ws1', 'ws2']);
    expect(scopeFor).toHaveBeenCalledTimes(2);
    expect(prisma.workspaceMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u1', role: { not: 'guest' }, workspace: { deletedAt: null } },
      }),
    );
  });
});

describe('unresolvedMentionedReferences', () => {
  it('writes a disabled owner’s mentions without a page, keeping a URL’s own text', () => {
    expect(
      unresolvedMentionedReferences([
        { kind: 'file', label: 'docs/features/88-notes.md', segmentIndex: 1 },
        { kind: 'url', label: 'https://example.test/runbook', segmentIndex: 2 },
      ]),
    ).toEqual([
      {
        kind: 'file',
        label: 'docs/features/88-notes.md',
        segmentIndex: 1,
        documentId: null,
        revisionId: null,
        url: null,
        origin: 'mentioned',
      },
      {
        kind: 'url',
        label: 'https://example.test/runbook',
        segmentIndex: 2,
        documentId: null,
        revisionId: null,
        url: 'https://example.test/runbook',
        origin: 'mentioned',
      },
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* replaceMentionedReferences                                                 */
/* -------------------------------------------------------------------------- */

describe('replaceMentionedReferences', () => {
  const row = {
    kind: 'page' as const,
    label: 'docs/features/88-notes.md',
    segmentIndex: 0,
    documentId: 'd1',
    revisionId: null,
    url: null,
    origin: 'mentioned' as const,
  };

  const txWith = () => {
    const events: string[] = [];
    const tx = {
      noteReference: {
        deleteMany: vi.fn(async (_args: { where: Record<string, unknown> }) => {
          events.push('delete');
          return { count: 1 };
        }),
        createMany: vi.fn(async (args: { data: Array<Record<string, unknown>> }) => {
          events.push('create');
          return { count: args.data.length };
        }),
      },
    };
    return { tx, events };
  };

  it('deletes the note’s mentioned set, then creates the new one on the same transaction', async () => {
    const { tx, events } = txWith();

    await expect(replaceMentionedReferences(tx as never, 'n1', [row])).resolves.toBe(1);

    expect(events).toEqual(['delete', 'create']);
    expect(tx.noteReference.deleteMany).toHaveBeenCalledWith({ where: { noteId: 'n1', origin: 'mentioned' } });
    expect(tx.noteReference.createMany).toHaveBeenCalledWith({ data: [{ noteId: 'n1', ...row }] });
  });

  it('an empty set deletes and writes nothing: a re-settle clears the old mentions', async () => {
    const { tx, events } = txWith();

    await expect(replaceMentionedReferences(tx as never, 'n1', [])).resolves.toBe(0);

    expect(events).toEqual(['delete']);
    expect(tx.noteReference.createMany).not.toHaveBeenCalled();
  });
});
