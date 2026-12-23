import { mergeRequestReferences } from '@knowledge/contracts'

export interface ChatReference {
  kind: 'page' | 'skill'
  id: string
  label: string
}

export function mentionText(ref: ChatReference) {
  return (ref.kind === 'page' ? '@' : '/') + ref.label
}

/** Only a choice from the menu binds an ID. Editing away its last occurrence unbinds it. */
export function hasMention(text: string, ref: ChatReference) {
  const token = mentionText(ref)
  let at = text.indexOf(token)
  while (at !== -1) {
    if (isMention(text, at, token)) return true
    at = text.indexOf(token, at + 1)
  }
  return false
}

function isMention(text: string, start: number, token: string) {
  const after = text.slice(start + token.length, start + token.length + 2)
  return (start === 0 || /\s/.test(text[start - 1]!)) && !/^[\p{L}\p{N}_]/u.test(after)
}

/** Find the active prefix on this line, preserving everything outside it. */
export function commandRange(text: string, caret: number, mentions: ChatReference[]) {
  const before = text.slice(0, caret)
  let start = 0
  let boundUntil = 0
  const tokens = mentions.map(mentionText)
  // A title can itself contain a shortcut, e.g. “Billing / Support”.
  for (const match of before.matchAll(/(?<!\S)[@$/]/g)) {
    if (match.index < boundUntil) continue
    start = match.index
    for (const token of tokens) {
      if (text.startsWith(token, start) && isMention(text, start, token)) {
        boundUntil = Math.max(boundUntil, start + token.length)
      }
    }
  }
  const query = start < boundUntil ? '' : before.slice(start)
  return { start, end: caret, query }
}

export interface MessagePart {
  text: string
  to?: string
  kind?: ChatReference['kind']
}

/** Render only IDs supplied with the turn and names visible to this viewer.
 * Toolbar selections that have no inline text appear after the message. */
export function userMessageParts(text: string, references: ChatReference[]) {
  const parts: MessagePart[] = []
  const used = new Set<ChatReference>()
  const candidates = [...references].sort((a, b) => b.label.length - a.label.length)
  const requests = new Map(mergeRequestReferences(text).map(m => [m.index, m]))
  let start = 0
  for (const match of text.matchAll(/[@/!]/g)) {
    const index = match.index
    if (index < start) continue
    const request = requests.get(index)
    const choices = candidates.filter(ref => {
      const token = mentionText(ref)
      return text.startsWith(token, index) && isMention(text, index, token)
    })
    const ref = choices.find(candidate => !used.has(candidate)) ?? choices[0]
    if (!ref && !request) continue
    if (index > start) parts.push({ text: text.slice(start, index) })
    if (ref) {
      parts.push(referencePart(ref))
      used.add(ref)
    } else if (request) {
      parts.push({ text: request[0], to: `/merge-requests/${request[1]}` })
    }
    start = index + parts.at(-1)!.text.length
  }
  if (start < text.length) parts.push({ text: text.slice(start) })
  const attached = references.filter(ref => !used.has(ref)).map(referencePart)
  return { parts, attached }
}

function referencePart(ref: ChatReference): MessagePart {
  const part: MessagePart = { text: mentionText(ref), kind: ref.kind }
  if (ref.kind === 'page') part.to = `/documents/${ref.id}`
  return part
}
