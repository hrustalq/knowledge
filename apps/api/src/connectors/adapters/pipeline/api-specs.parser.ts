import { t } from '../../../i18n/t.js';
import { API_SPECS_CONFIG_KEY } from '@knowledge/contracts';
import { OVERVIEW_KEY, unitInputHash } from '../repo-map.js';
import { blobUrl } from '../repo-archive.js';
import { SPEC_KEY_PREFIX, repoSpecFiles } from '../repo-specs.js';
import type { ExternalDocument, ExternalRef } from '../connector.types.js';
import {
  parserInfo,
  parserVersionSalt,
  type BuiltInParser,
  type ParsedUnits,
  type PipelineRun,
} from './pipeline.types.js';

/**
 * The api-specs selection's `globs`, in the shape `repoSpecFiles` already
 * reads. The catalogue's field is a list (`globs`); the connector config's
 * older spelling is one comma- or newline-separated string. A selection that
 * names none syncs none — every connector that existed before this phase.
 */
function specConfig(run: PipelineRun): Record<string, unknown> {
  const globs = run.selectionOf('knowledge.api-specs')?.config.globs;
  if (Array.isArray(globs)) {
    return { [API_SPECS_CONFIG_KEY]: globs.filter((glob): glob is string => typeof glob === 'string').join('\n') };
  }
  if (typeof globs === 'string') return { [API_SPECS_CONFIG_KEY]: globs };
  return {};
}

/**
 * The repository's API specs (#1696, docs/features/78): one unit per OpenAPI or
 * AsyncAPI file the api-specs selection's globs name.
 *
 * The globs come from the selection's own config, never from `ctx.config` — a
 * pipeline that names no globs syncs no specs, which is the same "empty list =
 * no specs" rule `repoSpecFiles` already had. A unit's version at v1 is the
 * spec text's content hash; a v2 selection mixes its own salt into that hash,
 * so a parser bump re-derives exactly the spec pages.
 */
export class ApiSpecsParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.api-specs');

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    const { ctx, plan } = run;
    const config = specConfig(run);
    const salt = [...parserVersionSalt(run, this.info.id), ...run.appliedSalt(this.info.id)];
    const units: ExternalRef[] = [];

    for (const spec of repoSpecFiles(plan.archive.files, config, ctx.locale).values()) {
      units.push({
        externalId: `${SPEC_KEY_PREFIX}${spec.path}`,
        title: spec.title,
        url: blobUrl(ctx, spec.path, plan.archive.branch),
        version: salt.length > 0 ? unitInputHash(plan.archive.files, [], [spec.version, ...salt]) : spec.version,
        parentExternalId: OVERVIEW_KEY,
      });
    }
    return { units, warnings: [] };
  }

  async render(run: PipelineRun, ref: ExternalRef): Promise<ExternalDocument> {
    const { ctx, plan } = run;
    const path = ref.externalId.slice(SPEC_KEY_PREFIX.length);
    const config = specConfig(run);
    const spec = repoSpecFiles(plan.archive.files, config, ctx.locale).get(path);
    if (!spec) throw new Error(t('error.connector.fileGone', { path }, ctx.locale));
    return {
      // The discovered version may carry the pipeline salt, so the render must
      // not overwrite it with the raw content hash.
      ref: { ...ref, version: ref.version ?? spec.version },
      title: spec.title,
      markdown: spec.text,
      spec: { kind: spec.kind, syntax: spec.syntax },
      warnings: spec.warnings,
    };
  }
}
