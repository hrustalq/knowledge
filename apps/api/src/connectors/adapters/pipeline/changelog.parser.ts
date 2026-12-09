import { Logger } from '@nestjs/common';
import {
  CHANGELOG_HUB_KEY,
  CHANGELOG_UNRELEASED_KEY,
  changelogTagKey,
  changelogTagOf,
} from '@knowledge/contracts';
import { AssistantClient } from '../../../assistant/assistant.client.js';
import { parseModelJson } from '../../../common/model-json.js';
import { wrapUntrusted } from '../../../common/untrusted.js';
import { t } from '../../../i18n/t.js';
import {
  breakingCount,
  classifyCommits,
  diffApiSurface,
  renderReleasePage,
  type ReleaseEntry,
  type Suspicion,
  type SurfaceChange,
} from '../changelog.js';
import type { CodeSymbol } from '../code-symbols.js';
import { OVERVIEW_KEY, buildRepoMap, unitInputHash, type RepoMap } from '../repo-map.js';
import {
  compareCommits,
  compareUrl,
  commitUrl,
  listTags,
  mergedRequestsWithLabels,
  requestNumberOf,
  requestUrl,
  resolveHeadSha,
} from '../repo-history.js';
import { downloadRepoArchiveAtTag, repoHost, type RepoArchive } from '../repo-archive.js';
import { wikiPathFilter } from '../wiki-steering.js';
import type { ExternalDocument, ExternalRef } from '../connector.types.js';
import {
  MAX_FILES_PER_UNIT,
  MAX_PROMPT_CHARS,
  dedupe,
  parserInfo,
  parserVersionSalt,
  type BuiltInParser,
  type ParsedUnits,
  type PipelineRun,
  type TagList,
} from './pipeline.types.js';

/**
 * Release notes (#1696, docs/features/46): the Releases hub, Unreleased, and
 * one page per recent tag.
 *
 * A tag's version is its commit and nothing else — not the steering file, not
 * the effort — so a published release is generated once and never again unless
 * its generator moves. Unreleased moves with the branch head and the last tag.
 * Tags beyond `CHANGELOG_MAX_RELEASES` are listed on the hub and never
 * generated: a first sync of a repository with four hundred tags must not
 * become four hundred model calls.
 *
 * The breaking-change tiers are `changelog.ts`'s: conventional commits, labels
 * and the exported API, with the model's suspicions kept apart. The history
 * client is the same one the adapter always used; a release page never fails a
 * run for a host that cannot answer — discovery falls back to no tags.
 */
export class ChangelogParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.changelog');
  private readonly logger = new Logger(ChangelogParser.name);

  constructor(
    private readonly client: AssistantClient,
    private readonly maxReleases: number,
    private readonly maxCommitsPerRelease: number,
  ) {}

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    return { units: await this.units(run), warnings: [] };
  }

  async render(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    if (ref.externalId === CHANGELOG_HUB_KEY) return this.hub(run, ref);
    if (ref.externalId === CHANGELOG_UNRELEASED_KEY) return this.releasePage(run, ref, null);
    const tag = changelogTagOf(ref.externalId);
    if (tag !== null) return this.releasePage(run, ref, tag);
    throw new Error(t('error.connector.moduleGone', { path: ref.externalId }, run.ctx.locale));
  }

  private async units(run: PipelineRun): Promise<ExternalRef[]> {
    const { ctx, plan } = run;
    const host = repoHost(ctx);
    const url = `${host.origin}/${host.owner}/${host.repo}`;
    const { tags } = await this.tags(run);
    const generated = tags.slice(0, this.maxReleases);
    const salt = [`changelog:${plan.steering.hash}`, `effort:${plan.wiki.effort.applied}`];
    // A v2 selection moves this parser's versions and nothing else; at v1 the
    // list is empty, so every version below is the pre-4.2 one.
    const parserSalt = parserVersionSalt(run, this.info.id);
    const head = plan.archive.headSha ?? (await resolveHeadSha(ctx, plan.archive.branch)) ?? plan.archive.branch;

    return [
      {
        externalId: CHANGELOG_HUB_KEY,
        title: `${host.repo} — ${t('connector.wiki.section.changelog', {}, ctx.locale)}`,
        url,
        version: unitInputHash(plan.archive.files, [], [
          ...salt,
          `cap:${this.maxReleases}`,
          ...tags.map((tag) => `${tag.name}=${tag.sha}`),
          ...parserSalt,
        ]),
        parentExternalId: OVERVIEW_KEY,
        hasChildren: true,
      },
      {
        externalId: CHANGELOG_UNRELEASED_KEY,
        title: `${host.repo} — ${t('connector.wiki.section.unreleased', {}, ctx.locale)}`,
        url,
        version: unitInputHash(plan.archive.files, [], [
          ...salt,
          `head:${head}`,
          `base:${tags[0]?.sha ?? ''}`,
          ...parserSalt,
        ]),
        parentExternalId: CHANGELOG_HUB_KEY,
      },
      ...generated.map((tag) => ({
        externalId: changelogTagKey(tag.name),
        title: `${host.repo} ${tag.name}`,
        url,
        version: unitInputHash(plan.archive.files, [], [`tag:${tag.name}=${tag.sha}`, ...parserSalt]),
        parentExternalId: CHANGELOG_HUB_KEY,
      })),
    ];
  }

  /** The release tags, newest first, or none with the reason — discovery must not fail on a history API. */
  private tags(run: PipelineRun): Promise<TagList> {
    let pending = run.cache.tags;
    if (!pending) {
      pending = listTags(run.ctx, run.plan.wiki.changelog.tagPattern).then(
        (tags) => ({ tags, error: null }),
        (err: Error) => ({ tags: [], error: err.message }),
      );
      run.cache.tags = pending;
    }
    return pending;
  }

  private async hub(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const host = repoHost(ctx);
    const { tags, error } = await this.tags(run);
    const warnings: string[] = [];
    if (error) warnings.push(t('connector.warning.changelog.unavailable', { error }, ctx.locale));

    const generated = tags.slice(0, this.maxReleases);
    const rows = [
      `| ${t('connector.wiki.section.unreleased', {}, ctx.locale)} | — | |`,
      ...generated.map((tag) => `| ${code(tag.name)} | [\`${tag.sha.slice(0, 7)}\`](${commitUrl(host, tag.sha)}) | |`),
      ...tags
        .slice(this.maxReleases)
        .map((tag) => `| ${code(tag.name)} | [\`${tag.sha.slice(0, 7)}\`](${commitUrl(host, tag.sha)}) | _not generated_ |`),
    ];
    const markdownParts = [
      `Releases matching \`${code(plan.wiki.changelog.tagPattern)}\`, newest first. Each release has its own page below this one.`,
      ['| Release | Commit | |', '| --- | --- | --- |', ...rows].join('\n'),
    ];
    if (tags.length > this.maxReleases) {
      markdownParts.push(`_The ${this.maxReleases} newest releases are generated; older ones are listed only._`);
    }
    const markdown = markdownParts.join('\n\n');

    return {
      ref,
      title: ref.title,
      markdown,
      frontmatter: { source: `${host.origin}/${host.owner}/${host.repo}`, generated: 'repo-wiki', unit: CHANGELOG_HUB_KEY },
      warnings: dedupe(warnings),
    };
  }

  /**
   * One release (or Unreleased): the commits since the previous tag, grouped,
   * with breaking changes from conventional commits, labels and the exported
   * API, and — at effort `medium` and up — a summary and the model's
   * suspicions, kept apart from the confirmed list.
   */
  private async releasePage(run: PipelineRun, ref: ExternalRef, tag: string | null): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const host = repoHost(ctx);
    const { changelog } = plan.wiki;
    const warnings: string[] = [];
    const { tags, error } = await this.tags(run);
    if (error) throw new Error(t('connector.warning.changelog.unavailable', { error }, ctx.locale));

    const at = tag === null ? -1 : tags.findIndex((candidate) => candidate.name === tag);
    if (tag !== null && at === -1) throw new Error(t('connector.warning.changelog.tagNotFound', { tag }, ctx.locale));
    const base = tag === null ? (tags[0] ?? null) : (tags[at + 1] ?? null);
    const head = tag ?? plan.archive.headSha ?? plan.archive.branch;

    const range = await compareCommits(ctx, base?.name ?? null, head, this.maxCommitsPerRelease);
    if (range.truncated) {
      warnings.push(
        t('connector.warning.changelog.truncated', { total: range.total, limit: range.commits.length }, ctx.locale),
      );
    }

    const labelled = changelog.breaking.labels.length > 0 ? await this.labelled(run, changelog.breaking.labels) : new Map();
    const entries = classifyCommits(range.commits, {
      conventional: changelog.breaking.conventional,
      labelled,
      requestNumberOf: (message) => requestNumberOf(message, host.kind),
      requestUrl: (n) => requestUrl(host, n),
      commitUrl: (sha) => commitUrl(host, sha),
    });

    let surface: SurfaceChange[] = [];
    let surfaceNote: string | null = null;
    if (changelog.breaking.apiSurface) {
      if (!base) surfaceNote = 'The first release has nothing to compare its API with.';
      else if (!range.files) surfaceNote = 'The host did not list every changed file, so the exported API was not compared.';
      else {
        try {
          surface = await this.surfaceDiff(run, base.name, tag, range.files);
        } catch (err) {
          this.logger.warn(`api surface diff failed for ${tag ?? 'unreleased'}: ${(err as Error).message}`);
          surfaceNote = 'The exported API could not be compared for this release.';
        }
      }
    }

    const { summary, suspected } = await this.releaseSummary(run, tag, entries, surface, warnings);
    const page = {
      summary,
      entries,
      surface,
      suspected,
      surfaceNote,
      compareUrl: base ? compareUrl(host, base.name, head) : null,
      truncated: range.truncated ? { total: range.total, shown: range.commits.length } : null,
    };
    const breaking = breakingCount(page);

    const frontmatter: Record<string, unknown> = {
      source: page.compareUrl ?? `${host.origin}/${host.owner}/${host.repo}`,
      generated: 'repo-wiki',
      unit: ref.externalId,
      breakingCount: breaking,
      suspectedCount: suspected.length,
    };
    if (tag) frontmatter.tag = tag;
    const last = range.commits.at(-1);
    if (last?.date) frontmatter.date = last.date;
    if (tag === null && plan.archive.headSha) frontmatter.headSha = plan.archive.headSha;

    return {
      ref,
      title: ref.title,
      markdown: renderReleasePage(page),
      frontmatter,
      warnings: dedupe(warnings),
    };
  }

  private labelled(run: PipelineRun, labels: string[]): Promise<Map<number, string[]>> {
    let pending = run.cache.labels;
    if (!pending) {
      // A failed label search is a weaker page, not a failed one: the other two
      // deterministic tiers still stand.
      pending = mergedRequestsWithLabels(run.ctx, labels).catch(() => new Map<number, string[]>());
      run.cache.labels = pending;
    }
    return pending;
  }

  /**
   * Exported symbols at the previous tag vs this one, for the modules the
   * range touched. Bounded twice: only modules holding a changed source file,
   * and only their first files, the same cap a module page reads.
   */
  private async surfaceDiff(
    run: PipelineRun,
    baseTag: string,
    headTag: string | null,
    changed: string[],
  ): Promise<SurfaceChange[]> {
    const { ctx, plan } = run;
    const [baseArchive, headArchive] = await Promise.all([
      downloadRepoArchiveAtTag(ctx, baseTag),
      headTag ? downloadRepoArchiveAtTag(ctx, headTag) : Promise.resolve(plan.archive),
    ]);
    const options = {
      subdir: run.subdir(),
      maxModules: 500,
      pathFilter: plan.wiki.enabled ? wikiPathFilter(plan.wiki.include, plan.wiki.exclude) : null,
    };
    const maps = [buildRepoMap(baseArchive.files, options), buildRepoMap(headArchive.files, options)] as const;
    const touched = new Set<string>();
    for (const map of maps) {
      for (const module of map.modules) {
        if (changed.some((path) => module.files.includes(path))) touched.add(module.path);
      }
    }

    const exportsAt = async (map: RepoMap, archive: RepoArchive) => {
      const out = new Map<string, CodeSymbol[]>();
      for (const module of map.modules) {
        if (!touched.has(module.path)) continue;
        const symbols: CodeSymbol[] = [];
        for (const path of module.files.slice(0, MAX_FILES_PER_UNIT)) {
          const read = await run.readFile(path, archive.files);
          if (read) symbols.push(...read.symbols.filter((symbol) => symbol.exported));
        }
        out.set(module.path || '.', symbols);
      }
      return out;
    };
    return diffApiSurface(await exportsAt(maps[0], baseArchive), await exportsAt(maps[1], headArchive));
  }

  /**
   * The release's summary and "possibly breaking" suspicions, from the model,
   * at effort `medium` and up. A suspicion must cite an entry by the label it
   * was handed and must not already be breaking; anything else is dropped.
   */
  private async releaseSummary(
    run: PipelineRun,
    tag: string | null,
    entries: ReleaseEntry[],
    surface: SurfaceChange[],
    warnings: string[],
  ): Promise<{ summary: string | null; suspected: Suspicion[] }> {
    if (entries.length === 0 && surface.length === 0) return { summary: null, suspected: [] };
    const agent = await run.agentFor(warnings, true);
    if (!agent || !run.ctx.userId) return { summary: null, suspected: [] };

    const listed = entries
      .slice(0, 150)
      .map((entry) => `${entry.ref} [${entry.group}${entry.scope ? ` ${entry.scope}` : ''}] ${entry.text}`)
      .join('\n');
    const api = surface
      .slice(0, 40)
      .map((change) => `${change.kind} ${change.symbolKind} ${change.name} in ${change.module}`)
      .join('\n');
    try {
      const raw = await this.client.chat(
        { config: agent.config, userId: run.ctx.userId, operation: 'changelog', locale: run.ctx.locale },
        [
          { role: 'system' as const, content: `${agent.instructions}\n\n${CHANGELOG_CONTRACT}` },
          {
            role: 'user' as const,
            content:
              `Release: ${tag ?? 'unreleased changes'}\n\n` +
              `${api ? `Exported API changes found by a parser:\n${api}\n\n` : ''}` +
              // Commit and pull request text is anyone-with-push-access input.
              wrapUntrusted(listed.slice(0, MAX_PROMPT_CHARS), 'release-history', 'repo'),
          },
        ],
        { json: true },
      );
      const parsed = parseModelJson<{ summary?: unknown; suspected?: unknown }>(raw);
      const byRef = new Map(entries.map((entry) => [entry.ref, entry]));
      const suspected = (Array.isArray(parsed?.suspected) ? parsed.suspected : [])
        .filter((x): x is { ref: string; reason?: unknown } => !!x && typeof (x as { ref?: unknown }).ref === 'string')
        .filter((x) => byRef.has(x.ref) && byRef.get(x.ref)!.group !== 'breaking')
        .slice(0, 5)
        .map((x) => ({ ref: x.ref, reason: typeof x.reason === 'string' ? x.reason.slice(0, 300) : '' }));
      const summary = typeof parsed?.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 1_500) : null;
      return { summary, suspected };
    } catch (err) {
      this.logger.warn(`release summary failed for ${tag ?? 'unreleased'}: ${(err as Error).message}`);
      warnings.push(t('connector.warning.codebase.narrationFailed', {}, run.ctx.locale));
      return { summary: null, suspected: [] };
    }
  }
}

/** A tag or pattern in a table cell or inline code: no backticks or pipes from the repository. */
function code(text: string): string {
  return text.replace(/[`|]/g, '').replace(/[\r\n]+/g, ' ');
}

const CHANGELOG_CONTRACT =
  'You are summarising one release of a software project for the people who operate or build on it. You ' +
  'are given its changes — each with a label like #12 or a short commit sha, a group, and a one-line ' +
  'description — and the exported API changes a parser found. Respond ONLY with a json object ' +
  '{"summary": string, "suspected": [{"ref": string, "reason": string}]}. "summary" is three to five ' +
  'sentences on what this release changes for its users, drawn only from the changes given; never invent ' +
  'one. "suspected" lists at most five changes NOT already in the breaking group whose description ' +
  'suggests something that could break a consumer — a removed option, a renamed endpoint, a changed default. ' +
  'Cite each by its label exactly as given, with a one-sentence reason. [] when nothing qualifies.';
