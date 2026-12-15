/**
 * The `@call` functions of the A2UI basic catalog, as the renderer evaluates
 * them, and the resolver every dynamic property goes through.
 *
 * Pure functions over the data model. Formatting takes an explicit locale
 * (`ctx.locale`) rather than the host's: the agent and the client must agree
 * on what `${formatDate…}`, and a server rendering in another locale would
 * not.
 */
import type { A2uiFunctionCall } from '@knowledge/a2ui/protocol'
import { getAtPointer } from '@knowledge/a2ui/pointer'

/** Everything resolving a dynamic value needs: the data model, a locale, and the list scope. */
export interface A2uiResolveContext {
  dataModel: Record<string, unknown>
  /** BCP 47 tag for the formatting functions. Defaults to `en`. */
  locale?: string
  /** Absolute pointer of the list item this component sits in, when it is a template repeat. */
  scope?: string
  /** 0-based index of that item — what `{"@call": "@index"}` returns. */
  index?: number
}

const DEFAULT_LOCALE = 'en'

/** A validation function's answer — what the basic catalog calls `validationResult`. */
export interface A2uiValidationResult {
  valid: boolean
  message?: string
}

type A2uiFunction = (args: Record<string, unknown>, ctx: A2uiResolveContext) => unknown

/**
 * A local path (`"name"`) is relative to the list item being rendered, an
 * absolute one (`"/guests/0/name"`) always starts at the root of the model.
 */
export function resolvePath(path: string, scope?: string): string {
  if (path.startsWith('/')) return path
  return scope ? `${scope}/${path}` : `/${path}`
}

/** Evaluate one dynamic value: a literal, a `@path` read, or a `@call` function. */
export function resolveDynamic(value: unknown, ctx: A2uiResolveContext): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => resolveDynamic(item, ctx))
  const binding = value as Record<string, unknown>
  if (typeof binding['@path'] === 'string') {
    return getAtPointer(ctx.dataModel, resolvePath(binding['@path'], ctx.scope))
  }
  if (typeof binding['@call'] === 'string') {
    const call = binding as unknown as A2uiFunctionCall
    return evaluateFunction(call['@call'], resolveArgs(call.args ?? {}, ctx), ctx)
  }
  return value
}

function resolveArgs(args: Record<string, unknown>, ctx: A2uiResolveContext): Record<string, unknown> {
  const resolved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) resolved[key] = resolveDynamic(value, ctx)
  return resolved
}

/** Run a catalog function by name. An unknown name resolves to `undefined`. */
export function evaluateFunction(
  name: string,
  args: Record<string, unknown>,
  ctx: A2uiResolveContext,
): unknown {
  if (name.startsWith('@')) return systemFunction(name, args, ctx)
  const fn = FUNCTIONS[name]
  return fn ? fn(args, ctx) : undefined
}

/** Whether the catalog's `@call` name is implemented here. */
export function hasFunction(name: string): boolean {
  return name in FUNCTIONS || name.startsWith('@')
}

function systemFunction(name: string, args: Record<string, unknown>, ctx: A2uiResolveContext): unknown {
  if (name !== '@index') return undefined
  const offset = typeof args.offset === 'number' ? args.offset : 0
  return (ctx.index ?? 0) + offset
}

const FUNCTIONS: Record<string, A2uiFunction> = {
  formatString: (args, ctx) => formatString(String(args.value ?? ''), ctx),
  formatNumber: (args, ctx) => formatNumber(args, ctx),
  formatCurrency: (args, ctx) => formatCurrency(args, ctx),
  formatDate: (args, ctx) => formatDate(args.value, args.format, localeOf(ctx)),
  pluralize: (args, ctx) => {
    const category = new Intl.PluralRules(localeOf(ctx)).select(Number(args.value ?? 0))
    return String(args[category] ?? args.other ?? '')
  },
  required: (args) => (isEmpty(args.value) ? invalid('required') : valid()),
  length: (args) => {
    const value = args.value
    const size = typeof value === 'string' || Array.isArray(value) ? value.length : NaN
    if (Number.isNaN(size)) return invalid('length')
    if (typeof args.min === 'number' && size < args.min) return invalid('tooShort')
    if (typeof args.max === 'number' && size > args.max) return invalid('tooLong')
    return valid()
  },
  numeric: (args) => {
    const value = Number(args.value)
    if (!Number.isFinite(value)) return invalid('numeric')
    if (typeof args.min === 'number' && value < args.min) return invalid('tooSmall')
    if (typeof args.max === 'number' && value > args.max) return invalid('tooLarge')
    return valid()
  },
  email: (args) =>
    typeof args.value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.value) ? valid() : invalid('email'),
  regex: (args) => {
    if (typeof args.value !== 'string' || typeof args.pattern !== 'string') return invalid('regex')
    try {
      return new RegExp(args.pattern, 'u').test(args.value) ? valid() : invalid('regex')
    } catch {
      return invalid('regex')
    }
  },
  and: (args) => Array.isArray(args.values) && args.values.length > 0 && args.values.every(Boolean),
  or: (args) => Array.isArray(args.values) && args.values.some(Boolean),
  not: (args) => !args.value,
  // Opening a URL needs user activation, which only an action can supply: the
  // renderer handles this call on click rather than resolving it as a value.
  openUrl: () => undefined,
}

/** Names the catalog may offer the model — `@index` is positional, not listed. */
export const A2UI_FUNCTION_NAMES = Object.keys(FUNCTIONS) as readonly string[]

/** Names an `action.functionCall` may run on the renderer without a round trip. */
export const A2UI_LOCAL_ACTIONS = ['openUrl'] as const

function localeOf(ctx: A2uiResolveContext): string {
  return ctx.locale ?? DEFAULT_LOCALE
}

function valid(): A2uiValidationResult {
  return { valid: true }
}

function invalid(message: string): A2uiValidationResult {
  return { valid: false, message }
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true
  return Array.isArray(value) && value.length === 0
}

function formatString(value: string, ctx: A2uiResolveContext): string {
  return value
    .replace(/(?<!\\)\$\{([^}]*)\}/g, (_whole, expression: string) => {
      const path = expression.trim()
      // A function call (`${formatDate(…)}`) is not interpolated here: only a
      // pointer read is, absolute or relative to the list item being rendered.
      if (!/^\/?[\w~.\-/]+$/.test(path)) return expression
      const read = getAtPointer(ctx.dataModel, resolvePath(path, ctx.scope))
      return read === null || read === undefined ? '' : String(read)
    })
    .replace(/\\\$\{/g, '${')
}

function formatNumber(args: Record<string, unknown>, ctx: A2uiResolveContext): string {
  const value = Number(args.value)
  if (!Number.isFinite(value)) return ''
  const decimals = typeof args.decimals === 'number' ? Math.max(0, Math.trunc(args.decimals)) : undefined
  return new Intl.NumberFormat(localeOf(ctx), {
    useGrouping: args.grouping !== false,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value)
}

function formatCurrency(args: Record<string, unknown>, ctx: A2uiResolveContext): string {
  const value = Number(args.value)
  if (!Number.isFinite(value) || typeof args.currency !== 'string') return ''
  const decimals = typeof args.decimals === 'number' ? Math.max(0, Math.trunc(args.decimals)) : undefined
  return new Intl.NumberFormat(localeOf(ctx), {
    style: 'currency',
    currency: args.currency,
    useGrouping: args.grouping !== false,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value)
}

/** A Unicode TR35 pattern subset — the tokens the catalog documents. */
function formatDate(value: unknown, format: unknown, locale: string): string {
  const date = value instanceof Date ? value : new Date(value as string | number)
  if (Number.isNaN(date.getTime())) return ''
  const pattern = typeof format === 'string' && format ? format : 'yyyy-MM-dd'
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format(date)
  const hour12 = date.getHours() % 12 === 0 ? 12 : date.getHours() % 12
  return pattern.replace(/yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|EE|E|HH|H|hh|h|mm|m|ss|s|a/g, (token) => {
    switch (token) {
      case 'yyyy':
        return pad(date.getFullYear(), 4)
      case 'yy':
        return pad(date.getFullYear() % 100)
      case 'MMMM':
        return part({ month: 'long' })
      case 'MMM':
        return part({ month: 'short' })
      case 'MM':
        return pad(date.getMonth() + 1)
      case 'M':
        return String(date.getMonth() + 1)
      case 'dd':
        return pad(date.getDate())
      case 'd':
        return String(date.getDate())
      case 'EEEE':
        return part({ weekday: 'long' })
      case 'EE':
      case 'E':
        return part({ weekday: 'short' })
      case 'HH':
        return pad(date.getHours())
      case 'H':
        return String(date.getHours())
      case 'hh':
        return pad(hour12)
      case 'h':
        return String(hour12)
      case 'mm':
        return pad(date.getMinutes())
      case 'm':
        return String(date.getMinutes())
      case 'ss':
        return pad(date.getSeconds())
      case 's':
        return String(date.getSeconds())
      case 'a':
        return part({ hour: 'numeric', hour12: true }).split(' ').pop() ?? ''
      default:
        return token
    }
  })
}

function pad(value: number, size = 2): string {
  return String(value).padStart(size, '0')
}
