import { collectImportEdges, SFC_FILE, sfcOutline } from '../import-edges.js';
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
 */
export class ImportsParser implements BuiltInParser {
  readonly info = parserInfo('knowledge.imports');

  constructor(private readonly treeSitter: TreeSitterService) {}

  async parse(run: PipelineRun): Promise<ParsedUnits> {
    const { ctx, plan } = run;
    const { files, headSha, skippedPaths = [] } = plan.archive;
    const { edges, barrels } = await collectImportEdges(files.keys(), createFileResolver(files), (path) =>
      SFC_FILE.test(path) ? sfcOutline(this.treeSitter, files.get(path)) : run.outline(path),
    );
    ctx.debug('code imports indexed', { files: files.size, edges: edges.length, barrels, headSha });
    return {
      units: [],
      codeIndex: { headSha, edges, files: [...files.keys(), ...skippedPaths].sort() },
      warnings: [],
    };
  }
}
