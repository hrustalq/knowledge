/**
 * Returns `value` when `condition` is truthy, otherwise `undefined`.
 *
 * Pair this with `definedProperties` to conditionally include a property
 * without hiding the condition in an object spread. The value is evaluated by
 * the caller before this function is invoked.
 */
export function when<T>(condition: unknown, value: T): T | undefined {
  if (condition) return value;
  return undefined;
}
