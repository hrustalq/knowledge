/**
 * Narrows `value` to a non-null, non-array object.
 *
 * This is a runtime shape guard, not a plain-object or prototype check: class
 * instances, dates, maps, and objects with null prototypes all pass. Functions
 * and arrays do not.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
