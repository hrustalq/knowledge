import { CHAT_COMMANDS, type ChatCommandName, type Locale } from '@knowledge/contracts'
import { createLocalSearch } from '@/shared/utils/local-search'

/** What the composer can offer after `/` (#1249), in catalogue order. */
export const COMPOSER_COMMANDS = (Object.keys(CHAT_COMMANDS) as ChatCommandName[]).filter((name) =>
  (CHAT_COMMANDS[name].surfaces as readonly string[]).includes('web'),
)

/** Commands that take a value, picked from a list after the name. */
export const ARG_COMMANDS: ReadonlySet<ChatCommandName> = new Set(['model', 'agent-key', 'skill', 'page'])

export type SlashState =
  | { step: 'command'; query: string }
  | { step: 'arg'; command: ChatCommandName; query: string }
  | null

/**
 * The draft as the command menu reads it. `/mo` and `/modle` are both a
 * command step carrying the typed term — ranking is presentation and lives in
 * {@link createCommandRanking} — while an exact command with its argument is
 * the argument step. Anything else (no leading slash, a second line, text
 * after a command that takes none, an unknown name with a space) is null: the
 * draft is sent as typed.
 *
 * The grammar is #1249's, unchanged: only an exact catalogue name is ever a
 * command, so Enter can never send a fuzzy name as text.
 */
export function slashState(draft: string, offered: readonly ChatCommandName[]): SlashState {
  const m = /^\/([a-z-]*)(?: (.*))?$/.exec(draft)
  if (!m) return null
  const name = m[1] ?? ''
  const arg = m[2]
  const exact = offered.find((c) => c === name)
  if (exact && arg !== undefined) {
    if (ARG_COMMANDS.has(exact)) return { step: 'arg', command: exact, query: arg }
    return arg.trim() ? null : { step: 'command', query: name }
  }
  if (arg !== undefined) return null
  return { step: 'command', query: name }
}

/** One row the command step ranks: the name and its catalogue description. */
export interface CommandCandidate {
  name: ChatCommandName
  description: string
}

/** The command rows for a locale, in catalogue order. */
export function commandCandidates(offered: readonly ChatCommandName[], locale: Locale): CommandCandidate[] {
  return offered.map((name) => ({ name, description: CHAT_COMMANDS[name].description[locale] }))
}

/**
 * Build the command step's ranker over one offered list. The name weighs
 * double the description, and an exact or prefix name leads whatever score
 * Fuse gives, so `/modle` puts `/model` first while a word from a command's
 * own description still finds it. An empty term answers every offered command
 * in catalogue order — the surface's "no query → full list" branch.
 *
 * Build it over `offered` and the locale, never over the draft: the component
 * holds it in a `computed` so typing only searches.
 */
export function createCommandRanking(candidates: readonly CommandCandidate[]): (query: string) => ChatCommandName[] {
  const search = createLocalSearch(candidates, {
    keys: [
      { name: 'name', weight: 2 },
      { name: 'description', weight: 1 },
    ],
  })
  const nameOf = (candidate: CommandCandidate) => candidate.name
  const tier = (name: string, needle: string) => (name === needle ? 0 : name.startsWith(needle) ? 1 : 2)
  return (query) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return candidates.map(nameOf)
    return search(needle)
      .sort(
        (a, b) =>
          tier(nameOf(a.item), needle) - tier(nameOf(b.item), needle) ||
          a.score - b.score ||
          nameOf(a.item).localeCompare(nameOf(b.item)),
      )
      .map((hit) => nameOf(hit.item))
  }
}

/** A row the argument step ranks: the label a person reads, and its hint. */
export interface ArgCandidate {
  label: string
  hint?: string | null
}

/**
 * Build the argument step's ranker over one dataset (models, agents, skills or
 * pages). The label weighs double the hint, so `/model gemini` finds a
 * provider's models through the hint. An empty term answers every row in list
 * order — the surface's "no query → full list" branch, and the page cap is
 * applied *after* ranking, by the surface.
 */
export function createArgRanking<T extends ArgCandidate>(rows: readonly T[]): (query: string) => T[] {
  const search = createLocalSearch(rows, {
    keys: [
      { name: 'label', weight: 2 },
      { name: 'hint', weight: 1 },
    ],
  })
  return (query) => (query.trim() ? search(query).map((hit) => hit.item) : [...rows])
}

/** Symbols are only special at the start of a single-line draft. Leave
 * prices, headings, issue numbers and paths alone. Skills can have localized
 * names, spaces and digits outside the command grammar. */
export function composerState(draft: string, offered: readonly ChatCommandName[]): SlashState {
  const symbol = /^([@$#])([^\s].*)?$/.exec(draft)
  if (symbol) {
    const query = symbol[2] ?? ''
    if (symbol[1] === '#' && /^\d/.test(query)) return null
    if (symbol[1] === '$' && /^\d[\d.,\s]*$/.test(query)) return null
    const command = symbol[1] === '#' ? 'agent-key' : 'page'
    if (offered.includes(command) || draft === '#') return { step: 'arg', command, query }
    return null
  }
  const state = slashState(draft, offered)
  if (state || !/^\/[\p{L}\p{N}_.-][\p{L}\p{N}_. -]*$/u.test(draft)) return state
  const query = draft.slice(1)
  if (offered.some((name) => query.startsWith(name + ' '))) return null
  return { step: 'command', query }
}

/** Recency changes the default order only. A typed query keeps search relevance. */
export function recentFirst<T extends { key: string }>(rows: T[], recent: string[]): T[] {
  if (!recent.length) return rows
  const order = new Map(recent.map((key, index) => [key, index]))
  return rows.sort((a, b) => (order.get(a.key) ?? recent.length) - (order.get(b.key) ?? recent.length))
}
