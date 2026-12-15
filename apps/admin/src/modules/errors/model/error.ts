// Labels for the errors section (#1240). `process` and `source` are free-text
// columns: a value the catalogue does not know is shown as written.
import type { OpsProcessKind } from '@knowledge/contracts'

type Translate = { t: (key: string) => string; te: (key: string) => boolean }

/** A row written before processes were recorded, or by a process with no beacon (MCP stdio, a script), has none. */
export function processLabel(p: OpsProcessKind | null, { t, te }: Translate): string {
  if (p === null) return t('admin.errors.processNone')
  if (te(`admin.monitoring.kinds.${p}`)) return t(`admin.monitoring.kinds.${p}`)
  return p
}

export const sourceLabel = (source: string, { t, te }: Translate): string =>
  te(`admin.errors.source.${source}`) ? t(`admin.errors.source.${source}`) : source

export const levelLabel = (level: string, { t, te }: Translate): string =>
  te(`admin.errors.level.${level}`) ? t(`admin.errors.level.${level}`) : level
