import type { createLowlight } from 'lowlight'

type Lowlight = ReturnType<typeof createLowlight>
export type Token = { text: string; classes?: string }
type Node = ReturnType<Lowlight['highlight']>['children'][number]

// Split multiline tokens at the gutter. Even highlighted markup stays inert Vue text.
export function highlightLines(syntax: Lowlight, language: string, text: string) {
  const lines: Token[][] = [[]]
  function append(node: Node, classes = '') {
    if (node.type === 'element') {
      const names = node.properties.className
      for (const child of node.children) append(child, Array.isArray(names) ? names.join(' ') : classes)
    } else if (node.type === 'text') {
      const parts = node.value.split('\n')
      for (const [i, part] of parts.entries()) {
        if (i) lines.push([])
        if (part) lines.at(-1)!.push({ text: part, classes })
      }
    }
  }
  for (const child of syntax.highlight(language, text).children) append(child)
  return lines
}
