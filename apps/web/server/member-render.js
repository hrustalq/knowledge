import { Worker } from 'node:worker_threads'

// A timer on the rendering thread cannot interrupt a synchronous loop (#2074).
// Keep one warm member renderer. Only a stalled event loop costs the worker,
// so a slow API request cannot cancel other renders.
export function createMemberRenderer({
  entry = new URL('../dist/server/entry-server.js', import.meta.url).href,
  stallMs = 10_000,
} = {}) {
  let worker
  let nextId = 0
  let watchdog
  const pending = new Map()

  function fail(thread, error) {
    // An old thread can exit after its replacement has started.
    if (worker !== thread) return
    worker = undefined
    clearTimeout(watchdog)
    for (const job of pending.values()) job.reject(error)
    pending.clear()
  }

  function start() {
    const thread = new Worker(new URL('./member-worker.js', import.meta.url), { workerData: { entry, stallMs } })

    thread.on('error', error => fail(thread, error))
    thread.on('exit', code => fail(thread, new Error(`Member renderer exited (${code})`)))
    thread.on('message', message => {
      if (worker !== thread) return
      if (pending.size) watchdog.refresh()
      if (!message) return // heartbeat
      const { id, result, error } = message
      const job = pending.get(id)
      pending.delete(id)
      if (!pending.size) clearTimeout(watchdog)
      if (error) job.reject(error)
      else job.resolve(result)
    })
    thread.unref()
    return thread
  }

  return function render(url, context) {
    worker ??= start()
    const id = ++nextId
    return new Promise((resolve, reject) => {
      worker.postMessage({ id, url, context })
      if (!pending.size) {
        watchdog = setTimeout(() => {
          const stalled = worker
          fail(stalled, new Error(`Member renderer stalled for ${stallMs} ms`))
          void stalled.terminate()
        }, stallMs)
      }
      pending.set(id, { resolve, reject })
    })
  }
}
