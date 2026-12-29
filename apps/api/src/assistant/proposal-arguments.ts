// Bound the number of revision writes in one draft transaction.
export const MAX_PROPOSAL_PAGES = 20;

interface ProposalPage {
  documentId: string;
  markdown?: string;
  documentTitle?: string;
}

const RETRY =
  'Find missing IDs with search_knowledge. Read each page with read_document, then retry propose_update with ' +
  '{"title":"MR title","pages":[{"documentId":"UUID from read_document","markdown":"full edited body"}]}. ' +
  'For a rename, supply documentTitle and omit markdown to keep the body. ' +
  'Include all related edits in pages. Do not retry with only title and description.';

/** Pure shape check shared by the turn budget and the authorized executor.
 * Keep accepting the original top-level single-page arguments on execution. */
export function proposalArguments(args: Record<string, unknown>): { title: string; pages: ProposalPage[] } | string {
  const title = typeof args?.title === 'string' ? args.title.trim().slice(0, 300) : '';
  if (!title) return 'Missing merge request title. ' + RETRY;
  if (args.pages !== undefined && (args.documentId !== undefined || args.markdown !== undefined || args.documentTitle !== undefined)) {
    return 'Put all page fields inside pages. ' + RETRY;
  }
  const pages = args.pages === undefined ? [args] : args.pages;
  if (!Array.isArray(pages) || !pages.length || pages.length > MAX_PROPOSAL_PAGES) {
    return `Provide between 1 and ${MAX_PROPOSAL_PAGES} pages per merge request. ` + RETRY;
  }
  for (const [index, page] of pages.entries()) {
    if (typeof page?.documentId !== 'string' || !page.documentId.trim()) {
      return `pages[${index}] needs a documentId. ` + RETRY;
    }
    if (page.markdown === undefined && page.documentTitle === undefined) {
      return `pages[${index}] needs markdown or a changed documentTitle. ` + RETRY;
    }
    if (page.markdown !== undefined && (typeof page.markdown !== 'string' || !page.markdown.trim())) {
      return `pages[${index}] needs non-empty markdown or a rename without markdown. ` + RETRY;
    }
    if (page.documentTitle !== undefined &&
        (typeof page.documentTitle !== 'string' || !page.documentTitle.trim() || page.documentTitle.length > 300)) {
      return `pages[${index}].documentTitle must be a non-empty page title of at most 300 characters. ` + RETRY;
    }
  }
  return { title, pages };
}
