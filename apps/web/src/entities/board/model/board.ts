import type { BoardTaskInfo, BoardStatus } from '@knowledge/contracts'

export function newTask(status: BoardStatus, source?: { id: string; title: string }): BoardTaskInfo {
  return {
    id: 0, version: 0, status, kind: 'task', title: source?.title.slice(0, 240) ?? '', description: '',
    parentId: null, blockedBy: [], related: [], documentIds: source ? [source.id] : [],
    area: '', tags: [], releaseId: null,
  }
}

/** Ignore examples in fenced blocks and omit already completed items. */
export function openItems(markdown: string): string[] {
  const lines: string[] = []
  let fence = ''
  for (const line of markdown.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).split(fence[0]!).join('')) fence = ''
      continue
    }
    fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1] ?? ''
    const title = line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+(.+)$/)?.[1]?.trim()
    if (title) lines.push(title)
  }
  return lines
}

export function taskProposal(markdown: string) {
  const title = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (!title) return
  const children = openItems(markdown)
  const description = markdown.replace(/^#\s+.+$/m, '').replace(/^[ \t]*(?:[-*+]|\d+[.)])\s+\[ \]\s+.+$/gm, '').trim()
  return { title, description, children }
}
