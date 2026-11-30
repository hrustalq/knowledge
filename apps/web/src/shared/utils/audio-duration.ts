/**
 * The length a file declares, read by the browser before anything uploads, so
 * an over-long recording is refused at the door. `null` when the browser cannot
 * decode the container — the worker's ffprobe is the real check either way.
 *
 * Shared by the memo uploader and the note uploader (#1454): `no-module-to-module`
 * forbids `notes` importing `modules/memos`, and two copies of a five-second
 * timeout would drift the day one of them learnt to retry. Browser-only — an
 * `Audio` element and `URL.createObjectURL` — so it has no unit spec: the
 * component that calls it is proven in the browser.
 */
export function readDurationSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const audio = new Audio()
    const done = (value: number | null) => {
      URL.revokeObjectURL(url)
      resolve(value)
    }
    const timer = setTimeout(() => done(null), 5000)
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => {
      clearTimeout(timer)
      done(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null)
    }
    audio.onerror = () => {
      clearTimeout(timer)
      done(null)
    }
    audio.src = url
  })
}
