/**
 * Make an async read single-flight: a caller that arrives while one call is
 * still out gets that call's promise instead of starting a second one.
 *
 * This is what removes a second read of the same key: at best it is a duplicate
 * request, and where the client answers it as a refetch (`cancelRefetch`) it
 * rejects the first caller with `CancelledError` for a read that was never in
 * trouble. One call at a time, and neither can happen.
 *
 * It refuses two things. It never starts a second call while one is in flight,
 * so the caller that already has a promise is the one that answers every
 * arrival. And it never swallows a rejection: every caller is handed the same
 * promise, so the failure reaches all of them — while the slot frees on a
 * rejection exactly as on a resolve, because a read that failed must not pin
 * the caller to that failure for the rest of the session.
 */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null
  return () => {
    // A synchronous throw from `fn` never reaches the slot, so the next caller
    // still starts a call rather than sharing a promise that does not exist.
    if (inFlight) return inFlight
    inFlight = fn().finally(() => {
      inFlight = null
    })
    return inFlight
  }
}
