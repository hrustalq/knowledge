/**
 * #1071: below `xl` (#1046) a list-and-detail page stacks its detail pane
 * under the list, so a pick changes nothing on screen unless the detail is brought up.
 *
 * Scrolls only the page's own scroller (`<main>`). `scrollIntoView` would also
 * scroll every clipped ancestor that can still move by script — the shell's
 * `overflow: hidden` column among them — and slide the trail row under the
 * top bar with no way back by touch.
 */
export function revealStackedPane(el: HTMLElement | null | undefined): void {
  if (!el || !window.matchMedia('(width < 80rem)').matches) return
  const scroller = el.closest('main')
  if (!scroller) return
  const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  scroller.scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' })
}

/** Centre the selection on a horizontal strip. In a vertical column move
 * only enough to expose the selected row, without scrolling the page. */
export function revealCurrentLink(strip: HTMLElement | null, column = strip) {
  const link = strip?.querySelector<HTMLElement>('[aria-current]')
  if (!strip || !link) return
  if (strip.scrollWidth > strip.clientWidth) {
    strip.scrollLeft = link.offsetLeft - (strip.clientWidth - link.offsetWidth) / 2
  } else if (column && column.scrollHeight > column.clientHeight) {
    const row = link.getBoundingClientRect()
    const rail = column.getBoundingClientRect()
    if (row.top < rail.top) column.scrollTop += row.top - rail.top
    else if (row.bottom > rail.bottom) column.scrollTop += row.bottom - rail.bottom
  }
}
