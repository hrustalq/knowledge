import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { GlossaryTerm as TermRow } from '@prisma/client';
import {
  type GlossaryExclusion,
  type GlossaryExclusionAnchor,
  type GlossaryTerm,
  type GlossaryTermSource,
  type GlossaryTermSuggestion,
  type ListGlossaryExclusionsResponse,
  type ListGlossaryResponse,
  type SuggestGlossaryTermsResponse,
  termPattern,
} from '@knowledge/contracts';
import { stringArray } from '@knowledge/utils/string-array';
import { PrismaService } from '../prisma/prisma.service.js';
import { ActivityService } from '../activity/activity.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { AssistantClient } from '../assistant/assistant.client.js';
import { BUILT_IN_AGENT_DEFAULTS } from '../agents/built-in-agents.js';
import { declaredTerms, glossaryPriority } from './declared-terms.js';
import { AgentRegistryService } from '../agents/agent-registry.service.js';
import { AiUsageService } from '../ai/ai-usage.service.js';
import type { Principal } from '../auth/principal.js';
import { PermissionService } from '../permissions/permission.service.js';
import { visibilityWhere, type AccessScope } from '../permissions/access-scope.js';
import type {
  CreateGlossaryTermDto,
  ListGlossaryQueryDto,
  SuggestGlossaryTermsDto,
  UpdateGlossaryTermDto,
} from './glossary.dto.js';
import { t } from '../i18n/t.js';
import { parseModelJson } from '../common/model-json.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { withSubjectLock } from '../common/subject-lock.js';
import { projectScope, scopeWhere } from '../projects/methodology-scope.js';

/** How much of a page the extractor sees — the same ceiling `review` uses. */
const MAX_SOURCE_CHARS = 60_000;

/** Ceiling on one extraction run, so a glossary cannot be flooded in one click. */
const MAX_SUGGESTIONS = 25;

/**
 * Glossary (docs/features/14): shared vocabulary, scoped to a project.
 *
 * Workspace > Project > Document, and a term sits at the project level: the
 * same word routinely means different things in two bodies of work, and a
 * glossary that could not say so would be wrong in at least one of them. The
 * workspace stays the ACL boundary — `workspace_id` rides along denormalized,
 * exactly as it does on `documents`.
 *
 * A term with no project is a **workspace term** (#926): it links on the pages
 * of every project, unless that project defines the same word — then the
 * project's entry replaces it there (`effectiveGlossary`, contracts). Workspace
 * terms are written by workspace admins (the controller's check); nothing
 * becomes one except by an admin writing it or promoting a project's term.
 *
 * Two layers, deliberately separable — the same split as frontmatter relations
 * versus inferred ones. The **linking** is deterministic and happens on the
 * read side: every rendered page matches its text against the term roster, so
 * a definition edited here updates every page that mentions it and no document
 * is ever rewritten. The **authoring** is where the LLM helps: `suggest` reads
 * a page and drafts the entries it is missing, which a person then accepts.
 *
 * Nothing the model returns is persisted by this service. A suggestion is a
 * proposal; it becomes vocabulary only when someone POSTs it back.
 */
@Injectable()
export class GlossaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly documents: DocumentsService,
    private readonly projects: ProjectsService,
    private readonly client: AssistantClient,
    private readonly agents: AgentRegistryService,
    private readonly aiUsage: AiUsageService,
    private readonly permissions: PermissionService,
  ) {}

  async list(query: ListGlossaryQueryDto, scope: AccessScope): Promise<ListGlossaryResponse> {
    const search = query.search?.trim();
    const rows = await this.prisma.glossaryTerm.findMany({
      where: {
        workspaceId: query.workspaceId,
        // Absent projectId means the whole workspace — the roster page's view,
        // and the same convention as GET /v1/documents — minus methodology
        // terms (#1121). With one, the project's terms, its methodology's and
        // the workspace's own (#926): what its pages may link.
        ...scopeWhere(query.projectId ? await projectScope(this.prisma, query.projectId) : null),
        ...(search
          ? {
              AND: [
                {
                  OR: [
                    { term: { contains: search, mode: 'insensitive' as const } },
                    { definition: { contains: search, mode: 'insensitive' as const } },
                  ],
                },
              ],
            }
          : {}),
      },
      orderBy: { term: 'asc' },
    });
    return {
      workspaceId: query.workspaceId,
      projectId: query.projectId ?? null,
      terms: await this.withDocumentTitles(rows, scope),
    };
  }

  async get(termId: string, scope: AccessScope): Promise<GlossaryTerm> {
    const row = await this.prisma.glossaryTerm.findUnique({ where: { id: termId } });
    if (!row) throw new NotFoundException(t('error.glossary.notFound', { id: termId }));
    return (await this.withDocumentTitles([row], scope))[0]!;
  }

  /** Whether a term is the workspace's own — the routes ask before a write, which then needs an admin. */
  async isWorkspaceTerm(termId: string): Promise<boolean> {
    return (await this.projectOfTerm(termId)) === null;
  }

  async projectOfTerm(termId: string): Promise<string | null> {
    const row = await this.prisma.glossaryTerm.findUnique({ where: { id: termId }, select: { projectId: true } });
    if (!row) throw new NotFoundException(t('error.glossary.notFound', { id: termId }));
    return row.projectId;
  }

  /**
   * A project's term is written by whoever may edit that project (#1140): the
   * workspace role alone let a member denied a restricted project add to,
   * change or remove its vocabulary. A workspace term is the caller's admin check.
   */
  async requireProjectWrite(scope: AccessScope, projectId: string | null): Promise<void> {
    if (projectId) await this.permissions.requireLevel(scope, { type: 'project', id: projectId }, 'edit');
  }

  /**
   * `source: 'captured'` is the captures inbox approving a term (#73); the REST DTO only admits manual/ai.
   * No `projectId` writes a workspace term (#926), which the route allows admins only.
   */
  async create(
    dto: Omit<CreateGlossaryTermDto, 'source' | 'projectId'> & { source?: GlossaryTermSource; projectId: string | null },
    scope: AccessScope,
    actorId?: string,
  ): Promise<GlossaryTerm> {
    const term = dto.term.trim();
    // Required and explicit: a caller that forgot the project must not have written a workspace term.
    const { projectId } = dto;
    if (projectId) await this.projects.requireProjectInWorkspace(projectId, dto.workspaceId);
    await this.requireProjectWrite(scope, projectId);
    if (dto.documentId) await this.assertDefiningPage(dto.documentId, dto.workspaceId, scope);

    // Check and insert under one lock: for a workspace term there is no unique
    // index to refuse a second writer (project_id is null in both rows).
    const row = await withSubjectLock(this.prisma, nameLock(dto.workspaceId, projectId), async () => {
      await this.assertNameFree(dto.workspaceId, projectId, term);
      return this.prisma.glossaryTerm.create({
        data: {
          workspaceId: dto.workspaceId,
          projectId,
          term,
          definition: dto.definition.trim(),
          aliases: normalizeAliases(dto.aliases, term),
          documentId: dto.documentId ?? null,
          source: dto.source ?? 'manual',
          enabled: dto.enabled ?? true,
          matchAliases: dto.matchAliases ?? true,
          caseSensitive: dto.caseSensitive ?? false,
          maxLinksPerPage: dto.maxLinksPerPage ?? null,
          createdBy: actorId ?? null,
        },
      });
    });
    await this.activity.record({
      workspaceId: row.workspaceId,
      actor: actorId,
      action: 'glossary.term.created',
      subjectId: row.id,
      documentId: row.documentId ?? undefined,
      metadata: { term: row.term, source: row.source, projectId: row.projectId },
    });
    return (await this.withDocumentTitles([row], scope))[0]!;
  }

  async update(
    termId: string,
    dto: UpdateGlossaryTermDto,
    scope: AccessScope,
    actorId?: string,
  ): Promise<GlossaryTerm> {
    const current = await this.prisma.glossaryTerm.findUnique({ where: { id: termId } });
    if (!current) throw new NotFoundException(t('error.glossary.notFound', { id: termId }));

    const term = dto.term?.trim();
    if (dto.documentId) await this.assertDefiningPage(dto.documentId, current.workspaceId, scope);

    const row = await withSubjectLock(this.prisma, nameLock(current.workspaceId, current.projectId), async () => {
      if (term && term.toLowerCase() !== current.term.toLowerCase()) {
        await this.assertNameFree(current.workspaceId, current.projectId, term);
      }
      return this.prisma.glossaryTerm.update({
        where: { id: termId },
        data: {
          ...(term === undefined ? {} : { term }),
          ...(dto.definition === undefined ? {} : { definition: dto.definition.trim() }),
          ...(dto.aliases === undefined ? {} : { aliases: normalizeAliases(dto.aliases, term ?? current.term) }),
          ...(dto.documentId === undefined ? {} : { documentId: dto.documentId }),
          ...(dto.enabled === undefined ? {} : { enabled: dto.enabled }),
          ...(dto.matchAliases === undefined ? {} : { matchAliases: dto.matchAliases }),
          ...(dto.caseSensitive === undefined ? {} : { caseSensitive: dto.caseSensitive }),
          ...(dto.maxLinksPerPage === undefined ? {} : { maxLinksPerPage: dto.maxLinksPerPage }),
        },
      });
    });
    await this.activity.record({
      workspaceId: row.workspaceId,
      actor: actorId,
      action: 'glossary.term.updated',
      subjectId: row.id,
      documentId: row.documentId ?? undefined,
      metadata: { term: row.term, fields: Object.keys(dto) },
    });
    return (await this.withDocumentTitles([row], scope))[0]!;
  }

  async remove(termId: string, actorId?: string): Promise<{ deleted: true }> {
    const row = await this.prisma.glossaryTerm.findUnique({ where: { id: termId } });
    if (!row) throw new NotFoundException(t('error.glossary.notFound', { id: termId }));
    // The exclusions go with it: no FK (house style), so nothing else would
    // remove rows that are invisible and unfixable once their term is gone.
    await this.prisma.$transaction([
      this.prisma.glossaryExclusion.deleteMany({ where: { termId } }),
      this.prisma.glossaryTerm.delete({ where: { id: termId } }),
    ]);
    await this.activity.record({
      workspaceId: row.workspaceId,
      actor: actorId,
      action: 'glossary.term.deleted',
      subjectId: row.id,
      metadata: { term: row.term },
    });
    return { deleted: true };
  }

  /**
   * Make a project's term the workspace's (#926, an admin's act): the same
   * row, so its id, its exclusions and every link to it survive. When the
   * workspace already has a term of that name the promotion is refused, unless
   * the caller says `replace` — then that term and its exclusions go in the
   * same transaction. Never two workspace terms with one name.
   */
  async promote(termId: string, onClash: 'replace' | undefined, scope: AccessScope, actorId?: string): Promise<GlossaryTerm> {
    const current = await this.prisma.glossaryTerm.findUnique({ where: { id: termId } });
    if (!current) throw new NotFoundException(t('error.glossary.notFound', { id: termId }));
    if (current.projectId === null) return (await this.withDocumentTitles([current], scope))[0]!;

    const row = await withSubjectLock(this.prisma, nameLock(current.workspaceId, null), async () => {
      const clash = await this.prisma.glossaryTerm.findFirst({
        where: { workspaceId: current.workspaceId, projectId: null, blueprintId: null, term: { equals: current.term, mode: 'insensitive' } },
        select: { id: true },
      });
      if (clash && onClash !== 'replace') {
        throw new ConflictException({
          statusCode: 409,
          message: t('error.glossary.workspaceTermExists', { term: current.term }),
          reason: 'workspace-term-exists',
          termId: clash.id,
        });
      }
      if (clash) {
        await this.prisma.glossaryExclusion.deleteMany({ where: { termId: clash.id } });
        await this.prisma.glossaryTerm.delete({ where: { id: clash.id } });
      }
      // Guarded on the project it was read with: a concurrent promote or a project move loses cleanly.
      const { count } = await this.prisma.glossaryTerm.updateMany({ where: { id: termId, projectId: current.projectId }, data: { projectId: null } });
      if (count === 0) throw new ConflictException(t('error.glossary.duplicate', { term: current.term }));
      return { ...current, projectId: null };
    });
    await this.activity.record({
      workspaceId: row.workspaceId,
      actor: actorId,
      action: 'glossary.term.updated',
      subjectId: row.id,
      documentId: row.documentId ?? undefined,
      metadata: { term: row.term, fields: ['projectId'], promotedFrom: current.projectId },
    });
    return (await this.withDocumentTitles([row], scope))[0]!;
  }

  /**
   * Draft the entries a page implies but the glossary does not have yet.
   *
   * The model proposes terms and definitions; the *counting* is done here,
   * against the source text, because "how often does this appear" is a fact
   * about the document and models are bad at it. A proposal whose term never
   * literally appears is dropped — that is the cheapest available check that
   * the extraction stayed grounded in the page rather than in the model's
   * background knowledge.
   */
  async suggest(
    dto: SuggestGlossaryTermsDto,
    principal: Principal,
    scan?: { revisionId: string; category: string; offset: number },
  ): Promise<SuggestGlossaryTermsResponse & { rows?: number[]; nextRow?: number }> {
    const { text: source, projectId } = await this.suggestSource(dto, scan?.revisionId);

    // Term extraction is an authoring job, not a conversation, so it routes
    // through the workspace's `review` provider profile like the other
    // background passes over a draft (docs/features/12).
    const agent = await this.agents.resolve(dto.workspaceId, 'glossarist');
    const config = agent.config;
    if (!agent.enabled || !config.enabled) return { enabled: false, projectId, suggestions: [] };

    // "Already defined" is a question about the project the term would land
    // in, not about the workspace: the same word may be defined next door and
    // still be missing here. A workspace term (#926) is defined everywhere.
    const existing = await this.prisma.glossaryTerm.findMany({
      where: { workspaceId: dto.workspaceId, ...(projectId ? scopeWhere(await projectScope(this.prisma, projectId)) : {}) },
      select: { id: true, term: true, aliases: true },
    });
    const known = new Map<string, string>();
    for (const row of existing) {
      known.set(row.term.toLowerCase(), row.id);
      for (const alias of readAliases(row.aliases)) known.set(alias.toLowerCase(), row.id);
    }

    // Only the built-in background pass can use declared meanings directly.
    // An operator's extraction instructions still go to the model.
    const title = dto.title ?? '';
    if (scan && glossaryPriority(title, scan.category) < 2 && agent.instructions === BUILT_IN_AGENT_DEFAULTS.glossarist.instructions) {
      const entries = declaredTerms(source.slice(0, MAX_SOURCE_CHARS), title, scan.category);
      if (entries.length) {
        const suggestions: GlossaryTermSuggestion[] = [];
        const rows: number[] = [];
        let row = scan.offset;
        for (; row < entries.length && suggestions.length < MAX_SUGGESTIONS; row++) {
          const { term, definition } = entries[row];
          if (known.has(term.toLowerCase())) continue;
          const occurrences = countOccurrences(source, term);
          if (!occurrences) continue;
          suggestions.push({ term, definition, aliases: [], occurrences, existingTermId: null });
          rows.push(row);
        }
        return { enabled: true, projectId, suggestions, rows, nextRow: row < entries.length ? row : undefined };
      }
    }

    await this.aiUsage.assertWithinBudget(dto.workspaceId, principal.userId);
    const raw = await this.client.chat(
      { config, userId: principal.userId, operation: 'glossary', locale: principal.locale, projectId },
      [
        {
          role: 'system',
          // The cap is appended by the caller because MAX_SUGGESTIONS is this
          // service's constant, not something an admin edits on the agent.
          content: `${agent.instructions} At most ${MAX_SUGGESTIONS} terms.`,
        },
        {
          role: 'user',
          content: wrapUntrusted(`Title: ${dto.title || '(untitled)'}\n\n${source.slice(0, MAX_SOURCE_CHARS)}`, 'glossary_source', 'document'),
        },
      ],
      { json: true },
    );

    const parsed = parseModelJson(raw);
    const proposals = Array.isArray(parsed?.terms) ? (parsed.terms as Array<Record<string, unknown>>) : [];
    const seen = new Set<string>();
    const suggestions: GlossaryTermSuggestion[] = [];

    for (const proposal of proposals) {
      const term = typeof proposal?.term === 'string' ? proposal.term.trim() : '';
      const definition = typeof proposal?.definition === 'string' ? proposal.definition.trim() : '';
      if (!term || !definition) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;

      const occurrences = countOccurrences(source, term);
      if (occurrences === 0) continue; // ungrounded — the model brought it from elsewhere

      seen.add(key);
      suggestions.push({
        term,
        aliases: normalizeAliases(
          stringArray(proposal.aliases),
          term,
        ),
        definition,
        occurrences,
        existingTermId: known.get(key) ?? null,
      });
      if (suggestions.length >= MAX_SUGGESTIONS) break;
    }

    suggestions.sort((a, b) => b.occurrences - a.occurrences);
    return { enabled: true, projectId, suggestions };
  }

  /**
   * What to read, and which project's glossary the result belongs to.
   *
   * The project is taken from the source page rather than from the caller
   * whenever there is one: a term extracted from a page is vocabulary for that
   * page's project, and letting the client name a different one would make it
   * trivial to file a suggestion in the wrong place.
   */
  private async suggestSource(
    dto: SuggestGlossaryTermsDto,
    revisionId?: string,
  ): Promise<{ text: string; projectId: string | null }> {
    if (dto.projectId) await this.projects.requireProjectInWorkspace(dto.projectId, dto.workspaceId);
    if (!dto.documentId) {
      return { text: dto.markdown ?? '', projectId: dto.projectId ?? null };
    }
    // AclGuard authorized dto.workspaceId — make sure the page belongs to it
    // before reading, so a page id from another tenant cannot be summarized.
    const document = await this.assertDocumentInWorkspace(dto.documentId, dto.workspaceId);
    if (dto.markdown?.trim()) return { text: dto.markdown, projectId: document.projectId };
    // A failed background read must not advance the revision watermark.
    if (revisionId) {
      const content = await this.documents.getContent(dto.documentId, revisionId);
      return { text: content.markdown, projectId: document.projectId };
    }
    try {
      const content = await this.documents.getContent(dto.documentId);
      return { text: content.markdown, projectId: document.projectId };
    } catch {
      // Draft-only page: the model gets nothing rather than an error.
      return { text: '', projectId: document.projectId };
    }
  }

  /** One name per level: within a project, or among the workspace's own terms (never a methodology's). Called under `nameLock`. */
  private async assertNameFree(workspaceId: string, projectId: string | null, term: string): Promise<void> {
    const clash = await this.prisma.glossaryTerm.findFirst({
      where: { workspaceId, projectId, ...(projectId ? {} : { blueprintId: null }), term: { equals: term, mode: 'insensitive' } },
      select: { id: true },
    });
    if (clash) throw new ConflictException(t('error.glossary.duplicate', { term }));
  }

  private async assertDocumentInWorkspace(
    documentId: string,
    workspaceId: string,
  ): Promise<{ projectId: string }> {
    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      select: { workspaceId: true, projectId: true },
    });
    if (!doc || doc.workspaceId !== workspaceId) {
      throw new NotFoundException(t('error.glossary.documentNotFound', { id: documentId }));
    }
    return { projectId: doc.projectId };
  }

  /**
   * A defining page is one the caller may open (#712): otherwise the entry's
   * response would hand back the title of a page they were refused. Refused
   * exactly as the page routes refuse it — 403 with `canRequestAccess`, no title.
   */
  private async assertDefiningPage(documentId: string, workspaceId: string, scope: AccessScope): Promise<void> {
    await this.assertDocumentInWorkspace(documentId, workspaceId);
    await this.permissions.requireLevel(scope, { type: 'document', id: documentId }, 'view');
  }

  /* ------------------------------------------------- per-occurrence exclusions */

  async listExclusions(documentId: string): Promise<ListGlossaryExclusionsResponse> {
    const rows = await this.prisma.glossaryExclusion.findMany({
      where: { documentId },
      orderBy: { createdAt: 'asc' },
    });
    return { documentId, exclusions: rows.map(toExclusion) };
  }

  async addExclusion(
    documentId: string,
    dto: { termId: string; anchor: GlossaryExclusionAnchor },
    actorId?: string,
  ): Promise<GlossaryExclusion> {
    const term = await this.prisma.glossaryTerm.findUnique({ where: { id: dto.termId } });
    if (!term) throw new NotFoundException(t('error.glossary.notFound', { id: dto.termId }));
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
      select: { workspaceId: true },
    });
    if (!document) throw new NotFoundException(t('error.document.notFound', { id: documentId }));
    // The route's ACL already proved the caller may write this document; this
    // proves the *term* belongs to the same tenant, which the route cannot.
    if (term.workspaceId !== document.workspaceId) {
      throw new NotFoundException(t('error.glossary.notFound', { id: dto.termId }));
    }

    const row = await this.prisma.glossaryExclusion.create({
      data: {
        workspaceId: document.workspaceId,
        documentId,
        termId: dto.termId,
        anchor: { quote: dto.anchor.quote.replace(/\s+/g, ' ').trim(), ...pickContext(dto.anchor) },
        createdBy: actorId ?? null,
      },
    });
    return toExclusion(row);
  }

  async removeExclusion(documentId: string, exclusionId: string): Promise<{ deleted: true }> {
    // Scoped by document as well as id: the route's ACL is about the document,
    // so an id from another page must not be deletable through this one.
    const { count } = await this.prisma.glossaryExclusion.deleteMany({
      where: { id: exclusionId, documentId },
    });
    if (count === 0) throw new NotFoundException(t('error.glossary.notFound', { id: exclusionId }));
    return { deleted: true };
  }

  /**
   * Defining pages are a soft link (no FK), so the title is resolved here and
   * a deleted page simply reads as an unlinked term rather than a broken one.
   * Resolved under the reader's scope (#712): a page they may not open reads
   * the same way, title null. `documentId` stays, so the link lands on the
   * page's request-access refusal, which names no title either.
   */
  private async withDocumentTitles(rows: TermRow[], scope: AccessScope): Promise<GlossaryTerm[]> {
    const ids = [...new Set(rows.map((r) => r.documentId).filter((id): id is string => !!id))];
    const titles = new Map<string, string>();
    if (ids.length) {
      const docs = await this.prisma.document.findMany({
        where: { id: { in: ids }, AND: [visibilityWhere(scope)] },
        select: { id: true, title: true },
      });
      for (const doc of docs) titles.set(doc.id, doc.title);
    }
    return rows.map((row) => ({
      termId: row.id,
      workspaceId: row.workspaceId,
      projectId: row.projectId,
      blueprintId: row.blueprintId,
      term: row.term,
      aliases: readAliases(row.aliases),
      definition: row.definition,
      documentId: row.documentId,
      documentTitle: row.documentId ? (titles.get(row.documentId) ?? null) : null,
      source: row.source === 'ai' || row.source === 'captured' ? row.source : 'manual',
      enabled: row.enabled,
      matchAliases: row.matchAliases,
      caseSensitive: row.caseSensitive,
      maxLinksPerPage: row.maxLinksPerPage,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }
}

/** Serializes writers of one level's names; the workspace level has no unique index to fall back on. */
const nameLock = (workspaceId: string, projectId: string | null) => `glossary-names:${projectId ?? workspaceId}`;

/** `aliases` is Json (the schema uses no Postgres arrays) — read it defensively. */
export function readAliases(raw: unknown): string[] {
  return stringArray(raw);
}

/**
 * Deduplicated, and never containing the term itself: an alias that equals the
 * headword would make the linker match the same text twice.
 */
export function normalizeAliases(aliases: string[] | undefined, term: string): string[] {
  const seen = new Set<string>([term.trim().toLowerCase()]);
  const out: string[] = [];
  for (const alias of aliases ?? []) {
    const trimmed = alias.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

/** Case-insensitive count of the term's mentions, inflected forms included. */
export function countOccurrences(haystack: string, term: string): number {
  // Shared with the read-side linker (`termPattern`): what a reader sees linked
  // and what counts as grounding for an AI proposal must be the same rule.
  return (haystack.match(new RegExp(termPattern(term), 'giu')) ?? []).length;
}

/** Row -> contract. `anchor` is Json, so it is read defensively. */
function toExclusion(row: {
  id: string;
  documentId: string;
  termId: string;
  anchor: unknown;
  createdBy: string | null;
  createdAt: Date;
}): GlossaryExclusion {
  const raw = (row.anchor ?? {}) as Record<string, unknown>;
  return {
    exclusionId: row.id,
    documentId: row.documentId,
    termId: row.termId,
    anchor: {
      quote: typeof raw.quote === 'string' ? raw.quote : '',
      ...(typeof raw.prefix === 'string' ? { prefix: raw.prefix } : {}),
      ...(typeof raw.suffix === 'string' ? { suffix: raw.suffix } : {}),
    },
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function pickContext(anchor: GlossaryExclusionAnchor): Record<string, string> {
  return {
    ...(anchor.prefix ? { prefix: anchor.prefix } : {}),
    ...(anchor.suffix ? { suffix: anchor.suffix } : {}),
  };
}
