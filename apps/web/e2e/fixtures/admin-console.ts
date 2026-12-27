import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base } from '@playwright/test'

// The browser suite serves only the member app. Build and serve the separate
// console once per worker, with an isolated output directory and loopback port.
export const test = base.extend<object, { adminOrigin: string }>({
  adminOrigin: [async ({}, use) => {
    const { build, preview } = await import('vite')
    const root = fileURLToPath(new URL('../../../admin/', import.meta.url))
    const outDir = await mkdtemp(join(tmpdir(), 'admin-console-'))
    const config = { root, logLevel: 'error' as const, build: { outDir, emptyOutDir: true } }
    try {
      await build(config)
      const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, proxy: {} } })
      try {
        const address = server.httpServer.address()
        if (!address || typeof address === 'string') throw new Error('Missing console port')
        await use('http://127.0.0.1:' + address.port)
      } finally {
        await server.close()
      }
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, { scope: 'worker' }],
  baseURL: async ({ adminOrigin }, use) => use(adminOrigin),
})
