import { expect, it } from 'vitest'
import { createMemberRenderer } from './member-render.js'

it('recovers from a blocked workspace home without mixing concurrent renders or killing slow reads', async () => {
  const entry = 'data:text/javascript,' + encodeURIComponent(`
    export async function render(url, ctx) {
      if (url === '/stuck') for (;;) {}
      if (url === '/slow') await new Promise(resolve => setTimeout(resolve, 750))
      if (url === '/error') throw new Error('bad page')
      return ctx.workspaceId
    }
  `)
  const render = createMemberRenderer({ entry, stallMs: 500 })
  const a = { workspaceId: 'a' }
  const b = { workspaceId: 'b' }
  await expect(Promise.all([render('/slow', a), render('/', b)])).resolves.toEqual(['a', 'b'])
  await expect(render('/error', a)).rejects.toThrow('bad page')
  const jobs = await Promise.allSettled([render('/stuck', a), render('/', b)])
  for (const job of jobs) {
    expect(job.status).toBe('rejected')
    expect(job.reason.message).toMatch(/stalled/)
  }
  await expect(render('/', b)).resolves.toBe('b')
})
