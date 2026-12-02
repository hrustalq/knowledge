/**
 * The line a moment belongs to: the last segment whose `start` the playhead has
 * reached, or `null` before the first one.
 *
 * A pause between two lines keeps the line just spoken — a player is never
 * between lines — and a time past the end answers the last line. Used by the
 * memo and note transcript players (#1453: moved out of the memo module so
 * notes could reach it without importing another module).
 */
export function segmentAt(
  segments: ReadonlyArray<{ i: number; start: number; end: number }>,
  seconds: number,
): number | null {
  let found: number | null = null
  for (const s of segments) {
    if (s.start > seconds) break
    found = s.i
  }
  return found
}
