import { mountSubmodules } from '../code-checkout.js';
import { collectImportEdges, importOutline, SFC_FILE } from '../import-edges.js';
import { createFileResolver } from '../import-resolver.js';
import { TreeSitterService } from '../tree-sitter.service.js';
import {
  parserInfo,
  type BuiltInParser,
  type ParsedUnits,
  type PipelineRun,
} from './pipeline.types.js';

/**
 * The code-usage index (#1696, docs/features/51, #236): every importer →
 * imported file pair at the head this run read, with the names each import
 * takes. It emits code facts, never pages.
 *
 * Every source file in the archive is read — not the `MAX_FILES_PER_UNIT`
 * sample a module page parses, and not only the files of documented modules
 * (`maxModules`, the wiki's include/exclude): a usage index that silently
 * misses importers would answer "nothing uses this" wrongly. A file that does
 * not parse contributes nothing; an import that resolves to no file in the
 * repository (a package from npm, a path that does not exist) is dropped.
 *
 * A single-file component is walked through `sfcOutline` rather than the
 * per-run outline cache: its script block is not a file tree-sitter opens by
 * its own language, and the cache is keyed by path for the same run.
 *
 * The same walk answers `codeIndex.exports` (#1708) — each file's public names,
 * what the symbol-mentions builder matches a page against. A single-file
 * component adds its basename there (`Popover.vue` → `Popover`): that is the
 * name a page imports the component by, and no `<script setup>` block exports
 * anything a tree can see.
 */
export class ImportsParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.imports');

  constructor(private readonly treeSitter: TreeSitterService) {}

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    const { ctx, plan } = run;
    const { headSha, skippedPaths = [] } = plan.archive;
    const { files, submodules } = plan.archive.files.has('.gitmodules')
      ? await mountSubmodules(ctx, plan.archive)
      : { files: plan.archive.files, submodules: [] };
    const { edges, barrels, exported } = await collectImportEdges(files.keys(), createFileResolver(files), (path) =>
      SFC_FILE.test(path) || !plan.archive.files.has(path) ? importOutline(this.treeSitter, path, files) : run.outline(path),
    );
    ctx.debug('code imports indexed', { files: files.size, edges: edges.length, barrels, headSha });
    return {
      units: [],
      codeIndex: {
        headSha,
        submodules,
        edges,
        files: [...files.keys(), ...skippedPaths].sort(),
        exports: exportedNamesByFile(files.keys(), exported),
      },
      warnings: [],
    };
  }
}

/**
 * The export map the store writes: every name list the walk answered, plus the
 * component name of every single-file component at the head — read off the
 * path, because the export index cannot see one.
 */
function exportedNamesByFile(paths: Iterable<string>, exported: ReadonlyMap<string, string[]>): Array<{ path: string; names: string[] }> {
  const names = new Map<string, string[]>();
  for (const [path, list] of exported) names.set(path, [...list]);
  for (const path of paths) {
    if (!SFC_FILE.test(path)) continue;
    const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
    const list = names.get(path) ?? [];
    if (base && !list.includes(base)) list.push(base);
    names.set(path, list);
  }
  return [...names].map(([path, list]) => ({ path, names: list.sort() }));
}
