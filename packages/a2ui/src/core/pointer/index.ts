/**
 * RFC 6901 JSON Pointers — how an A2UI property names a place in a surface's
 * data model. Two operations only: read a path, and write one without mutating
 * the model it came from (the renderer's state is a value, so an edit is a new
 * data model and Vue sees the change).
 */
import type { A2uiPointer } from '@knowledge/a2ui/protocol'

/** `/a/b~1c` → `['a', 'b/c']`; `""` and `/` are both the root. */
export function pointerSegments(path: A2uiPointer): string[] {
  if (!path || path === '/') return []
  const raw = path.startsWith('/') ? path.slice(1) : path
  return raw.split('/').map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
}

/** The value at `path`, or `undefined` when the path or any step is missing. */
export function getAtPointer(root: unknown, path: A2uiPointer): unknown {
  let node: unknown = root
  for (const segment of pointerSegments(path)) {
    if (node === null || typeof node !== 'object') return undefined
    node = Array.isArray(node) ? node[Number(segment)] : (node as Record<string, unknown>)[segment]
  }
  return node
}

/**
 * A copy of `root` with `value` written at `path`. Missing intermediate
 * objects are created; `null` deletes the key (the v1.0 delete rule); an
 * array segment is an index.
 */
export function setAtPointer(
  root: Record<string, unknown>,
  path: A2uiPointer,
  value: unknown,
): Record<string, unknown> {
  const segments = pointerSegments(path)
  if (segments.length === 0) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  }
  return assign(root, segments, value) as Record<string, unknown>
}

function assign(node: unknown, segments: string[], value: unknown): unknown {
  const [head, ...rest] = segments
  if (head === undefined) return value
  if (rest.length === 0) {
    if (Array.isArray(node)) {
      const copy = [...node]
      copy[Number(head)] = value
      return copy
    }
    const copy: Record<string, unknown> = { ...asRecord(node) }
    if (value === null) delete copy[head]
    else copy[head] = value
    return copy
  }
  const child = isRecord(node) ? node[head] : Array.isArray(node) ? node[Number(head)] : undefined
  const next = assign(child, rest, value)
  if (Array.isArray(node)) {
    const copy = [...node]
    copy[Number(head)] = next
    return copy
  }
  return { ...asRecord(node), [head]: next }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The object to copy from — an empty one when the node is not a record yet. */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}
