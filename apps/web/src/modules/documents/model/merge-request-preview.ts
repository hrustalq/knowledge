import type { MergeRequestInfo } from '@knowledge/contracts'

export function mergeRequestPreview(
  requests: ReadonlyArray<Pick<MergeRequestInfo, 'status'>> | undefined,
  t: (key: string, values: { n: number }) => string,
): string | null {
  if (!requests) return null
  if (!requests.length) return t('count.noMergeRequests', { n: 0 })
  const open = requests.filter((request) => request.status === 'open').length
  if (open) return t('count.openMergeRequests', { n: open })
  return t('count.closedMergeRequests', { n: requests.length })
}
