import { formatBytes } from '../../../common/format-bytes.js';
import { t } from '../../../i18n/t.js';
import {
  CHANGELOG_HUB_KEY,
} from '@knowledge/contracts';
import { blobUrl, repoHost } from '../repo-archive.js';
import { OVERVIEW_KEY, unitInputHash, type RepoMap, type RepoModule } from '../repo-map.js';
import { moduleClassDiagram } from '../wiki-diagrams.js';
import type { ExternalDocument, ExternalRef } from '../connector.types.js';
import {
  MAX_FILES_PER_UNIT,
  MAX_SYMBOLS_SHOWN,
  diagramBlock,
  escapePipes,
  joinParts,
  joinSections,
  parserInfo,
  parserVersionSalt,
  type BuiltInParser,
  type ModuleAnalysis,
  type ParsedUnits,
  type PipelineRun,
} from './pipeline.types.js';

/**
 * The repository map (#1696): the overview hub and one page per module.
 *
 * The deterministic half is `buildRepoMap`'s — modules, languages, entrypoints,
 * exported symbols — and this parser adds the page bodies and the model's
 * opening prose through {@link PipelineRun.narrate}. It owns no derivation
 * rule: everything below moved out of `codebase.adapter.ts` unchanged.
 *
 * The overview is also the wiki's hub: with the wiki on it carries the section
 * index and steers the module pages' class diagrams. Both read the plan's
 * effective wiki config, so a pipeline that omits `knowledge.wiki` renders the
 * pre-wiki shape through this same parser.
 */
export class RepoMapParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.repo-map');

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    const { ctx, plan } = run;
    const { archive, map, wiki } = plan;
    const { files, branch } = archive;
    const host = repoHost(ctx);
    const extra = [...run.versionSalt(this.info.id), ...parserVersionSalt(run, this.info.id), ...run.appliedSalt(this.info.id)];

    const modules = !wiki.enabled || wiki.sections.includes('modules') ? map.modules : [];
    const sections = wiki.enabled
      ? (['architecture', 'data-flow', 'api'] as const).filter((section) => wiki.sections.includes(section))
      : [];

    const overviewInputs = [
      ...map.modules.map((module) => module.key),
      ...extra,
      ...sections,
    ];
    if (wiki.changelog.enabled) overviewInputs.push(CHANGELOG_HUB_KEY);

    const units: ExternalRef[] = [
      {
        // The hub first: it is the page everything else hangs under, and
        // `applying` orders by depth and position, so it is also the one to
        // exist first.
        externalId: OVERVIEW_KEY,
        title: `${host.repo} — overview`,
        url: `${host.origin}/${host.owner}/${host.repo}`,
        version: unitInputHash(files, map.overviewPaths, overviewInputs),
        hasChildren: modules.length + sections.length > 0 || wiki.changelog.enabled,
      },
    ];

    for (const module of modules) {
      units.push({
        externalId: module.key,
        title: module.name,
        url: blobUrl(ctx, module.path, branch),
        // The module's own files decide its version, which is what makes a
        // re-sync skip every module except the one somebody touched.
        version: unitInputHash(files, module.files, extra),
        parentExternalId: OVERVIEW_KEY,
      });
    }

    return { units, warnings: [] };
  }

  async render(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    return ref.externalId === OVERVIEW_KEY ? this.overview(run, ref) : this.module(run, ref);
  }

  private async overview(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const { map, wiki, archive } = plan;
    const host = repoHost(ctx);
    const warnings: string[] = [];

    // Warnings are catalogued rather than written inline (docs/features/18).
    // The connector's locale is passed explicitly: a sync runs in the worker,
    // which has no request for the ambient language to come from.
    if (archive.skipped.oversize > 0) {
      warnings.push(t('connector.warning.codebase.oversize', { count: archive.skipped.oversize }, ctx.locale));
    }
    if (map.omitted > 0) {
      warnings.push(t('connector.warning.codebase.modulesOmitted', { count: map.omitted }, ctx.locale));
    }
    if (wiki.enabled) this.steeringWarnings(run, warnings);
    const facts = overviewFacts(map, host.repo);
    const prose = await run.narrate(`${host.repo} overview`, facts, warnings);
    return {
      ref,
      title: `${host.repo} — overview`,
      markdown: wiki.enabled
        ? joinParts(prose, this.sectionIndex(run), overviewMarkdown(map))
        : joinSections(prose, overviewMarkdown(map)),
      frontmatter: {
        source: `${host.origin}/${host.owner}/${host.repo}`,
        ...run.generatedBy(OVERVIEW_KEY, map.modules.map((module) => module.path)),
      },
      warnings,
    };
  }

  private async module(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const { map, wiki, archive } = plan;
    const module = map.modules.find((candidate) => candidate.key === ref.externalId);
    if (!module) {
      // A module that was renamed or dropped upstream. The item fails and is
      // reported; the next full sync will not rediscover it, and the link is
      // left for a person to decide about.
      throw new Error(t('error.connector.moduleGone', { path: ref.externalId }, ctx.locale));
    }

    const warnings: string[] = [];
    const analysis = await run.analysis(module);
    if (analysis.unreadable > 0) {
      warnings.push(t('connector.warning.codebase.unparsed', { count: analysis.unreadable }, ctx.locale));
    }
    if (module.files.length > MAX_FILES_PER_UNIT) {
      warnings.push(
        t(
          'connector.warning.codebase.truncated',
          { total: module.files.length, limit: MAX_FILES_PER_UNIT },
          ctx.locale,
        ),
      );
    }

    const facts = moduleFacts(module, analysis);
    const prose = await run.narrate(module.name, facts, warnings);
    const deterministic = moduleMarkdown(ctx, module, analysis, archive.branch);

    return {
      ref,
      title: module.name,
      markdown:
        wiki.enabled && wiki.diagrams.class
          ? joinParts(prose, this.classSection(run, analysis, warnings), deterministic)
          : joinSections(prose, deterministic),
      frontmatter: {
        source: blobUrl(ctx, module.path, archive.branch),
        ...run.generatedBy(module.key, [module.path]),
        module: module.path,
      },
      warnings,
    };
  }

  /** The wiki hub's table of contents — the sections that exist, in reading order. */
  private sectionIndex(run: PipelineRun): string {
    const { ctx, plan } = run;
    const host = repoHost(ctx);
    const rows = (['architecture', 'data-flow', 'api'] as const)
      .filter((section) => plan.wiki.sections.includes(section))
      .map((section) => `- ${run.sectionTitle(section)}`);
    if (plan.wiki.sections.includes('modules') && plan.map.modules.length > 0) {
      rows.push(`- ${t('connector.wiki.section.modules', { count: plan.map.modules.length }, ctx.locale)}`);
    }
    if (plan.wiki.changelog.enabled) rows.push(`- ${host.repo} — ${t('connector.wiki.section.changelog', {}, ctx.locale)}`);
    return rows.length > 0 ? ['## Wiki', '', ...rows].join('\n') : '';
  }

  /** The steering file's problems, said once per run on the hub page. */
  private steeringWarnings(run: PipelineRun, warnings: string[]): void {
    const { ctx, plan } = run;
    const { steering, wiki } = plan;
    if (steering.errors.length > 0) {
      warnings.push(t('connector.warning.wiki.configInvalid', { errors: steering.errors.join('; ') }, ctx.locale));
    }
    if (wiki.effort.clamped) {
      warnings.push(
        t('connector.warning.wiki.effortClamped', { asked: wiki.effort.asked, applied: wiki.effort.applied }, ctx.locale),
      );
    }
  }

  /** A module's exported types as a class diagram, or null when it has none worth drawing. */
  private classSection(run: PipelineRun, analysis: ModuleAnalysis, warnings: string[]): string | null {
    const block = diagramBlock(run.ctx, moduleClassDiagram(analysis.symbols, run.plan.wiki.diagrams.maxNodes), warnings);
    return block ? ['## Types', '', block].join('\n') : null;
  }
}

function overviewMarkdown(map: RepoMap): string {
  const sections: string[] = [];

  if (map.modules.length > 0) {
    const rows = map.modules.map(
      (module) => `| [${module.name}](#) | \`${module.path || '.'}\` | ${module.files.length} | ${formatBytes(module.bytes)} |`,
    );
    sections.push(['## Modules', '', '| Module | Path | Files | Size |', '| --- | --- | --- | --- |', ...rows].join('\n'));
  }

  if (map.languages.length > 0) {
    const rows = map.languages.map((language) => `- **${language.language}** — ${language.files} file(s)`);
    sections.push(['## Languages', '', ...rows].join('\n'));
  }

  const entrypoints = map.modules.flatMap((module) => module.entrypoints);
  if (entrypoints.length > 0) {
    sections.push(['## Entrypoints', '', ...entrypoints.map((entrypoint) => `- \`${entrypoint}\``)].join('\n'));
  }

  if (map.rootManifest?.dependencies.length) {
    const deps = map.rootManifest.dependencies.slice(0, 30).map((dependency) => `\`${dependency}\``).join(', ');
    sections.push(['## Depends on', '', deps].join('\n'));
  }

  return sections.join('\n\n');
}

function moduleMarkdown(
  ctx: PipelineRun['ctx'],
  module: RepoModule,
  analysis: ModuleAnalysis,
  branch: string,
): string {
  const sections: string[] = [];

  const facts = [
    `- **Path** — \`${module.path || '.'}\``,
    `- **Files** — ${module.files.length} source file(s), ${formatBytes(module.bytes)}`,
  ];
  if (module.manifest?.name) facts.push(`- **Package** — \`${module.manifest.name}\``);
  if (module.entrypoints.length > 0) {
    facts.push(`- **Entrypoints** — ${module.entrypoints.map((entrypoint) => `\`${entrypoint}\``).join(', ')}`);
  }
  sections.push(['## At a glance', '', ...facts].join('\n'));

  const exported = analysis.symbols.filter((symbol) => symbol.exported);
  if (exported.length > 0) {
    const shown = exported.slice(0, MAX_SYMBOLS_SHOWN);
    const rows = shown.map((symbol) => `| \`${symbol.name}\` | ${symbol.kind} | \`${escapePipes(symbol.signature)}\` |`);
    const table = ['## Public API', '', '| Name | Kind | Signature |', '| --- | --- | --- |', ...rows];
    if (exported.length > shown.length) table.push('', `_…and ${exported.length - shown.length} more._`);
    sections.push(table.join('\n'));
  }

  const dependencies = [...new Set([...(module.manifest?.dependencies ?? []), ...analysis.external])];
  if (dependencies.length > 0) {
    const shown = dependencies.slice(0, 30).map((dependency) => `\`${dependency}\``).join(', ');
    sections.push(['## Depends on', '', shown].join('\n'));
  }

  const listed = module.files.slice(0, 40);
  const fileList = ['## Files', '', ...listed.map((file) => `- [\`${file}\`](${blobUrl(ctx, file, branch)})`)];
  if (module.files.length > listed.length) {
    fileList.push('', `_…and ${module.files.length - listed.length} more._`);
  }
  sections.push(fileList.join('\n'));

  return sections.join('\n\n');
}

function overviewFacts(map: RepoMap, repo: string): string {
  const facts = [
    `Repository: ${repo}`,
    `Source files: ${map.sourceFileCount} (${formatBytes(map.totalBytes)})`,
    `Languages: ${map.languages.map((language) => `${language.language} (${language.files})`).join(', ')}`,
  ];
  if (map.rootManifest?.description) facts.push(`Described as: ${map.rootManifest.description}`);
  facts.push(
    '',
    'Modules:',
    ...map.modules.map(
      (module) =>
        `- ${module.name} (${module.path || '.'}): ${module.files.length} files${
          module.manifest?.description ? ` — ${module.manifest.description}` : ''
        }`,
    ),
  );
  return facts.join('\n');
}

function moduleFacts(module: RepoModule, analysis: ModuleAnalysis): string {
  const exported = analysis.symbols.filter((symbol) => symbol.exported).slice(0, MAX_SYMBOLS_SHOWN);
  const facts = [`Module: ${module.name}`, `Path: ${module.path || '.'}`];
  if (module.manifest?.description) facts.push(`Package description: ${module.manifest.description}`);
  facts.push(`Files: ${module.files.length}`);
  if (module.entrypoints.length > 0) facts.push(`Entrypoints: ${module.entrypoints.join(', ')}`);
  facts.push(
    '',
    'Exported API:',
    ...exported.map((symbol) => `- ${symbol.kind} ${symbol.name}: ${symbol.signature}`),
    '',
    `Depends on: ${[...new Set([...(module.manifest?.dependencies ?? []), ...analysis.external])]
      .slice(0, 30)
      .join(', ')}`,
    '',
    'Representative files:',
    ...module.files.slice(0, 40).map((file) => `- ${file}`),
  );
  return facts.join('\n');
}
