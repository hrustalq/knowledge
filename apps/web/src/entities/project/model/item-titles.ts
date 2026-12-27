import { blueprintText, nextChildTitle, type BlueprintNode, type Locale } from '@knowledge/contracts'

/**
 * The titles a collection's initial items will get, as the scaffold writes
 * them (`ProjectScaffoldService.writeTree`): numbered in order by its pattern.
 */
export function itemTitles(collection: BlueprintNode, locale: Locale): string[] {
  const pattern = blueprintText(collection.collection?.childTitlePattern, locale)
  const titles: string[] = []
  for (const child of collection.children ?? []) {
    const name = blueprintText(child.title, locale).trim()
    titles.push(pattern ? nextChildTitle(pattern, titles, name) : name)
  }
  return titles
}
