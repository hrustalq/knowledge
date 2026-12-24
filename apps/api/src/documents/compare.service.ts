import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { structuredPatch } from 'diff';
import type {
  CompareMode,
  CompareResponse,
  CompareRevisionRef,
  DiffHunk,
  DiffLine,
  MergeRequestImpactFacts,
  SemanticDiff,
  SemanticRelationChange,
  StructuralDiff,
} from '@knowledge/contracts';
import { isApiSpecKind } from '@knowledge/contracts';
import type { DocumentBranch, DocumentRevision } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { GraphService, type DocumentRelation } from '../graph/graph.service.js';
import { ApiSpecDiffService } from '../api-specs/api-spec-diff.service.js';
import { parseStructured, structuralDiff } from './structural-diff.js';
import { t } from '../i18n/t.js';

// v2 records how much context remains after the final hunk.
const DIFF_FORMAT = 'unified-json-v2';
const STRUCTURAL_FORMAT = 'structural-json';

export interface CompareOptions {
  /** Path-level structural diff (JSON/YAML body or markdown frontmatter). Default true — cheap and cached. */
  structural?: boolean;
  /** Graph-projection semantic diff (entities/relations/embedding shift). Default false — hits the graph store. */
  semantic?: boolean;
}

type RevisionWithBranch = DocumentRevision & { branch: DocumentBranch | null };

/**
 * GitLab-style revision comparison (plan.md §8):
 *  - direct      → git diff from to
 *  - merge-base  → git diff from...to (diff `to` against the nearest common
 *                  ancestor of from/to, isolating the incoming side's changes)
 *
 * Three diff levels (plan.md §12.6): raw line diff, structural path diff,
 * semantic graph diff. Line + structural diffs between finalized (immutable)
 * revisions are cached in revision_diffs.
 */
@Injectable()
export class CompareService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly graph: GraphService,
    private readonly apiDiffs: ApiSpecDiffService,
  ) {}

  async compare(
    documentId: string,
    fromId: string,
    toId: string,
    mode: CompareMode,
    opts: CompareOptions = {},
  ): Promise<CompareResponse> {
    const document = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!document) throw new NotFoundException(t('error.document.notFound', { id: documentId }));

    const [from, to] = await Promise.all([
      this.getComparableRevision(documentId, fromId),
      this.getComparableRevision(documentId, toId),
    ]);

    let mergeBaseRevisionId: string | null = null;
    let base = from;
    if (mode === 'merge-base') {
      mergeBaseRevisionId = await this.findMergeBase(documentId, from.id, to.id);
      if (mergeBaseRevisionId && mergeBaseRevisionId !== from.id) {
        base = await this.getComparableRevision(documentId, mergeBaseRevisionId);
      } else {
        base = from;
        mergeBaseRevisionId = mergeBaseRevisionId ?? null;
      }
    }

    // A spec also gets its classified diff (#78), cached like the others; a
    // page's response is unchanged.
    const [{ additions, deletions, hunks }, structural, semantic, api] = await Promise.all([
      this.diff(base, to),
      opts.structural === false ? Promise.resolve(undefined) : this.structuralOf(base, to),
      opts.semantic ? this.semanticOf(document.workspaceId, documentId, base, to) : Promise.resolve(undefined),
      isApiSpecKind(document.kind) ? this.apiDiffs.diff(documentId, base.id, to.id) : Promise.resolve(undefined),
    ]);

    return {
      documentId,
      from: this.toRef(from),
      to: this.toRef(to),
      comparisonMode: mode,
      mergeBaseRevisionId: mode === 'merge-base' ? mergeBaseRevisionId : null,
      summary: { additions, deletions },
      hunks,
      structural,
      semantic,
      ...(api !== undefined ? { api } : {}),
    };
  }

  /**
   * `toId` against nothing: every line added. The merge request that brings a
   * page its first content has a target branch with no head (#73, Option A;
   * a chat save), and a reviewer still needs to read what it proposes. Not
   * cached — there is no `from` revision to key a cache row on.
   */
  async compareWithNothing(documentId: string, toId: string, opts: CompareOptions = {}): Promise<CompareResponse> {
    const [to, document] = await Promise.all([
      this.getComparableRevision(documentId, toId),
      this.prisma.document.findUnique({ where: { id: documentId }, select: { kind: true } }),
    ]);
    const text = await this.storage.getObjectText(to.s3Key, to.s3VersionId);
    const { additions, deletions, hunks } = toHunks('', text);
    let structural: StructuralDiff | null | undefined;
    if (opts.structural !== false) {
      const parsed = parseStructured(to.contentType, text);
      structural = parsed ? structuralDiff(parsed.source, {}, parsed.data) : null;
    }
    return {
      documentId,
      from: null,
      to: this.toRef(to),
      comparisonMode: 'merge-base',
      mergeBaseRevisionId: null,
      summary: { additions, deletions },
      hunks,
      structural,
      ...(opts.semantic ? { semantic: null } : {}),
      ...(isApiSpecKind(document?.kind) ? { api: await this.apiDiffs.diff(documentId, null, to.id) } : {}),
    };
  }

  /**
   * Nearest common ancestor over the revision_parents DAG (BFS by depth).
   * Returns null when the two revisions share no history.
   */
  async findMergeBase(documentId: string, aId: string, bId: string): Promise<string | null> {
    if (aId === bId) return aId;

    // Documents have bounded revision counts — load the whole parent map once.
    const edges = await this.prisma.revisionParent.findMany({
      where: { revision: { documentId } },
      select: { revisionId: true, parentRevisionId: true },
    });
    const parentsOf = new Map<string, string[]>();
    for (const e of edges) {
      const list = parentsOf.get(e.revisionId) ?? [];
      list.push(e.parentRevisionId);
      parentsOf.set(e.revisionId, list);
    }

    const ancestorsOfA = new Set<string>();
    let frontier = [aId];
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        if (ancestorsOfA.has(id)) continue;
        ancestorsOfA.add(id);
        next.push(...(parentsOf.get(id) ?? []));
      }
      frontier = next;
    }

    const seen = new Set<string>();
    frontier = [bId];
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (ancestorsOfA.has(id)) return id; // first hit at minimal depth from b
        next.push(...(parentsOf.get(id) ?? []));
      }
      frontier = next;
    }
    return null;
  }

  private async diff(
    from: RevisionWithBranch,
    to: RevisionWithBranch,
  ): Promise<{ additions: number; deletions: number; hunks: DiffHunk[] }> {
    if (from.id === to.id) return { additions: 0, deletions: 0, hunks: [] };

    // Finalized revisions are immutable → cache is always valid once written.
    const cached = await this.prisma.revisionDiff.findUnique({
      where: {
        fromRevisionId_toRevisionId_format: {
          fromRevisionId: from.id,
          toRevisionId: to.id,
          format: DIFF_FORMAT,
        },
      },
    });
    if (cached) {
      return {
        additions: cached.additions,
        deletions: cached.deletions,
        hunks: cached.changes as unknown as DiffHunk[],
      };
    }

    const [fromText, toText] = await Promise.all([
      this.storage.getObjectText(from.s3Key, from.s3VersionId),
      this.storage.getObjectText(to.s3Key, to.s3VersionId),
    ]);

    const { additions, deletions, hunks } = toHunks(fromText, toText);

    await this.prisma.revisionDiff
      .create({
        data: {
          fromRevisionId: from.id,
          toRevisionId: to.id,
          format: DIFF_FORMAT,
          additions,
          deletions,
          changes: hunks as unknown as object,
        },
      })
      .catch(() => {
        /* unique race with a concurrent compare — cache row already exists */
      });

    return { additions, deletions, hunks };
  }

  /**
   * Structural (path-level) diff: JSON/YAML bodies as parsed values, markdown
   * on its frontmatter (plan.md §8). Null when either side isn't structured
   * content, or the sides parse into different structural sources.
   */
  private async structuralOf(from: RevisionWithBranch, to: RevisionWithBranch): Promise<StructuralDiff | null> {
    if (from.id === to.id) return null;

    const cached = await this.prisma.revisionDiff.findUnique({
      where: {
        fromRevisionId_toRevisionId_format: {
          fromRevisionId: from.id,
          toRevisionId: to.id,
          format: STRUCTURAL_FORMAT,
        },
      },
    });
    // Only applicable diffs are cached, so a hit is always a real StructuralDiff.
    if (cached) return cached.changes as unknown as StructuralDiff;

    const [fromText, toText] = await Promise.all([
      this.storage.getObjectText(from.s3Key, from.s3VersionId),
      this.storage.getObjectText(to.s3Key, to.s3VersionId),
    ]);
    const fromParsed = parseStructured(from.contentType, fromText);
    const toParsed = parseStructured(to.contentType, toText);
    if (!fromParsed || !toParsed || fromParsed.source !== toParsed.source) return null;

    const result = structuralDiff(toParsed.source, fromParsed.data, toParsed.data);

    await this.prisma.revisionDiff
      .create({
        data: {
          fromRevisionId: from.id,
          toRevisionId: to.id,
          format: STRUCTURAL_FORMAT,
          additions: result.summary.added,
          deletions: result.summary.removed,
          changes: result as unknown as object,
        },
      })
      .catch(() => {
        /* unique race with a concurrent compare — cache row already exists */
      });

    return result;
  }

  /** Revision-scoped tag/relation changes for merge-request impact, without the embedding read. */
  async impactFacts(
    workspaceId: string,
    documentId: string,
    fromRevisionId: string | null,
    toRevisionId: string,
  ): Promise<MergeRequestImpactFacts> {
    const relations = await this.graph.getDocumentRelations(workspaceId, documentId);
    const diff = revisionFactDiff(relations, fromRevisionId, toRevisionId);
    const tags = (changes: SemanticRelationChange[]) =>
      changes.filter((r) => r.type === 'TAGGED_WITH').map((r) => r.targetKey).sort();
    const typed = (changes: SemanticRelationChange[]) => changes.filter((r) => r.type !== 'TAGGED_WITH');
    return {
      tagsAdded: tags(diff.relations.added),
      tagsRemoved: tags(diff.relations.removed),
      relationsAdded: typed(diff.relations.added),
      relationsRemoved: typed(diff.relations.removed),
    };
  }

  /**
   * Semantic diff (plan.md §8): compare the graph projections the two
   * revisions asserted. Phase 3 covers deterministic sources (frontmatter
   * relation edges + relation-derived entities) plus the embedding-shift
   * score; LLM-extracted entities/relations arrive in Phase 4.
   */
  private async semanticOf(
    workspaceId: string,
    documentId: string,
    from: RevisionWithBranch,
    to: RevisionWithBranch,
  ): Promise<SemanticDiff> {
    const relations = await this.graph.getDocumentRelations(workspaceId, documentId);
    return {
      ...revisionFactDiff(relations, from.id, to.id),
      embeddingShift: await this.graph.revisionEmbeddingShift(workspaceId, from.id, to.id),
    };
  }

  private async getComparableRevision(documentId: string, revisionId: string): Promise<RevisionWithBranch> {
    const rev = await this.prisma.documentRevision.findUnique({
      where: { id: revisionId },
      include: { branch: true },
    });
    if (!rev || rev.documentId !== documentId) {
      throw new NotFoundException(t('error.revision.notFoundOnDocument', { revisionId, documentId }));
    }
    if (!rev.contentHash) {
      throw new BadRequestException(
        t('error.revision.notComparable', { id: revisionId, status: t(`status.revision.${rev.status}`) }),
      );
    }
    return rev;
  }

  private toRef(r: RevisionWithBranch): CompareRevisionRef {
    return {
      revisionId: r.id,
      revisionNumber: r.revisionNumber,
      branch: r.branch?.name ?? null,
      contentHash: r.contentHash,
    };
  }
}

type FactRelation = Pick<DocumentRelation, 'revisionId' | 'type' | 'targetKey' | 'extractor' | 'confidence'>;

/** The graph facts two revisions assert, shared by the semantic and merge-request impact reads. */
function revisionFactDiff(
  relations: readonly FactRelation[],
  fromRevisionId: string | null,
  toRevisionId: string,
): Omit<SemanticDiff, 'embeddingShift'> {
  const keyOf = (r: { type: string; targetKey: string }) => `${r.type}|${r.targetKey}`;
  const fromRels = new Map(
    relations.filter((r) => fromRevisionId !== null && r.revisionId === fromRevisionId).map((r) => [keyOf(r), r]),
  );
  const toRels = new Map(relations.filter((r) => r.revisionId === toRevisionId).map((r) => [keyOf(r), r]));
  const toChange = (r: FactRelation): SemanticRelationChange => ({
    type: r.type,
    targetKey: r.targetKey,
    extractor: r.extractor,
    confidence: r.confidence,
  });
  const added = [...toRels.values()].filter((r) => !fromRels.has(keyOf(r))).map(toChange);
  const removed = [...fromRels.values()].filter((r) => !toRels.has(keyOf(r))).map(toChange);
  const fromEntities = new Set([...fromRels.values()].map((r) => r.targetKey));
  const toEntities = new Set([...toRels.values()].map((r) => r.targetKey));
  return {
    entities: {
      added: [...toEntities].filter((k) => !fromEntities.has(k)).sort(),
      removed: [...fromEntities].filter((k) => !toEntities.has(k)).sort(),
    },
    relations: { added, removed },
  };
}

/** A unified line diff as the contract's hunks, with the added/deleted line counts. */
function toHunks(fromText: string, toText: string): { additions: number; deletions: number; hunks: DiffHunk[] } {
  const patch = structuredPatch('content.md', 'content.md', fromText, toText, undefined, undefined, {
    context: 3,
  });

  let additions = 0;
  let deletions = 0;
  const hunks: DiffHunk[] = patch.hunks.map((h) => {
    let oldLine = h.oldStart;
    let newLine = h.newStart;
    const lines: DiffLine[] = [];
    for (const raw of h.lines) {
      const marker = raw[0];
      const text = raw.slice(1);
      if (marker === '+') {
        additions += 1;
        lines.push({ kind: 'added', new: newLine++, text });
      } else if (marker === '-') {
        deletions += 1;
        lines.push({ kind: 'deleted', old: oldLine++, text });
      } else if (marker === '\\') {
        // "\ No newline at end of file" — metadata, not content.
        continue;
      } else {
        lines.push({ kind: 'context', old: oldLine++, new: newLine++, text });
      }
    }
    return {
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      lines,
    };
  });
  const last = hunks.at(-1);
  if (last && last.newLines > 0) {
    const count = toText.split('\n').length - Number(toText.endsWith('\n'));
    const remaining = count - (last.newStart + last.newLines - 1);
    if (remaining > 0) last.trailingContext = remaining;
  }
  return { additions, deletions, hunks };
}
