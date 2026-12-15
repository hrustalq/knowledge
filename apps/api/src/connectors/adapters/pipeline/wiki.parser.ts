import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  type WikiFlow,
  type WikiPageSection,
} from '@knowledge/contracts';
import { AssistantClient } from '../../../assistant/assistant.client.js';
import { wrapUntrusted } from '../../../common/untrusted.js';
import { t } from '../../../i18n/t.js';
import { parseModelJson } from '../../../common/model-json.js';
import { blobUrl, repoHost } from '../repo-archive.js';
import { OVERVIEW_KEY, unitInputHash, type RepoMap, type RepoModule } from '../repo-map.js';
import { edgeDigest, type ModuleEdges } from '../import-resolver.js';
import {
  architectureFlowchart,
  sequenceFromJson,
} from '../wiki-diagrams.js';
import type { ExternalDocument, ExternalRef } from '../connector.types.js';
import {
  MAX_PROMPT_CHARS,
  MAX_SYMBOLS_SHOWN,
  diagramBlock,
  dedupe,
  escapeHeading,
  escapePipes,
  joinParts,
  parserInfo,
  parserVersionSalt,
  type BuiltInParser,
  type ParsedUnits,
  type PipelineRun,
} from './pipeline.types.js';

/**
 * The repository wiki's sections (#1696, docs/features/46): Architecture,
 * Data flow and Public API.
 *
 * Wraps `effectiveWikiConfig`/`readWikiSteering` (the plan already applied
 * them), the diagram builders and the narration. The steering file and the
 * connector effort are adapter-side inputs — a pipeline selects this parser,
 * the repository configures it (`welcome` in the catalogue).
 *
 * Every section's version covers only what that section reads, so an edit
 * re-derives the pages it can affect and nothing else. The steering hash and
 * the applied effort stay in the salt: editing `.knowledge/wiki.yml` re-derives
 * every wiki page, exactly as before.
 */
export class WikiParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.wiki');
  private readonly logger = new Logger(WikiParser.name);

  constructor(private readonly client: AssistantClient) {}

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    const { ctx, plan } = run;
    const { wiki } = plan;
    const host = repoHost(ctx);
    const sections = wiki.enabled
      ? (['architecture', 'data-flow', 'api'] as const).filter((section) => wiki.sections.includes(section))
      : [];

    const units: ExternalRef[] = [];
    for (const section of sections) {
      units.push({
        externalId: `wiki:${section}`,
        title: run.sectionTitle(section),
        url: `${host.origin}/${host.owner}/${host.repo}`,
        version: await this.sectionVersion(run, section),
        parentExternalId: OVERVIEW_KEY,
      });
    }
    return { units, warnings: [] };
  }

  async render(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const section = ref.externalId.slice('wiki:'.length) as WikiPageSection;
    if (section === 'architecture') return this.architecturePage(run, ref);
    if (section === 'data-flow') return this.dataFlowPage(run, ref);
    return this.apiPage(run, ref);
  }

  /**
   * Each section's version covers only what that section reads, so a change
   * re-derives the pages it can affect and nothing else.
   */
  private async sectionVersion(run: PipelineRun, section: WikiPageSection): Promise<string> {
    const { plan } = run;
    const { map, archive, flows } = plan;
    const extra = [...run.versionSalt(this.info.id), ...parserVersionSalt(run, this.info.id), ...run.appliedSalt(this.info.id)];
    switch (section) {
      case 'architecture': {
        // The manifests and the module list — not the source bytes. A body-only
        // edit inside a module moves that module's page, never this one.
        const manifests = map.modules.flatMap((module) => (module.manifest ? [module.manifest.path] : []));
        if (map.rootManifest) manifests.push(map.rootManifest.path);
        // Everything the page prints: names and entrypoints, but no file counts.
        const modules = map.modules.map((module) => `${module.key}=${module.name}:${module.entrypoints.join(',')}`).sort();
        // And the import edges between modules — the edges, not the bytes that
        // produced them, so a new call between two modules that already depend
        // on each other draws no new arrow and re-derives nothing.
        const edges = plan.wiki.diagrams.architecture ? edgeDigest(await run.edges()) : [];
        return unitInputHash(archive.files, [...new Set(manifests)], [...extra, ...modules, ...edges]);
      }
      case 'data-flow': {
        // Each flow's entry and the files it reaches within two hops: the
        // horizon the sequence prompt is shown, and therefore what can change it.
        const reached = new Set<string>();
        for (const flow of flows) for (const file of await run.flowFiles(flow.entry)) reached.add(file);
        return unitInputHash(archive.files, [...reached], [
          ...extra,
          ...flows.map((flow) => `${flow.name}|${flow.entry}|${flow.symbol ?? ''}`),
        ]);
      }
      case 'api': {
        // Exported signatures only: renaming a private helper is not a change
        // to the public surface, so it does not re-derive the page.
        // Walked in key order: the map sorts modules by size, and a file that
        // grew must not reorder the digest of a surface that did not change.
        const digest = createHash('sha256');
        for (const module of [...map.modules].sort((a, b) => a.key.localeCompare(b.key))) {
          const analysis = await run.analysis(module);
          digest.update(`${module.key}\n`);
          for (const symbol of analysis.symbols.filter((candidate) => candidate.exported)) {
            digest.update(`${symbol.kind} ${symbol.name} ${symbol.signature}\n`);
          }
        }
        return unitInputHash(archive.files, [], [...extra, digest.digest('hex')]);
      }
    }
  }

  private async architecturePage(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const { map, wiki } = plan;
    const host = repoHost(ctx);
    const warnings: string[] = [];
    // By path, not by size: this page must not change when a module merely grows.
    const modules = [...map.modules].sort((a, b) => a.path.localeCompare(b.path));
    const edges = mergeEdges(internalDependencies(map), wiki.diagrams.architecture ? await run.edges() : null);
    const byKey = new Map(map.modules.map((module) => [module.key, module]));

    const sections: string[] = [];
    if (wiki.diagrams.architecture) {
      const source = architectureFlowchart(
        modules.map((module) => ({ key: module.key, name: module.name })),
        edges,
        wiki.diagrams.maxNodes,
      );
      const block = diagramBlock(ctx, source, warnings);
      if (block) sections.push(block);
    }

    if (modules.length > 0) {
      const rows = modules.map(
        (module) =>
          `| ${module.name} | \`${module.path || '.'}\` | ${module.manifest?.name ? `\`${module.manifest.name}\`` : '—'} | ${
            module.entrypoints.length > 0 ? module.entrypoints.map((entrypoint) => `\`${entrypoint.split('/').pop()}\``).join(', ') : '—'
          } |`,
      );
      sections.push(
        ['## Components', '', '| Module | Path | Package | Entrypoints |', '| --- | --- | --- | --- |', ...rows].join('\n'),
      );
    }

    const dependsOn = [...edges.internal]
      .map(
        ([from, row]) =>
          [
            byKey.get(from),
            [...row.keys()].map((key) => byKey.get(key)).filter((module): module is RepoModule => !!module),
          ] as const,
      )
      .filter((pair): pair is readonly [RepoModule, RepoModule[]] => !!pair[0] && pair[1].length > 0)
      .sort((a, b) => a[0].path.localeCompare(b[0].path));
    if (dependsOn.length > 0) {
      const rows = dependsOn.map(([from, to]) => `- **${from.name}** → ${to.map((module) => module.name).sort().join(', ')}`);
      // Import resolution is exact for TypeScript/JavaScript and manifest-level
      // elsewhere; a reader comparing two diagrams deserves to know which.
      const coarse = map.languages.some((language) => !ECMA_LANGUAGES.has(language.language))
        ? ['', '_Edges come from manifests, and for TypeScript and JavaScript also from imports. Other languages are drawn at manifest level._']
        : [];
      sections.push(['## How the modules depend on each other', '', ...rows, ...coarse].join('\n'));
    }

    const external = externalDependencies(map);
    if (external.length > 0) {
      const rows = external.slice(0, 30).map(([name, count]) => `- \`${name}\` — ${count} module(s)`);
      sections.push(['## Shared external dependencies', '', ...rows].join('\n'));
    }

    const facts = [
      `Repository: ${host.repo}`,
      'Modules:',
      ...modules.map((module) => `- ${module.name} (${module.path || '.'})`),
      '',
      'Internal dependencies:',
      ...dependsOn.map(([from, to]) => `- ${from.name} -> ${to.map((module) => module.name).join(', ')}`),
      '',
      `Shared external dependencies: ${external.slice(0, 20).map(([name]) => name).join(', ')}`,
    ].join('\n');

    const title = run.sectionTitle('architecture');
    const prose = await run.narrate(title, facts, warnings);
    return {
      ref,
      title,
      markdown: joinParts(prose, ...sections),
      frontmatter: {
        source: `${host.origin}/${host.owner}/${host.repo}`,
        ...run.generatedBy(ref.externalId, map.modules.map((module) => module.path)),
      },
      warnings: dedupe(warnings),
    };
  }

  private async dataFlowPage(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const { flows, archive, wiki } = plan;
    const host = repoHost(ctx);
    const warnings: string[] = [];
    const sections: string[] = [];
    const facts: string[] = [`Repository: ${host.repo}`, ''];

    for (const flow of flows) {
      if (!archive.files.has(flow.entry)) {
        warnings.push(t('connector.warning.wiki.flowEntryMissing', { entry: flow.entry }, ctx.locale));
        continue;
      }
      const reached = await run.flowFiles(flow.entry);
      const symbols = (await run.outline(flow.entry))?.symbols ?? [];
      const focus = flow.symbol ? symbols.filter((symbol) => symbol.name === flow.symbol) : symbols.filter((symbol) => symbol.exported);

      // The facts a flow is described from: the entry's declarations, then an
      // outline of every file it reaches. Facts, not source (feature 27's rule).
      // The symbol is steering text too; it reaches the facts only once the
      // parser has confirmed a declaration by that name exists.
      const matched = flow.symbol && focus.length > 0 ? ` symbol ${flow.symbol}` : '';
      const flowFacts = [
        `Flow (${flow.seeded ? 'entrypoint' : 'declared'}): entry ${flow.entry}${matched}`,
        ...focus.slice(0, 20).map((symbol) => `  - ${symbol.kind} ${symbol.name}: ${symbol.signature}`),
      ];
      for (const file of reached.slice(1)) {
        const outline = await run.outline(file);
        const exported = outline?.symbols.filter((symbol) => symbol.exported).slice(0, 12) ?? [];
        flowFacts.push(`  reaches ${file}: ${exported.map((symbol) => `${symbol.kind} ${symbol.name}`).join(', ') || '(no exports)'}`);
      }
      facts.push(...flowFacts, '');

      const lines = [
        `### ${escapeHeading(flow.name)}`,
        '',
        `- **Entry** — [\`${flow.entry}\`](${blobUrl(ctx, flow.entry, archive.branch)})${matched ? ` · \`${flow.symbol}\`` : ''}`,
      ];
      if (focus.length > 0) {
        lines.push('', ...focus.slice(0, 20).map((symbol) => `- \`${escapePipes(symbol.signature)}\``));
      }
      if (reached.length > 1) {
        lines.push(
          '',
          `- **Reaches** — ${reached
            .slice(1)
            .map((file) => `[\`${file}\`](${blobUrl(ctx, file, archive.branch)})`)
            .join(', ')}`,
        );
      }
      if (wiki.diagrams.sequence) {
        const block = await this.sequenceDiagram(run, flow, flowFacts.join('\n'), warnings);
        if (block) lines.push('', block);
      }
      sections.push(lines.join('\n'));
    }

    const title = run.sectionTitle('data-flow');
    // Flow names come from the steering file — repository bytes — so they reach
    // the model inside the untrusted wrapper, never as part of the facts.
    const declared = flows.filter((flow) => !flow.seeded).map((flow) => `${flow.entry}: ${flow.name}`);
    const prose = await run.narrate(title, facts.join('\n'), warnings, declared);
    return {
      ref,
      title,
      markdown: joinParts(prose, sections.length > 0 ? ['## Flows', '', sections.join('\n\n')].join('\n') : null),
      frontmatter: {
        source: `${host.origin}/${host.owner}/${host.repo}`,
        ...run.generatedBy(ref.externalId, []),
      },
      warnings: dedupe(warnings),
    };
  }

  private async apiPage(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const { map } = plan;
    const host = repoHost(ctx);
    const warnings: string[] = [];
    const sections: string[] = [];
    const facts: string[] = [`Repository: ${host.repo}`, ''];

    for (const module of map.modules) {
      const exported = (await run.analysis(module)).symbols.filter((symbol) => symbol.exported);
      if (exported.length === 0) continue;
      const shown = exported.slice(0, MAX_SYMBOLS_SHOWN);
      const table = [
        `### ${escapeHeading(module.name)}`,
        '',
        '| Name | Kind | Signature |',
        '| --- | --- | --- |',
        ...shown.map((symbol) => `| \`${symbol.name}\` | ${symbol.kind} | \`${escapePipes(symbol.signature)}\` |`),
      ];
      if (exported.length > shown.length) table.push('', `_…and ${exported.length - shown.length} more._`);
      sections.push(table.join('\n'));
      facts.push(`${module.name}: ${exported.slice(0, 15).map((symbol) => symbol.name).join(', ')}`);
    }

    const title = run.sectionTitle('api');
    const prose = await run.narrate(title, facts.join('\n'), warnings);
    return {
      ref,
      title,
      markdown: joinParts(prose, ...sections),
      frontmatter: {
        source: `${host.origin}/${host.owner}/${host.repo}`,
        ...run.generatedBy(ref.externalId, map.modules.map((module) => module.path)),
      },
      warnings,
    };
  }

  /**
   * One flow as a sequence diagram, drafted by the model as JSON and rendered
   * here. The model is shown the flow's facts and never writes Mermaid; an
   * answer that does not fit `sequenceSchema` drops the diagram with a warning.
   */
  private async sequenceDiagram(
    run: PipelineRun,
    flow: WikiFlow,
    facts: string,
    warnings: string[],
  ): Promise<string | null> {
    const { ctx, plan } = run;
    const agent = await run.agentFor(warnings, true);
    if (!agent || !ctx.userId) return null;
    const steer = flow.seeded ? '' : `\n\n${wrapUntrusted(`Flow name: ${flow.name}`, WIKI_STEERING_TOOL, 'repo')}`;
    try {
      const raw = await this.client.chat(
        { config: agent.config, userId: ctx.userId, operation: 'wiki', locale: ctx.locale },
        [
          { role: 'system' as const, content: `${agent.instructions}\n\n${SEQUENCE_CONTRACT}` },
          { role: 'user' as const, content: `${facts.slice(0, MAX_PROMPT_CHARS)}${steer}` },
        ],
        { json: true },
      );
      const block = diagramBlock(ctx, sequenceFromJson(parseModelJson(raw), plan.wiki.diagrams.maxNodes), warnings);
      if (!block) warnings.push(t('connector.warning.wiki.diagramInvalid', {}, ctx.locale));
      return block;
    } catch (err) {
      this.logger.warn(`sequence diagram failed for ${flow.entry}: ${(err as Error).message}`);
      warnings.push(t('connector.warning.wiki.diagramInvalid', {}, ctx.locale));
      return null;
    }
  }
}

const SEQUENCE_CONTRACT =
  'You are drawing one flow through a software project as a sequence diagram. You are given facts a ' +
  'parser extracted: the entry file, its declarations, and outlines of the files it reaches. Respond ONLY ' +
  'with a json object {"participants": [{"name": string}], "messages": [{"from": string, "to": string, ' +
  '"label": string, "reply": boolean}]}. Participants are the components named in the facts — files, ' +
  'classes, services, or an external system the facts name — at most 8. Messages are the calls between ' +
  'them in order, at most 20, each "from" and "to" exactly a participant name, "label" a few words naming ' +
  'the call, "reply" true for a return. Use only names that appear in the facts; when the facts do not ' +
  'show a step, leave it out rather than guess. Never write diagram syntax.';

/** The label the steering text carries inside the untrusted wrapper. */
const WIKI_STEERING_TOOL = '.knowledge/wiki.yml';

const ECMA_LANGUAGES = new Set(['typescript', 'tsx', 'javascript']);

/** Manifest-declared edges and resolved import edges, as one edge set. */
function mergeEdges(manifest: Map<RepoModule, Set<RepoModule>>, imports: ModuleEdges | null): ModuleEdges {
  const internal = new Map<string, Map<string, number>>();
  for (const [from, row] of imports?.internal ?? []) internal.set(from, new Map(row));
  for (const [from, targets] of manifest) {
    const row = internal.get(from.key) ?? new Map<string, number>();
    for (const to of targets) row.set(to.key, (row.get(to.key) ?? 0) + 1);
    internal.set(from.key, row);
  }
  return { internal, external: imports?.external ?? new Map() };
}

/**
 * Module → the modules it declares a dependency on, by package name.
 * Manifest-level only: a module with no manifest, or one that imports a sibling
 * without declaring it, has no edge here.
 */
function internalDependencies(map: RepoMap): Map<RepoModule, Set<RepoModule>> {
  const byName = new Map(map.modules.flatMap((module) => (module.manifest?.name ? [[module.manifest.name, module] as const] : [])));
  const edges = new Map<RepoModule, Set<RepoModule>>();
  for (const module of map.modules) {
    for (const dep of module.manifest?.dependencies ?? []) {
      const target = byName.get(dep);
      if (!target || target === module) continue;
      const set = edges.get(module) ?? new Set<RepoModule>();
      set.add(target);
      edges.set(module, set);
    }
  }
  return edges;
}

/** External dependency → how many modules declare it, most shared first. Internal packages excluded. */
function externalDependencies(map: RepoMap): Array<[string, number]> {
  const internal = new Set(map.modules.flatMap((module) => (module.manifest?.name ? [module.manifest.name] : [])));
  const counts = new Map<string, number>();
  for (const module of map.modules) {
    for (const dep of new Set(module.manifest?.dependencies ?? [])) {
      if (!internal.has(dep)) counts.set(dep, (counts.get(dep) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
