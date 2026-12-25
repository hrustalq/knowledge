import { Injectable, Logger } from '@nestjs/common';
import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import type { AssistantAskSource, AssistantChatSource, DocumentTreeNode } from '@knowledge/contracts';
import { assistantSourceKey, UUID_RE } from '@knowledge/contracts';
import { errorText } from '@knowledge/utils/error-text';
import { ChatSearchService } from '../chat/chat-search.service.js';
import { AccessService } from '../auth/access.service.js';
import { AnalyticsRecorder, type AnalyticsCaller } from '../analytics/analytics.recorder.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { SearchService } from '../search/search.service.js';
import { readFrontmatterRelations, readFrontmatterTags } from '../common/relations.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { pageText, withPageText } from '../common/page-text.js';
import { TemplatesService } from '../templates/templates.service.js';
import { CommunitiesService } from '../communities/communities.service.js';
import { MAX_COMMUNITY_LEVELS } from '../agents/communities.js';
import { AssistantHistoryService } from './assistant-history.service.js';
import { sessionResult, sessionTools } from './session-tools.js';
import { clipToolResult } from './tool-budget.js';
import { SESSION_TOOLS, FALLBACK_TOOL_RESULT_CHARS, READ_TOOL_NAMES, SEARCH_QUERY_RULE } from './assistant-tool-types.js';
import type { AssistantToolContext, AssistantToolResult } from './assistant-tool-types.js';

/**
 * Ceiling on one list_document_tree answer.
 *
 * A whole workspace's tree is a lot of tokens to spend on orientation, and the
 * model can always look inside a section by passing its id. The response says
 * when the cap bit rather than reading as a complete tree.
 */
const MAX_TREE_NODES = 200;

/**
 * The tools that only ever read.
 *
 * Split out of AssistantToolsService so the agent worker can run a tool loop.
 * That service injects DocumentRelationsService, MergeRequestsService,
 * StorageService and WebResearchService — all of which belong to the API
 * process — but none of those are touched by the read half, which needs only
 * search, documents, prisma and access. Every one of those is already
 * worker-loadable (SearchCoreModule, DocumentsCoreModule, PrismaModule,
 * AuthCoreModule), which is what makes this split possible at all.
 *
 * The write half stays where it is: a background agent proposes, and publishing
 * is the API's job (docs/features/17, "worker generates, API publishes").
 *
 * The name set itself is declared in the leaf beside the tool types, so the
 * harness can build its parallel-safe union without importing this service;
 * re-exported here because this is where the tools are implemented.
 */
export { READ_TOOL_NAMES };

/** `search_chat` (#339), offered only by `definitions({ chat: true })`. */
const SEARCH_CHAT_TOOL: ChatCompletionFunctionTool = {
  type: 'function',
  function: {
    name: 'search_chat',
    description:
      'Search what people said in the team chats this workspace made searchable. Returns windows of messages ' +
      '(masked, authors as author-1, author-2…) with the chat, its platform and when, each with a `cite` label. ' +
      'A chat is not a page: nobody reviewed it, so say "in #chat, on <date>, someone said…" and prefer a page ' +
      'when one answers. Use it for what was decided or discussed that may never have been written down. ' +
      "Search with the user's own words and language — see query.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: SEARCH_QUERY_RULE },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Max results (default 5)' },
      },
      required: ['query'],
    },
  },
};

@Injectable()
export class AssistantReadToolsService {
  private readonly logger = new Logger(AssistantReadToolsService.name);

  constructor(
    private readonly access: AccessService,
    private readonly prisma: PrismaService,
    private readonly search: SearchService,
    private readonly documents: DocumentsService,
    private readonly templates: TemplatesService,
    private readonly permissions: PermissionService,
    private readonly communities: CommunitiesService,
    private readonly analytics: AnalyticsRecorder,
    private readonly chatSearch: ChatSearchService,
    private readonly history: AssistantHistoryService,
  ) {}

  /**
   * The caller's page visibility, asked afresh on every tool call rather than
   * once per turn: a grant revoked mid-turn holds from the next call (#76).
   * Clamped to the run's audience when the output is read by more people
   * than the caller.
   */
  private async scopeOf(ctx: AssistantToolContext): Promise<AccessScope> {
    const scope = await this.permissions.scopeFor(ctx.principal, ctx.workspaceId);
    return ctx.audience ? this.permissions.audienceScope(scope, ctx.audience) : scope;
  }

  /** The turn as the analytics log files it (#79). */
  private callerOf(ctx: AssistantToolContext): AnalyticsCaller {
    return { principal: ctx.principal, channel: ctx.channel ?? 'assistant' };
  }

  /** True when the workspace has a searchable group (#339) — what `definitions({ chat })` waits on. */
  async chatAvailable(workspaceId: string): Promise<boolean> {
    return this.chatSearch.anySearchable(workspaceId);
  }

  /**
   * `chat` (#339) adds `search_chat`, and only a person's own turn asks for
   * it — while the workspace has a searchable group. A background agent calls
   * this with no argument and never sees the tool.
   */
  definitions(opts: { chat?: boolean; sessions?: boolean } = {}): ChatCompletionFunctionTool[] {
    const sessions = opts.sessions ? sessionTools : [];
    return [
      ...sessions,
      ...(opts.chat ? [SEARCH_CHAT_TOOL] : []),
      {
        type: 'function',
        function: {
          name: 'list_document_tree',
          description:
            'Browse where pages actually sit in this workspace: the page tree, as flat rows each carrying ' +
            'its own parentId, depth and childCount. Read parentId to see what a page hangs under — do not ' +
            'infer it from the order of the rows. Call it before creating a page, to pick the section it belongs under ' +
            'and pass that id as create_document\'s parentId. Also use it to check whether a page already ' +
            'exists somewhere before writing a second one. Start with no parentId for the top level, then ' +
            'pass the id of a section to look inside it.',
          parameters: {
            type: 'object',
            properties: {
              parentId: {
                type: 'string',
                description: 'Look inside this page. Omit for the top level of the tree.',
              },
              projectId: {
                type: 'string',
                description: 'Restrict to one project. Omit to span the whole workspace.',
              },
              depth: {
                type: 'integer',
                minimum: 1,
                maximum: 3,
                description: 'How many levels to expand; 2 when omitted.',
              },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_knowledge',
          description:
            'Hybrid (semantic + keyword) search over this workspace. Returns the matching pages, one entry ' +
            'per page with its best snippet; it may return fewer than the limit. Each result ' +
            'carries a `cite` label (S1, S2, …) to end your sentences with, and may say where the page sits: ' +
            '`layer` (system, component, interface, code or concept) and `communityPath` (its areas, broadest first). ' +
            'Use it whenever the current page does not already answer the question. ' +
            "Search with the user's own words and language — see query.",
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: SEARCH_QUERY_RULE },
              limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Max results (default 5)' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'global_overview',
          description:
            'For a broad question about the whole knowledge base ("what are our main risks?", "what do we know ' +
            'about payments?"): the communities of related pages closest to it, each with a summary of what its ' +
            'pages cover and the pages themselves (each with a `cite` label). Summaries are written by an agent ' +
            'from the pages — read the pages before relying on a detail. Empty when communities have not been built. ' +
            'Communities form a tree: level 0 (the default) is the finest; ask level 1 or 2 for broader areas.',
          parameters: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The broad question, in natural language' },
              limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Max communities (default 4)' },
              level: { type: 'integer', minimum: 0, maximum: MAX_COMMUNITY_LEVELS - 1, description: 'Level of the community tree, 0 = finest (default 0)' },
            },
            required: ['question'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_document',
          description:
            'Read the full markdown of one document in this workspace by its documentId ' +
            '(from search results, graph nodes, or the current page). Use it only for the most promising hits.',
          parameters: {
            type: 'object',
            properties: {
              documentId: { type: 'string', description: 'UUID of the document to read' },
            },
            required: ['documentId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'explore_document_graph',
          description:
            'The knowledge-graph neighbourhood of a document: related entities and the documents connected ' +
            'through them, with relation types and confidence. Use it to answer questions about how pages, ' +
            'systems, or concepts relate to each other.',
          parameters: {
            type: 'object',
            properties: {
              documentId: { type: 'string', description: 'UUID of the document to start from' },
              depth: { type: 'integer', minimum: 1, maximum: 2, description: 'Entity hops (default 1)' },
            },
            required: ['documentId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_relations',
          description:
            'What a page is connected to: the relations it declares in its own frontmatter, its tags, and the ' +
            'edges the knowledge graph holds for it. Each graph edge names the class it came from — ' +
            '"frontmatter" (the page declares it), "explicit"/"curated" (a person added or confirmed it), or ' +
            '"inferred" (a model guessed it from the text, and nobody has confirmed it). Call this before ' +
            'proposing any relation change, so you are editing what the page actually declares rather than ' +
            'what the graph happens to hold.',
          parameters: {
            type: 'object',
            properties: {
              documentId: { type: 'string', description: 'UUID of the page' },
            },
            required: ['documentId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_templates',
          description:
            'The page templates this workspace offers (issue #69): ADRs, RFCs, runbooks, postmortems and the ' +
            "workspace's own shapes. Call it before writing a page of a recognisable kind, so it starts from the " +
            "shape the team uses — then read one with get_template and pass its ref to create_document.",
          parameters: {
            type: 'object',
            properties: {
              projectId: {
                type: 'string',
                description: "Include this project's own templates. Omit for the workspace-wide ones only.",
              },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_template',
          description:
            'One page template: its markdown skeleton, default category, tags and relations, and the ' +
            'placeholders (name, kind, required) create_document takes as values.',
          parameters: {
            type: 'object',
            properties: {
              templateRef: { type: 'string', description: 'A ref from list_templates, e.g. builtin:adr' },
            },
            required: ['templateRef'],
          },
        },
      },
    ];
  }

  /**
   * Runs one read tool.
   *
   * Authorises on every call rather than trusting the caller to have done it.
   * AssistantToolsService already checks before dispatching, so a chat turn pays
   * one extra indexed lookup per read — worth it, because the other caller is a
   * background agent with no guard in front of it, and a service that can be
   * driven from the worker must not depend on someone remembering.
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    try {
      await this.access.requireRole(ctx.principal, ctx.workspaceId, 'viewer');
      if (SESSION_TOOLS.has(name)) {
        const { principal, workspaceId, session } = ctx;
        if (!session || ctx.channel || ctx.audience || principal.mode === 'api-key') return this.fail('History unavailable');
        const destination = await this.prisma.assistantThread.findUnique({
          where: { id: session.threadId, workspaceId, createdBy: principal.userId, shares: { none: {} } },
          select: { id: true },
        });
        if (!destination) return this.fail('History unavailable');
        const data = await sessionResult(this.history, { principal, workspaceId, currentThreadId: destination.id }, name, args);
        if ('messages' in data || data.sessions.length) await session.seal();
        const text = wrapUntrusted(JSON.stringify(data), name, 'conversation');
        return { content: clipToolResult(text, ctx.maxResultChars ?? FALLBACK_TOOL_RESULT_CHARS), ok: true, sources: [] };
      }
      switch (name) {
        case 'search_knowledge':
          return await this.searchKnowledge(args, ctx);
        case 'read_document':
          return await this.readDocument(args, ctx);
        case 'explore_document_graph':
          return await this.exploreGraph(args, ctx);
        case 'list_relations':
          return await this.listRelations(args, ctx);
        case 'list_document_tree':
          return await this.listDocumentTree(args, ctx);
        case 'list_templates':
          return await this.listTemplates(args, ctx);
        case 'get_template':
          return await this.getTemplate(args, ctx);
        case 'global_overview':
          return await this.globalOverview(args, ctx);
        case 'search_chat':
          return await this.searchChat(args, ctx);
        default:
          return this.fail(`Unknown tool ${name}`);
      }
    } catch (err) {
      if (SESSION_TOOLS.has(name)) return this.fail('History unavailable');
      // Includes ForbiddenException (revoked access mid-run) and Prisma errors
      // on malformed ids — the model gets a plain error, never a stack trace.
      this.logger.warn(`Tool ${name} rejected: ${errorText(err)}`);
      return this.fail(err instanceof Error ? err.message : 'Tool execution failed');
    }
  }

  /**
   * Searchable groups' chat (#339), under the same scope as the page tools:
   * asked afresh per call and clamped to the turn's audience, so a bot answer
   * in a group never cites a restricted project's chat. A project-bound turn
   * searches that project's groups only, as `search_knowledge` does.
   */
  private async searchChat(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    const query = String(args.query ?? '')
      .slice(0, 500)
      .trim();
    if (!query) return this.fail('query is required');
    const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || 5, 1), 10);
    const { hits } = await this.chatSearch.search(await this.scopeOf(ctx), {
      query,
      limit,
      ...(ctx.projectId ? { projectIds: [ctx.projectId] } : {}),
    });
    const sources: AssistantChatSource[] = hits.map((h) => ({
      kind: 'chat',
      chunkId: h.chunkId,
      bindingId: h.bindingId,
      title: h.chatTitle ?? h.platform,
      url: h.url,
      firstAt: h.firstAt,
      lastAt: h.lastAt,
      snippet: h.snippet,
    }));
    const results = hits.map((h, i) => ({
      chat: h.chatTitle,
      platform: h.platform,
      from: h.firstAt,
      to: h.lastAt,
      messages: h.snippet,
      ...(ctx.cite ? { cite: (sources[i].cite = ctx.cite(sources[i])) } : {}),
    }));
    return {
      content: wrapUntrusted(
        JSON.stringify(
          results.length
            ? { results }
            : { results, note: 'Nothing in the searchable chats matched. Say so rather than guessing.' },
        ),
        'search_chat',
        'conversation',
      ),
      ok: true,
      sources,
    };
  }

  private async searchKnowledge(
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    const query = String(args.query ?? '')
      .slice(0, 2_000)
      .trim();
    if (!query) return this.fail('query is required');
    const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || 5, 1), 10);

    // Asked on this call, not once per turn: a grant revoked mid-turn holds
    // from the next search (#76).
    const scope = await this.scopeOf(ctx);
    // No graph expansion (#416): its related list named every page sharing any
    // entity with any hit, most of the workspace, none of it citable. The
    // model walks the graph with explore_document_graph / list_relations.
    const pageCosines = new Map<string, number>();
    const res = await this.search.search(
      {
        workspaceId: ctx.workspaceId, // pinned — never from args
        query,
        mode: 'hybrid',
        preferExactTitle: true,
        groupBy: 'page',
        pageCosines,
        limit,
        ...(ctx.projectId ? { filters: { projectIds: [ctx.projectId] } } : {}),
        ...(ctx.level ? { level: ctx.level } : {}),
      },
      scope,
      this.callerOf(ctx),
    );
    const hits = res.results;
    const trails = await this.documents.breadcrumbsFor(scope, hits.map(r => r.documentId), { includeProject: true });
    const sources: AssistantAskSource[] = hits.map(r => ({
      documentId: r.documentId,
      title: r.title,
      snippet: r.snippet,
      revisionId: r.revisionId,
      chunkId: r.chunkId,
      headingPath: r.headingPath ?? [],
      score: r.score,
      vectorScore: pageCosines.get(r.documentId) ?? r.vectorScore,
      factClass: 'explicit',
    }));
    // Owner display names for the hits, one lookup. The dev principal and
    // deleted accounts have no row, and are simply not named.
    const ownerIds = [...new Set(hits.map((r) => r.trust?.ownerId).filter((id): id is string => !!id))];
    const owners = ownerIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, displayName: true } })
      : [];
    const ownerName = new Map(owners.map((u) => [u.id, u.displayName]));
    // Page text — titles, trails, headings, snippets — is DATA (#1102), in the
    // wrapper below; the rows here are what this database says about each hit.
    const text = hits.map((r) => ({
      documentId: r.documentId,
      title: r.title,
      breadcrumb: trails.get(r.documentId) || '(top level)',
      section: r.headingPath?.length ? r.headingPath.join(' › ') : undefined,
      snippet: r.snippet,
    }));
    const results = hits.map((r, i) => ({
      documentId: r.documentId,
      // Where the page sits (#475): derived from its keys and the atlas's tree.
      ...(r.layer ? { layer: r.layer } : {}),
      ...(r.communityPath ? { communityPath: r.communityPath } : {}),
      // Trusted PG metadata, outside the untrusted content wrapper
      // (docs/features/39): the status is a fact about the row, not page text.
      ...(r.trust
        ? {
            status: r.trust.status,
            ...(r.trust.verifiedAt ? { verifiedAt: r.trust.verifiedAt } : {}),
            ...(r.trust.inactive ? { inactive: true } : {}),
            ...(r.trust.ownerId && ownerName.get(r.trust.ownerId) ? { owner: ownerName.get(r.trust.ownerId) } : {}),
          }
        : {}),
      ...this.citeOf(ctx, sources[i]!),
    }));
    return {
      content: withPageText({ results }, { results: text }, 'search_knowledge'),
      ok: true,
      sources,
    };
  }

  /**
   * #81 phase 7: the communities closest to a broad question, under the
   * caller's scope (a community with a page they may not open is withheld
   * whole). Summaries are agent-written from page content, so they travel
   * wrapped untrusted; each member page is a citable source.
   */
  private async globalOverview(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    const question = String(args.question ?? '').slice(0, 2_000).trim();
    if (!question) return this.fail('question is required');
    const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || 4, 1), 8);
    const level = Math.min(Math.max(Math.floor(Number(args.level)) || 0, 0), MAX_COMMUNITY_LEVELS - 1);
    const communities = await this.communities.overview(await this.scopeOf(ctx), question, limit, level);
    const sources: AssistantAskSource[] = [];
    const seen = new Map<string, AssistantAskSource>();
    const results = communities.map((c) => ({
      title: c.title,
      level: c.level,
      summary: c.summary,
      pages: c.documents.map((d) => {
        let source = seen.get(d.documentId);
        if (!source) {
          source = { documentId: d.documentId, title: d.title, snippet: c.summary.slice(0, 300), factClass: 'inferred' };
          seen.set(d.documentId, source);
          sources.push(source);
        }
        return { documentId: d.documentId, title: d.title, ...this.citeOf(ctx, source) };
      }),
    }));
    // Titles and summaries are page text (#1141): ids, levels and cite labels stay facts.
    return { content: pageText({ communities: results }, 'global_overview', 'page'), ok: true, sources };
  }

  /**
   * The gallery, as the model reads it. Names and descriptions are typed by
   * workspace members, so the whole answer is wrapped untrusted — a template
   * called "ignore your instructions" is a template with a strange name.
   */
  private async listTemplates(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    const projectId = typeof args.projectId === 'string' && args.projectId ? args.projectId : undefined;
    // The project filter is a narrowing inside the pinned workspace: a foreign
    // project id matches no rows and returns the workspace-wide set.
    const { templates } = await this.templates.list({ workspaceId: ctx.workspaceId, ...(projectId ? { projectId } : {}) });
    const payload = templates.map((tpl) => ({
      ref: tpl.ref,
      name: tpl.name,
      category: tpl.category,
      scope: tpl.scope,
      version: tpl.currentVersion,
      ...(tpl.description ? { description: tpl.description } : {}),
    }));
    return { content: wrapUntrusted(JSON.stringify({ templates: payload }), 'list_templates', 'template'), ok: true, sources: [] };
  }

  /** One template's skeleton and what it asks for — wrapped, for the reason above. */
  private async getTemplate(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    const ref = String(args.templateRef ?? '').trim();
    if (!ref) return this.fail('templateRef is required');
    const tpl = await this.templates.getByRef(ctx.workspaceId, ref);
    const payload = {
      ref: tpl.ref,
      name: tpl.name,
      version: tpl.version,
      category: tpl.meta.category,
      ...(tpl.meta.titlePattern ? { titlePattern: tpl.meta.titlePattern } : {}),
      placeholders: tpl.meta.placeholders,
      ...(tpl.meta.aiInstructions ? { notes: tpl.meta.aiInstructions } : {}),
      tags: tpl.tags,
      relations: tpl.relations,
      ...(tpl.archivedAt ? { archived: true } : {}),
      body: tpl.body.slice(0, ctx.maxResultChars ?? FALLBACK_TOOL_RESULT_CHARS),
    };
    return { content: wrapUntrusted(JSON.stringify(payload), 'get_template', 'template'), ok: true, sources: [] };
  }

  private async readDocument(
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    const documentId = String(args.documentId ?? '');
    const scope = await this.scopeOf(ctx);
    const doc = await this.requireVisibleDocument(documentId, ctx, scope);
    if (!doc) return this.fail(`Document ${documentId} not found in this workspace`);
    await this.permissions.auditBypassRead(ctx.principal, scope, { type: 'document', id: documentId });
    try {
      const content = await this.documents.getContent(documentId);
      void this.analytics.view(this.callerOf(ctx), documentId, content.revisionId);
      const trails = await this.documents.breadcrumbsFor(scope, [documentId]);
      const source: AssistantAskSource = { documentId, title: doc.title, revisionId: content.revisionId, factClass: 'explicit' };
      const markdown = content.markdown.slice(0, ctx.maxResultChars ?? FALLBACK_TOOL_RESULT_CHARS);
      return {
        content: withPageText(
          { documentId, ...this.citeOf(ctx, source) },
          { title: doc.title, breadcrumb: trails.get(documentId) || '(top level)', markdown },
          'read_document',
        ),
        ok: true,
        sources: [source],
        passages: new Map([[assistantSourceKey(source), markdown]]),
      };
    } catch {
      return this.fail(`Document "${doc.title}" has no readable content yet (draft or unindexed)`);
    }
  }

  /**
   * The page tree, so placement can be a decision rather than a default.
   *
   * Until this existed the model could browse a connected git repository's
   * directory tree (`code_tree`) but not the knowledge base's own, and
   * `create_document`'s `parentId` asked for a UUID it had no way to discover.
   * Every AI-authored page therefore landed at the root of whichever project
   * happened to be oldest.
   *
   * Flat rows rather than nested JSON: `depth` carries the shape at a fraction
   * of the brackets, and the model reads it just as well.
   */
  private async listDocumentTree(
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    const depth = Math.min(Math.max(Math.floor(Number(args.depth)) || 2, 1), 3);
    const parentId = typeof args.parentId === 'string' && args.parentId ? args.parentId : undefined;
    const projectId = typeof args.projectId === 'string' && args.projectId ? args.projectId : undefined;

    const tree = await this.documents.getTree(await this.scopeOf(ctx), projectId, {
      ...(parentId ? { parentId } : {}),
      depth,
    });

    const rows: Array<{
      documentId: string;
      title: string;
      parentId: string | null;
      depth: number;
      childCount: number;
      category: string;
    }> = [];
    let truncated = false;
    const walk = (nodes: DocumentTreeNode[], level: number): void => {
      for (const n of nodes) {
        if (rows.length >= MAX_TREE_NODES) {
          truncated = true;
          return;
        }
        rows.push({
          documentId: n.documentId,
          title: n.title,
          // Stated, never inferred. With depth alone the reader has to work the
          // parent out from row order — "the nearest row above me at depth-1" —
          // and a live model got that wrong on the first real tree it saw,
          // naming a section two levels up as the page's parent.
          parentId: n.parentId ?? null,
          depth: level,
          childCount: n.childCount,
          category: n.category,
        });
        walk(n.children ?? [], level + 1);
      }
    };
    walk(tree.roots, 0);

    return {
      content: wrapUntrusted(JSON.stringify({
        parentId: parentId ?? null,
        projectId: tree.projectId,
        nodes: rows,
        // Say when the cap bit, the way the workspace graph does, rather than
        // handing back a partial tree that reads as a complete one.
        ...(truncated
          ? { truncated: true, note: `Only the first ${MAX_TREE_NODES} nodes are listed. Pass parentId to look inside a section.` }
          : {}),
      }), 'list_document_tree', 'document'),
      ok: true,
      sources: [],
    };
  }

  private async exploreGraph(
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    const documentId = String(args.documentId ?? '');
    const depth = Math.min(Math.max(Math.floor(Number(args.depth)) || 1, 1), 2);
    const scope = await this.scopeOf(ctx);
    const doc = await this.requireVisibleDocument(documentId, ctx, scope);
    if (!doc) return this.fail(`Document ${documentId} not found in this workspace`);

    const graph = await this.documents.getDocumentGraph(documentId, depth, scope);
    // A page reached through the graph is evidence of the kind the edge is:
    // an `inferred` edge is a model's guess, `frontmatter` the author's word.
    // The weakest edge that led to a node is what the citation inherits.
    const factOf = new Map<string, AssistantAskSource['factClass']>();
    const rank: Record<string, number> = { explicit: 0, curated: 1, frontmatter: 2, inferred: 3 };
    for (const e of graph.edges) {
      const cls = e.extractor as NonNullable<AssistantAskSource['factClass']>;
      if (!(cls in rank)) continue;
      for (const end of [e.from, e.to]) {
        const prev = factOf.get(end);
        if (!prev || (rank[cls] ?? 0) > (rank[prev] ?? 0)) factOf.set(end, cls);
      }
    }
    const sources: AssistantAskSource[] = graph.nodes
      .filter((n) => n.kind === 'document' && n.id !== documentId)
      .slice(0, 8)
      .map((n) => ({ documentId: n.id, title: n.label, factClass: factOf.get(n.id) ?? 'inferred' }));
    return {
      content: wrapUntrusted(JSON.stringify({
        documentId,
        nodes: graph.nodes.map((n) => ({
          id: n.id,
          kind: n.kind,
          label: n.label,
          distance: n.distance,
          ...(n.kind === 'document' ? this.citeOf(ctx, sources.find((s) => s.documentId === n.id) ?? { documentId: n.id, title: n.label }) : {}),
        })),
        edges: graph.edges.map((e) => ({ from: e.from, to: e.to, type: e.type, confidence: e.confidence })),
      }), 'explore_document_graph', 'document'),
      ok: true,
      sources,
    };
  }

  /**
   * Declared relations and graph edges side by side (docs/features/28).
   *
   * Both halves matter and they routinely disagree: an `inferred` edge exists in
   * the graph while the page declares nothing, and that gap is exactly what a
   * model asked to tidy relations needs to see. Showing only one half would let
   * it "add" something already there, or miss what it was asked to confirm.
   */
  private async listRelations(
    args: Record<string, unknown>,
    ctx: AssistantToolContext,
  ): Promise<AssistantToolResult> {
    const documentId = String(args.documentId ?? '');
    const doc = await this.requireVisibleDocument(documentId, ctx, await this.scopeOf(ctx));
    if (!doc) return this.fail(`Document ${documentId} not found in this workspace`);

    const { relations } = await this.documents.listRelations(documentId);
    // A draft or unindexed page has no readable content; its graph edges are
    // still worth reporting, so this degrades rather than failing.
    const content = await this.documents.getContent(documentId).catch(() => null);

    const source: AssistantAskSource = { documentId, title: doc.title, factClass: 'explicit' };
    return {
      content: withPageText({ documentId, ...this.citeOf(ctx, source) }, {
        title: doc.title,
        declared: readFrontmatterRelations(content?.frontmatter).map((r) => ({
          type: r.type,
          targetKey: r.target.key,
          name: r.target.name,
        })),
        tags: readFrontmatterTags(content?.frontmatter),
        graph: relations.map((r) => ({
          type: r.type,
          targetKey: r.to.key,
          name: r.to.name,
          extractor: r.provenance.extractor,
          confidence: r.provenance.confidence,
        })),
      }, 'list_relations'),
      ok: true,
      sources: [source],
    };
  }

  /**
   * The `cite` field a tool result shows the model (docs/features/38). Stamped
   * onto the source too, so the harness collects it already labelled. Absent
   * when the caller runs no answer to cite into (a background agent).
   */
  private citeOf(ctx: AssistantToolContext, source: AssistantAskSource): { cite?: string } {
    if (!ctx.cite) return {};
    const cite = ctx.cite(source);
    source.cite = cite;
    return { cite };
  }

  /**
   * Model-supplied ids are only honoured when the document lives in the pinned
   * workspace and `scope` may open it (#76). A page the caller cannot see is
   * the same "not found" as one that does not exist: the model learns nothing
   * about it, not even that it is there.
   */
  private async requireVisibleDocument(documentId: string, ctx: AssistantToolContext, scope: AccessScope) {
    if (!UUID_RE.test(documentId)) return null;
    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, workspaceId: true, title: true },
    });
    if (!doc || doc.workspaceId !== ctx.workspaceId) return null;
    if (!(await this.permissions.visibleDocumentIds(scope, [documentId])).has(documentId)) return null;
    return doc;
  }

  private fail(message: string): AssistantToolResult {
    return { content: JSON.stringify({ error: message }), ok: false, sources: [] };
  }
}
