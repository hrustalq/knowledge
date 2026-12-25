import { describe, expect, it, vi } from 'vitest';
import { DocumentsService } from '../src/documents/documents.service.js';
import type { AccessScope } from '../src/permissions/access-scope.js';

/**
 * The ⌘P quick navigator's title index (#1602).
 *
 * What is pinned:
 * 1. **A page the caller cannot open is absent** — the same `visibilityWhere`
 *    the tree uses, applied to the flat index (a restricted page is present
 *    for its owner and absent for a member denied its restriction node).
 * 2. **Only listed, live pages** — archived rows and a page still behind a
 *    merge request never reach the palette, and neither does another
 *    workspace's page.
 * 3. **The read stays compact** — exactly `{ id, title, urlSlug, projectId, parentId }`
 *    is selected and the answer is ordered by title, so the response cannot
 *    quietly grow back into a tree.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const NODE_SECRET = '33333333-3333-4333-8333-333333333333';

interface Row {
  id: string;
  title: string;
  workspaceId: string;
  projectId: string | null;
  parentId: string | null;
  archivedAt: Date | null;
  pendingMergeRequestId: string | null;
  restrictedBy: string[];
  path: string;
}

const pathOf = (id: string) => `/${id}/`;
const INSTALLING_ID = '44444444-4444-4444-8444-444444444441';

const rows: Row[] = [
  {
    id: INSTALLING_ID,
    title: 'Installing the stack',
    workspaceId: WS,
    projectId: 'project-a',
    parentId: null,
    archivedAt: null,
    pendingMergeRequestId: null,
    restrictedBy: [],
    path: pathOf(INSTALLING_ID),
  },
  {
    id: '44444444-4444-4444-8444-444444444442',
    title: 'Deployment',
    workspaceId: WS,
    projectId: 'project-b',
    parentId: INSTALLING_ID,
    archivedAt: null,
    pendingMergeRequestId: null,
    restrictedBy: [],
    path: `${pathOf(INSTALLING_ID)}44444444-4444-4444-8444-444444444442/`,
  },
  {
    id: '44444444-4444-4444-8444-444444444443',
    title: 'Salaries',
    workspaceId: WS,
    projectId: 'project-a',
    parentId: null,
    archivedAt: null,
    pendingMergeRequestId: null,
    restrictedBy: [NODE_SECRET],
    path: pathOf('44444444-4444-4444-8444-444444444443'),
  },
  {
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Old plan',
    workspaceId: WS,
    projectId: 'project-a',
    parentId: null,
    archivedAt: new Date('2026-01-01T00:00:00Z'),
    pendingMergeRequestId: null,
    restrictedBy: [],
    path: pathOf('44444444-4444-4444-8444-444444444444'),
  },
  {
    id: '44444444-4444-4444-8444-444444444445',
    title: 'Capture draft',
    workspaceId: WS,
    projectId: 'project-a',
    parentId: null,
    archivedAt: null,
    pendingMergeRequestId: 'mr-1',
    restrictedBy: [],
    path: pathOf('44444444-4444-4444-8444-444444444445'),
  },
  {
    id: '44444444-4444-4444-8444-444444444446',
    title: 'Another tenant',
    workspaceId: OTHER_WS,
    projectId: 'project-c',
    parentId: null,
    archivedAt: null,
    pendingMergeRequestId: null,
    restrictedBy: [],
    path: pathOf('44444444-4444-4444-8444-444444444446'),
  },
];

/**
 * A stand-in for Prisma that applies the predicates this read uses, so a
 * production line that drops one returns a row the case says must be absent.
 * `orderBy` is honoured too: dropping it leaves the fixture's own order, which
 * is not title order.
 */
function fakePrisma() {
  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    for (const [key, value] of Object.entries(where)) {
      if (key === 'AND') {
        if (!(value as Record<string, unknown>[]).every((part) => matches(row, part))) return false;
        continue;
      }
      if (key === 'NOT') {
        if (matches(row, value as Record<string, unknown>)) return false;
        continue;
      }
      if (key === 'OR') {
        if (!(value as Record<string, unknown>[]).some((part) => matches(row, part))) return false;
        continue;
      }
      if (key === 'workspaceId') {
        if (row.workspaceId !== value) return false;
        continue;
      }
      if (key === 'archivedAt') {
        if (value !== null || row.archivedAt !== null) return false;
        continue;
      }
      if (key === 'pendingMergeRequestId') {
        if (value !== null || row.pendingMergeRequestId !== null) return false;
        continue;
      }
      if (key === 'restrictedBy') {
        const hasSome = (value as { hasSome: string[] }).hasSome;
        if (!row.restrictedBy.some((id) => hasSome.includes(id))) return false;
        continue;
      }
      if (key === 'urlSlug' || ((key === 'projectId' || key === 'id') && typeof value === 'string')) {
        if ((key === 'urlSlug' ? row.title.toLowerCase() : row[key]) !== value) return false;
        continue;
      }
      if (key === 'projectId') {
        if (!(value as { in: string[] }).in.includes(row.projectId ?? '')) return false;
        continue;
      }
      if (key === 'id') {
        if (!(value as { in: string[] }).in.includes(row.id)) return false;
        continue;
      }
      if (key === 'path') {
        if (!row.path.includes((value as { contains: string }).contains)) return false;
        continue;
      }
      throw new Error(`fake Prisma does not implement the predicate '${key}'`);
    }
    return true;
  };

  const findMany = vi.fn(async (args: { where: Record<string, unknown>; orderBy?: Record<string, 'asc' | 'desc'>[]; select?: Record<string, boolean> }) => {
    const found = rows.filter((row) => matches(row, args.where));
    for (const order of [...(args.orderBy ?? [])].reverse()) {
      for (const [key, direction] of Object.entries(order)) {
        found.sort((a, b) => {
          const left = String((a as unknown as Record<string, unknown>)[key] ?? '');
          const right = String((b as unknown as Record<string, unknown>)[key] ?? '');
          const verdict = left < right ? -1 : left > right ? 1 : 0;
          return direction === 'desc' ? -verdict : verdict;
        });
      }
    }
    if (!args.select) return found;
    return found.map((row) => Object.fromEntries(Object.keys(args.select!).map((key) => [key, (row as unknown as Record<string, unknown>)[key]])));
  });

  const findFirst = async ({ where }: { where: Record<string, unknown> }) => {
    const row = rows.find((r) => matches(r, where));
    return row && { ...row, urlSlug: row.title.toLowerCase() };
  };
  return { document: { findMany, findFirst } };
}

function build() {
  const prisma = fakePrisma();
  const svc = Object.create(DocumentsService.prototype) as DocumentsService;
  Object.assign(svc, { prisma });
  return { svc, prisma };
}

/** A member's scope: no bypass, nothing granted, one restriction node denied. */
function memberScope(denied: string[] = [NODE_SECRET]): AccessScope {
  return {
    workspaceId: WS,
    userId: '55555555-5555-4555-8555-555555555555',
    role: 'viewer',
    bypass: false,
    guest: false,
    readOnly: false,
    groupIds: new Set(),
    denied: new Set(denied),
    granted: new Set(),
  } as unknown as AccessScope;
}

/** A guest: only what its grants reach, and the denial still applies. */
function guestScope(): AccessScope {
  return { ...memberScope(), guest: true, granted: new Set(['project-a']) } as unknown as AccessScope
}

/** A guest granted one subtree: `visibilityWhere`'s `path contains '/<id>/'` branch. */
function guestByPathScope(): AccessScope {
  return { ...memberScope(), guest: true, granted: new Set([INSTALLING_ID]) } as unknown as AccessScope
}

describe('DocumentsService.listNav', () => {
  it('omits a restricted page for a member and keeps it for its owner', async () => {
    const { svc } = build();
    expect((await svc.listNav(memberScope())).pages.map((p) => p.title)).toEqual(['Deployment', 'Installing the stack']);
    // The owner holds a grant, so its node is not in `denied`.
    expect((await svc.listNav(memberScope([]))).pages.map((p) => p.title)).toEqual(['Deployment', 'Installing the stack', 'Salaries']);
  });

  it('gives a guest only the pages its project grant reaches', async () => {
    const { svc } = build();
    // `visibilityWhere`'s guest branch is an OR of project membership and path
    // containment; this drives the first.
    expect((await svc.listNav(guestScope())).pages.map((p) => p.title)).toEqual(['Installing the stack']);
  });

  it('gives a guest a page reached through a subtree (path) grant', async () => {
    const { svc } = build();
    // Deployment lives in another project but under the granted ancestor, so
    // only the `path contains '/<id>/'` half of the guest predicate reaches it.
    expect((await svc.listNav(guestByPathScope())).pages.map((p) => p.title)).toEqual(['Deployment', 'Installing the stack']);
  });

  it('keeps archived pages, pages behind a merge request and other tenants out', async () => {
    const { svc } = build();
    const titles = (await svc.listNav(memberScope([]))).pages.map((p) => p.title);
    expect(titles).not.toContain('Old plan');
    expect(titles).not.toContain('Capture draft');
    expect(titles).not.toContain('Another tenant');
  });

  it('answers exactly the fields for palette labels and links', async () => {
    const { svc } = build();
    const { workspaceId, pages } = await svc.listNav(memberScope());
    expect(workspaceId).toBe(WS);
    for (const page of pages) {
      expect(Object.keys(page).sort()).toEqual(['documentId', 'parentId', 'projectId', 'slug', 'title']);
    }
    expect(pages.find((p) => p.title === 'Deployment')).toMatchObject({ projectId: 'project-b', parentId: rows[0]!.id });
  });

  it('selects only the title-index columns and orders by title', async () => {
    const { svc, prisma } = build();
    await svc.listNav(memberScope());
    const args = prisma.document.findMany.mock.calls[0]![0];
    expect(args.select).toEqual({ id: true, title: true, urlSlug: true, projectId: true, parentId: true });
    expect(args.orderBy).toEqual([{ title: 'asc' }, { id: 'asc' }]);
    // The predicate is the tree's own: live, listed pages scoped to the tenant.
    expect(args.where).toMatchObject({ workspaceId: WS, archivedAt: null, pendingMergeRequestId: null });
    expect(args.where).toHaveProperty('AND');
  });
});

describe('DocumentsService.location', () => {
  it('resolves only the exact tenant, project and visible page, including for ID links', async () => {
    const { svc } = build();
    const by = { projectId: 'project-b', urlSlug: 'deployment' };
    const location = await svc.location(memberScope(), by);
    expect(location).toEqual({ workspaceId: WS, projectId: by.projectId, documentId: rows[1]!.id, slug: by.urlSlug });
    await expect(svc.location(memberScope(), { id: location.documentId })).resolves.toEqual(location);
    await expect(svc.location(memberScope(), { ...by, projectId: 'project-a' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.location({ ...memberScope(), workspaceId: OTHER_WS }, by)).rejects.toMatchObject({ status: 404 });
    await expect(svc.location(memberScope(), { projectId: 'project-a', urlSlug: 'salaries' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.location(guestScope(), by)).rejects.toMatchObject({ status: 404 });
  });
});
