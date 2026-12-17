import { DEFAULT_HOME_SIZES, HOME_SIZES, HOME_WIDGETS, type HomeSize, type HomeWidget } from '@knowledge/contracts'

export interface LayoutDraft {
  order: HomeWidget[]
  sizes: Record<HomeWidget, HomeSize>
}

export function layoutDraft(order: HomeWidget[], sizes: unknown = {}): LayoutDraft {
  const valid = { ...DEFAULT_HOME_SIZES }
  for (const widget of HOME_WIDGETS) {
    if (!sizes || typeof sizes !== 'object' || !(widget in sizes)) continue
    const size = (sizes as Record<string, unknown>)[widget]
    const known = HOME_SIZES.find((value) => value === size)
    if (known) valid[widget] = known
  }
  return { order: [...order], sizes: valid }
}

/** Source and destination exchange places, carrying their own dimensions with them. */
export function swapWidgets(order: HomeWidget[], source: HomeWidget, target: HomeWidget) {
  const a = order.indexOf(source)
  const b = order.indexOf(target)
  if (a < 0 || b < 0 || a === b) return
  order[a] = target
  order[b] = source
}

export function toggleWidget(order: HomeWidget[], widget: HomeWidget) {
  const i = order.indexOf(widget)
  if (i === -1) order.push(widget)
  else order.splice(i, 1)
}
