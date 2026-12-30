import type { CodeUsagePage, CodeUsageSite, CodeUsageSource, CodeUsagesResponse } from '@knowledge/contracts';
import { repositorySegments } from './component-match.js';

export interface UsagePart {
  source: CodeUsageSource;
  result: CodeUsagesResponse;
}

function pages(a: CodeUsagePage[], b: CodeUsagePage[]) {
  return [...new Map([...a, ...b].map(page => [page.id, page])).values()];
}

/** Keep equal paths in distinct repositories or revisions separate. Limit only after merging. */
export function mergeUsages(parts: UsagePart[], limit: number): CodeUsagesResponse {
  const first = parts[0].result;
  const sites = new Map<string, CodeUsageSite>();
  const sources = parts.map(p => p.source);
  let components: CodeUsagePage[] = [];
  let hiddenComponents = 0;
  for (const { source, result } of parts) {
    components = pages(components, result.components);
    hiddenComponents += result.hiddenComponents;
    const repo = repositorySegments(source.repoUrl).join('/');
    for (const site of result.usages) {
      const key = JSON.stringify([repo, source.headSha ?? 'ref:' + source.branch, site.path]);
      const existing = sites.get(key);
      if (!existing) {
        sites.set(key, { ...site, sourceIds: [source.id] });
        continue;
      }
      existing.sourceIds!.push(source.id);
      existing.pages = pages(existing.pages, site.pages);
      existing.hiddenPages += site.hiddenPages;
      for (const item of site.imports) {
        const match = existing.imports.find(i => i.path === item.path);
        if (match) match.names = [...new Set([...match.names, ...item.names])].sort();
        else existing.imports.push(item);
      }
      existing.imports.sort((a, b) => a.path.localeCompare(b.path));
    }
  }
  const usages = [...sites.values()].sort((a, b) => a.path.localeCompare(b.path));
  let indexStatus: CodeUsagesResponse['indexStatus'] = 'partial';
  if (parts.every(p => p.result.indexStatus === 'indexed')) indexStatus = 'indexed';
  if (parts.every(p => p.result.indexStatus === 'unavailable')) indexStatus = 'unavailable';
  return {
    ...first, sources, components, hiddenComponents, indexStatus,
    connector: parts.length === 1 ? first.connector : null,
    headSha: sources.every(s => s.headSha === first.headSha) ? first.headSha : null,
    usages: usages.slice(0, limit), truncated: Math.max(0, usages.length - limit),
  };
}
