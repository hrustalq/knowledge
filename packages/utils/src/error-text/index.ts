/**
 * Returns an `Error`'s message verbatim, or `String(value)` for other values.
 *
 * No trimming, fallback, translation, or `Error.cause` traversal is applied.
 * Consequently an empty message stays empty, `null` becomes `'null'`, and
 * `undefined` becomes `'undefined'`.
 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
