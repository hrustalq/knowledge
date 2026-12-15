/**
 * Returns a new array containing only the primitive strings in `value`.
 *
 * A non-array input produces an empty array. Strings are preserved verbatim,
 * including empty and whitespace-only strings; the input is not mutated.
 */
export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
