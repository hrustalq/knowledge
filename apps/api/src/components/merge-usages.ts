import type { CodeTargetStatus, CodeUsagePage, CodeUsageSite, CodeUsageSource, CodeUsagesResponse } from '@knowledge/contracts';
import { repositorySegments } from './component-match.js';

export interface UsagePart {
  source: CodeUsageSource;
  result: CodeUsagesResponse;
}

function pages(a: CodeUsagePage[], b: CodeUsagePage[]) {
  return [...new Map([...a, ...b].map(page => [page.id, page])).values()];
}

export function targetStatus(
  files: { path: string; skipped?: boolean }[], complete: boolean, hasImport: boolean,
): CodeTargetStatus {
  if (hasImport) return 'present';
  if (!files.length) return complete ? 'missing' : 'unknown';
  if (files.some(f => !f.skipped && /\.(?:[mc]?[tj]sx?|vue|svelte|pyi?|go)$/.test(f.path))) return 'present';
  return 'unsupported';
}

/** Keep equal paths in distinct repositories or revisions separate. Limit only after merging. */
export function mergeUsages(all: UsagePart[], limit: number, expectedHeadSha?: string): CodeUsagesResponse {
  const expected = expectedHeadSha?.toLowerCase();
  const sources = all.map(({ source }) => expected
    ? { ...source, matchesExpectedHead: source.headSha?.toLowerCase() === expected } : source);
  const mixedRevisions = new Set(sources.map(s => s.headSha).filter(Boolean)).size > 1;
  const parts = expected ? all.filter((_, i) => sources[i].matchesExpectedHead) : all;
  const first = (parts[0] ?? all[0]).result;
  const sites = new Map<string, CodeUsageSite>();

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
  const statuses = parts.map(p => p.source.targetStatus ?? 'unknown');
  let target: CodeTargetStatus = 'unknown';
  if (statuses.includes('present')) target = 'present';
  else if (statuses.includes('unsupported')) target = 'unsupported';
  else if (statuses.length && statuses.every(s => s === 'missing')) target = 'missing';
  return {
    ...first, sources, components, hiddenComponents, indexStatus, mixedRevisions, targetStatus: target,
    importCoverage: ['JavaScript/TypeScript', 'Vue/Svelte scripts', 'Python relative and root/src packages', 'Go local module packages'],
    ...(expected && { matchesExpectedHead: parts.length > 0 }),
    connector: parts.length === 1 ? first.connector : null,
    headSha: parts.length && parts.every(p => p.source.headSha === first.headSha) ? first.headSha : null,
    usages: usages.slice(0, limit), truncated: Math.max(0, usages.length - limit) + (parts.length === 1 ? first.truncated : 0),
  };
}
