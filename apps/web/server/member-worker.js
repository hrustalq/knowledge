import { parentPort, workerData } from 'node:worker_threads'
import './ssr-runtime.js'

const { render } = await import(workerData.entry)

setInterval(() => parentPort.postMessage(null), workerData.stallMs / 4).unref()
parentPort.on('message', async ({ id, url, context }) => {
  try {
    parentPort.postMessage({ id, result: await render(url, context) })
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error : new Error('Member render failed') })
  }
})
