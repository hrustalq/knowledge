import type { DiffLine } from '@knowledge/contracts'
import { common, createLowlight } from 'lowlight'
import { highlightLines, type Token } from '@/shared/utils/highlight-lines'

const syntax = createLowlight(common)
syntax.registerAlias({ typescript: ['tsx'], xml: ['vue', 'svg'], bash: ['zsh'] })
export const languages = syntax.listLanguages().sort()

function inferLanguage(title: string, lines: DiffLine[]) {
  const ext = title.split('.').at(-1)?.toLowerCase() ?? ''
  if (ext && syntax.registered(ext)) return ext
  const sample = lines.slice(0, 30).map(line => line.text.slice(0, 256)).join('\n').slice(0, 2000)
  if (/^\s*(?:`{3}|~{3}|#{1,6} )/m.test(sample)) return 'markdown'
  if (/^#!.*\b(?:ba|z)?sh\b/.test(sample)) return 'bash'
  if (!/[{}();=]|^\s*\w+: |\b(?:SELECT|FROM|import|def|docker)\b/m.test(sample)) return 'markdown'
  const { data } = syntax.highlightAuto(sample, {
    subset: ['typescript', 'python', 'bash', 'json', 'yaml', 'sql', 'java', 'go', 'rust', 'cpp', 'xml', 'css'],
  })
  return data?.language ?? 'markdown'
}

// Highlight each revision independently so a deleted string/comment cannot color an addition.
function colorSide(lines: DiffLine[], language: string, result: Map<DiffLine, Token[]>) {
  let start = 0
  let fence = ''
  let lang = language
  function flush(end: number) {
    if (start === end || !syntax.registered(lang)) return
    const text = lines.slice(start, end).map(line => line.text).join('\n')
    const tokens = highlightLines(syntax, lang, text)
    tokens.forEach((row, i) => result.set(lines[start + i]!, row))
  }
  if (language === 'markdown' || language === 'md') {
    for (const [i, line] of lines.entries()) {
      const match = /^\s*(`{3,}|~{3,})\s*([\w#+.-]*)/.exec(line.text)
      if (!match || (fence && (!match[1]!.startsWith(fence) || match[2]))) continue
      flush(i)
      fence = fence ? '' : match[1]!
      lang = fence ? match[2]!.toLowerCase() : language
      start = i + 1
    }
  }
  flush(lines.length)
}

export function diffSyntax(lines: DiffLine[], title: string, override: string) {
  const result = new Map<DiffLine, Token[]>()
  if (override === 'plaintext' || lines.reduce((n, line) => n + line.text.length, 0) > 100_000) return result
  try {
    const language = override || inferLanguage(title, lines)
    colorSide(lines.filter(line => line.kind !== 'added'), language, result)
    colorSide(lines.filter(line => line.kind !== 'deleted'), language, result)
  } catch {
    // Malformed code or an unsupported grammar must never hide a line.
    result.clear()
  }
  return result
}
