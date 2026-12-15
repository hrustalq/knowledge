/**
 * Returns the trimmed string, or `null` for nullish or whitespace-only input.
 *
 * Non-blank strings retain their trimmed contents, including `'0'`. The input
 * is not mutated.
 */
export function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
