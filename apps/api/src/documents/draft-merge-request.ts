import { internalWrite } from './write-authority.js';
import type { MergeRequestProvenance } from '@knowledge/contracts';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { DocumentsService } from './documents.service.js';
import type { MergeRequestsService } from './merge-requests.service.js';

/** The services a draft needs to become a merge request. Passed in, not injected: this is a function, not a provider. */
export interface DraftMergeRequestDeps {
  prisma: PrismaService;
  documents: DocumentsService;
  mergeRequests: MergeRequestsService;
}

interface DraftPage {
  documentId: string;
  /** The COMPLETE new file — frontmatter included. Callers compose it; nothing here puts it back. */
  markdown: string;
  contentType?: string;
  titleChange?: { from: string; to: string };
  /** When the caller composed from a live revision, refuse a fork from a newer head. */
  expectedHeadRevisionId?: string;
}

export interface DraftMergeRequestInput extends DraftPage {
  /** Other authorized pages in the same project targeting the same default branch. */
  additionalPages?: DraftPage[];
  /** The branch the draft lands on. Unique per draft — `agent/<key>-<ts>`, `report/<issueId8>-<ts>`. */
  branch: string;
  title: string;
  description: string;
  /** Who the branch, revision and merge request are attributed to. */
  userId: string;
  /**
   * Runs inside the transaction once the merge request exists, for a caller
   * that must record the id in the same commit — a finding's `mergeRequestId`,
   * an issue's `merge_request_id`. A failure here rolls the whole draft back.
   */
  onCreated?: (mergeRequestId: string, number: number) => Promise<void>;
  /** Who opened it when a person did not (issue #73): `agent` for a finding, `captured` for a capture or a chat save. */
  provenance?: MergeRequestProvenance;
  /** The `knowledge_captures` row, for a capture's merge request. */
  captureId?: string;
  /**
   * The page was created head-less for this draft and is nothing until it
   * merges (#73, Option A): mark it so every list leaves it out until then.
   */
  newPage?: boolean;
}

/**
 * A body that already exists becomes a merge request: branch, revision, bytes,
 * finalize, open — in one transaction, as one person (docs/features/20, 35, 38).
 *
 * The first page anchors the merge request. The same branch name on every
 * page in a project resolves to one project branch, so write all revisions
 * before opening the request.
 *
 * Everything commits together. The merge request id used to be written back
 * after `mergeRequests.create` had committed, so a failure in between left a
 * claimed finding beside an orphaned merge request nothing pointed at. The
 * model call (where a caller makes one) stays OUTSIDE: it routinely takes tens
 * of seconds, and no Postgres transaction should be held open across it.
 */
export async function openDraftMergeRequest(deps: DraftMergeRequestDeps, input: DraftMergeRequestInput): Promise<string> {
  return deps.prisma.withTransaction(
    async () => {
      const pages = [input, ...(input.additionalPages ?? [])];
      const proposedTitles: Record<string, { from: string; to: string }> = {};
      for (const page of pages) {
        if (page.titleChange) proposedTitles[page.documentId] = page.titleChange;
        await deps.documents.createBranch(page.documentId, { name: input.branch });
        const revision = await deps.documents.writeRevision(
          page.documentId,
          {
            text: page.markdown,
            branch: input.branch,
            message: input.title,
            contentType: page.contentType ?? 'text/markdown',
            // A title-only edit still needs a source head of its own for review and merge gates.
            dedupe: !page.titleChange,
            expectedHeadRevisionId: page.expectedHeadRevisionId,
          },
          internalWrite('proposal'),
          input.userId,
        );
        if (pages.length > 1 && revision.deduplicated) {
          throw new Error(`Page ${page.documentId} is unchanged. No merge request was opened. Retry with only the changed pages.`);
        }
      }

      const mr = await deps.mergeRequests.create(
        input.documentId,
        { sourceBranch: input.branch, title: input.title, description: input.description.slice(0, 4_000) || undefined },
        input.userId,
        {
          provenance: input.provenance,
          captureId: input.captureId,
          proposedTitles: Object.keys(proposedTitles).length ? proposedTitles : undefined,
        },
      );
      // A page moving to another project after preflight would leave its
      // revision on a different branch. Roll back instead of proposing a subset.
      if (pages.length > 1 && mr.mergeRequest.pageCount !== pages.length) {
        throw new Error('The project branch does not contain all proposed pages. Check their projects and retry.');
      }
      const mergeRequestId = mr.mergeRequest.mergeRequestId;
      if (input.newPage) {
        await deps.prisma.document.update({ where: { id: input.documentId }, data: { pendingMergeRequestId: mergeRequestId } });
      }
      if (input.onCreated) await input.onCreated(mergeRequestId, mr.mergeRequest.number);
      return mergeRequestId;
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}
