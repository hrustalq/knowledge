import { memberPrefix } from './fixtures/member-path'
import { expect, test, type Page } from '@playwright/test'

const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'
let projectId: string
let rootId: string
let targetId: string

test.beforeAll(async ({ request }) => {
  const project = await request.post(`${API}/v1/projects`, {
    data: { workspaceId: WORKSPACE, name: `Graph canvas ${Date.now()}` },
  })
  expect(project.ok()).toBe(true)
  ;({ project: { projectId } } = await project.json())
  const create = (title: string) => request.post(`${API}/v1/documents`, {
    data: {
      workspaceId: WORKSPACE,
      projectId,
      title,
      visibility: 'workspace',
      content: { mode: 'inline', format: 'markdown', text: `# ${title}\n\nThe body.\n` },
    },
  })
  const root = await create('Graph canvas root')
  const target = await create('Graph canvas target')
  expect(root.ok()).toBe(true)
  expect(target.ok()).toBe(true)
  ;({ documentId: rootId } = await root.json())
  ;({ documentId: targetId } = await target.json())
})

let prefix: string
test.beforeEach(async ({ context, baseURL }) => {
  prefix = await memberPrefix(context.request, WORKSPACE, projectId)
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }, { name: 'kn_docs_view', value: 'graph', url: baseURL! }])
})

function fixture(count: number) {
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: i === 0 ? rootId : i === 1 ? targetId : `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    label: i === 0 ? 'Graph canvas root' : i === 1 ? 'Graph canvas target' : `${i % 3 ? 'Knowledge page' : 'Knowledge concept'} ${i}`,
    kind: i === 0 || i % 3 ? 'document' : 'entity',
    status: 'indexed',
    entityType: 'concept',
    degree: 0,
  }))
  const edges = nodes.flatMap((node, i) => i
    ? [...new Set([i >> 1, (i * 137) % i || 0, Math.floor(i * 0.71)])]
        .map((j) => ({ from: node.id, to: nodes[j]!.id, type: 'LINK', extractor: 'explicit', confidence: 1 }))
    : [])
  return { workspaceId: WORKSPACE, projectId, nodes, edges, truncated: false }
}

async function serveGraph(page: Page, count: number) {
  // Existing entity-mode users retain their preference.
  await page.addInitScript(() => localStorage.setItem('kn_graph_opts_workspace', JSON.stringify({ showEntities: true })))
  await page.route('**/api/v1/documents/graph?**', (route) => route.fulfill({ json: fixture(count) }))
}

async function ready(page: Page) {
  await page.locator('canvas[role=application]').waitFor()
  await page.waitForFunction(() => performance.getEntriesByName('knowledge:graph-ready').length > 0)
}

async function openGraph(page: Page, count: number) {
  await serveGraph(page, count)
  await page.goto(prefix + '/documents')
  await ready(page)
}

async function hoverDocument(page: Page): Promise<{ x: number; y: number; label: string }> {
  const canvas = page.locator('canvas[role=application]')
  const box = (await canvas.boundingBox())!
  const card = page.locator('[data-graph-card]')
  await page.mouse.move(1, 1)
  await expect(card).toHaveCount(0)
  for (let y = box.y + 60; y < box.y + box.height - 30; y += 45) {
    for (let x = box.x + Math.min(320, box.width / 4); x < box.x + box.width - 20; x += 45) {
      const onCanvas = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'CANVAS', { x, y })
      if (!onCanvas) continue
      await page.mouse.move(x, y)
      await page.waitForTimeout(35)
      if (await card.count() && (await card.innerText()).includes('page')) {
        return { x, y, label: await card.locator('p').first().innerText() }
      }
    }
  }
  throw new Error('No document node found under the pointer')
}

test('small graphs keep direct hover, drag, keyboard links and preview', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await openGraph(page, 30)
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'main')

  const point = await hoverDocument(page)
  await expect(page.locator('[data-graph-card]')).toContainText('LINK')
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.move(point.x + 70, point.y + 35, { steps: 6 })
  await page.mouse.up()
  await expect(page.locator('[data-slot=sheet-content]')).toHaveCount(0)

  const firstLink = page.locator('canvas').locator('xpath=..').locator('ul a').first()
  const linkedTitle = await firstLink.innerText()
  await firstLink.focus()
  await expect(firstLink).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-slot=sheet-content]')).toBeVisible()
  await expect(page.locator('[data-slot=sheet-content]')).toContainText(linkedTitle)
  await page.getByRole('button', { name: 'Center graph here' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-slot=sheet-content]')).toHaveCount(0)

  await page.locator('canvas').focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('+')
  await page.keyboard.press('0')
  expect(errors).toEqual([])
})

test('dense worker handles hover, modified click, filters during settling, resize and unmount', async ({ page, context }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
  await serveGraph(page, 600)
  await page.goto(prefix + '/documents')
  await page.locator('canvas[role=application]').waitFor({ timeout: 30000 })
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'worker')

  // Replace the projected graph before the opening settle has finished.
  await page.evaluate(() => performance.clearMarks('knowledge:graph-ready'))
  await page.getByRole('button', { name: 'Documents', exact: true }).click()
  await page.locator('input[type=search]').fill('Knowledge page 1')
  await expect(page.locator('input[type=search]')).toHaveValue('Knowledge page 1')
  await page.locator('input[type=search]').clear()

  await ready(page)
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'worker')
  await page.evaluate(() => performance.clearMarks('knowledge:graph-settled'))
  await page.getByRole('button', { name: 'Entities', exact: true }).click()
  await page.waitForFunction(() => performance.getEntriesByName('knowledge:graph-settled').length > 0)

  const lightCanvas = await page.locator('canvas').screenshot()
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect.poll(async () => {
    const darkCanvas = await page.locator('canvas').screenshot()
    return !lightCanvas.equals(darkCanvas)
  }).toBe(true)
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  const point = await hoverDocument(page)
  await expect(page.locator('[data-graph-card]')).toContainText(point.label)
  await page.evaluate(() => performance.clearMarks('knowledge:graph-settled'))
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.move(point.x + 50, point.y + 25, { steps: 5 })
  await page.mouse.up()
  await page.waitForFunction(() => performance.getEntriesByName('knowledge:graph-settled').length > 0)

  const stablePoint = await hoverDocument(page)
  const expectedHref = await page.locator('canvas').locator('xpath=..').locator('ul a').filter({ hasText: stablePoint.label }).first().getAttribute('href')
  const popupPromise = context.waitForEvent('page', { timeout: 5000 })
  await page.keyboard.down('Meta')
  await page.mouse.click(stablePoint.x, stablePoint.y)
  await page.keyboard.up('Meta')
  const popup = await popupPromise
  await popup.waitForURL('**/documents/**')
  expect(new URL(popup.url()).pathname).toBe(expectedHref)
  await popup.close()

  const middlePoint = await hoverDocument(page)
  const middlePopupPromise = context.waitForEvent('page', { timeout: 5000 })
  await page.mouse.click(middlePoint.x, middlePoint.y, { button: 'middle' })
  const middlePopup = await middlePopupPromise
  await middlePopup.waitForURL('**/documents/**')
  await middlePopup.close()

  const previewPoint = await hoverDocument(page)
  await page.mouse.click(previewPoint.x, previewPoint.y)
  await expect(page.locator('[data-slot=sheet-content]')).toBeVisible()
  await page.getByRole('button', { name: 'Center graph here' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-slot=sheet-content]')).toHaveCount(0)

  const before = await page.locator('canvas').evaluate((canvas) => (canvas as HTMLCanvasElement).width)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 760, deviceScaleFactor: 2, mobile: false })
  await expect.poll(() => page.locator('canvas').evaluate((canvas) => (canvas as HTMLCanvasElement).width)).not.toBe(before)
  await expect.poll(() => page.locator('canvas').evaluate((canvas) => {
    const element = canvas as HTMLCanvasElement
    return element.width / element.getBoundingClientRect().width
  })).toBe(2)

  await page.getByRole('tab', { name: 'Tree' }).click()
  await expect(page.locator('canvas')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Graph' }).click()
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'worker')
  expect(errors).toEqual([])
})

test('Escape invalidates a preview action already queued by the worker', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = Worker
    ;(window as unknown as { Worker: unknown }).Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        let handler: ((event: MessageEvent) => void) | null = null
        Object.defineProperty(this, 'onmessage', {
          configurable: true,
          get: () => handler,
          set: (value) => { handler = value },
        })
        this.addEventListener('message', (event) => {
          const message = event.data as { type: string; value?: { type: string } }
          const deliver = () => handler?.call(this, event)
          if (message.type === 'action' && message.value?.type === 'preview') setTimeout(deliver, 300)
          else deliver()
        })
      }
    }
  })
  await openGraph(page, 500)
  await page.waitForFunction(() => performance.getEntriesByName('knowledge:graph-settled').length > 0)
  const point = await hoverDocument(page)
  await page.locator('canvas').focus()
  await page.mouse.click(point.x, point.y)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  await expect(page.locator('[data-slot=sheet-content]')).toHaveCount(0)
})

test('reduced-motion opening and dragging stay on the shared worker engine', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openGraph(page, 500)
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'worker')
  await page.waitForFunction(() => performance.getEntriesByName('knowledge:graph-settled').length > 0)
  const point = await hoverDocument(page)
  await page.mouse.down()
  await page.mouse.move(point.x + 30, point.y + 20, { steps: 3 })
  await page.mouse.up()
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'worker')
})

test('a browser without OffscreenCanvas transfer keeps the dense main renderer', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', { value: undefined, configurable: true })
  })
  await openGraph(page, 600)
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'main')
})

test('worker startup failure after transfer recovers on a fresh main canvas', async ({ page }) => {
  await page.addInitScript(() => {
    const audit = window as unknown as { transferredCanvas?: HTMLCanvasElement }
    const transfer = HTMLCanvasElement.prototype.transferControlToOffscreen
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
      configurable: true,
      value: function (this: HTMLCanvasElement) {
        audit.transferredCanvas = this
        return transfer.call(this)
      },
    })
    ;(window as unknown as { Worker: unknown }).Worker = class {
      onmessage = null
      onerror = null
      onmessageerror = null
      constructor() { throw new Error('intentional worker startup failure') }
      terminate() {}
    }
  })
  await serveGraph(page, 600)
  await page.goto(prefix + '/documents')
  await ready(page)
  await expect(page.locator('canvas')).toHaveAttribute('data-renderer', 'main')
  expect(await page.evaluate(() => {
    const transferred = (window as unknown as { transferredCanvas?: HTMLCanvasElement }).transferredCanvas
    return !!transferred && transferred !== document.querySelector('canvas[role=application]')
  })).toBe(true)
})

test('compact document graph grows from its collapse and follows theme', async ({ page }) => {
  const pair = fixture(2)
  await page.route(`**/api/v1/documents/${rootId}/graph?**`, (route) => route.fulfill({
    json: { documentId: rootId, depth: 1, nodes: pair.nodes.map(({ id, label, kind, entityType }) => ({ id, label, kind, entityType, distance: id === rootId ? 0 : 1 })), edges: pair.edges },
  }))
  await page.goto(`/documents/${rootId}`)
  const toggle = page.locator('.kn-widget-rail').getByRole('button', { name: /^Graph(?: |$)/ })
  await toggle.click()
  await ready(page)
  const canvas = page.locator('canvas[role=application]')
  await expect(canvas).toHaveAttribute('data-renderer', 'main')
  expect(await canvas.evaluate((element) => (element as HTMLCanvasElement).width)).toBeGreaterThan(0)
  expect(await canvas.evaluate((element) => (element as HTMLCanvasElement).height)).toBeGreaterThan(0)

  await page.evaluate(() => document.documentElement.classList.toggle('dark'))
  await toggle.click()
  await expect(canvas).toHaveCount(0)
})

async function openPair(page: Page, mobile = false) {
  const data = fixture(2)
  const nodes = [...data.nodes, { id: 'billing', label: 'Billing', kind: 'entity', entityType: 'service' }]
  const edges = [rootId, targetId].map((from, i) => ({
    from, to: 'billing', type: i ? 'DEPENDS_ON' : 'DESCRIBES', extractor: 'explicit', confidence: 1,
  }))
  const pageLinks = [{ from: rootId, to: targetId }, { from: targetId, to: rootId }]
  await page.route('**/api/v1/documents/graph?**', (route) => route.fulfill({ json: { ...data, nodes, edges, pageLinks } }))
  await page.goto(prefix + '/documents')
  await ready(page)
  const box = (await page.locator('canvas[role=application]').boundingBox())!
  // The only pair is centred in the unobscured canvas, between the controls and timeline.
  return { x: box.x + (box.width + (mobile ? 0 : 264)) / 2, y: box.y + (box.height - 72) / 2 }
}

test('document edge hover, keyboard connections and independent layers', async ({ page }) => {
  const { x, y } = await openPair(page)
  const details = page.getByRole('region', { name: 'Connections' })
  await page.mouse.move(x, y)
  await expect(details).toContainText('Graph canvas root Links to Graph canvas target')
  await expect(details).toContainText('Graph canvas target Links to Graph canvas root')
  await expect(details).not.toContainText('Billing')
  await page.keyboard.press('Escape')
  await expect(details).toHaveCount(0)
  const canvas = page.locator('canvas[role=application]')
  await canvas.press('ArrowDown')
  await page.mouse.click(x, y - 60)
  await expect(details).toContainText('Links to')
  await canvas.press('Escape')
  await canvas.press('0')
  await page.getByRole('checkbox', { name: 'Shared entities' }).check()
  const select = page.getByRole('combobox', { name: 'Connections' })
  await select.focus()
  await select.press('g')
  await expect(details).toContainText('Graph canvas root describes Billing')
  await expect(details).toContainText('Graph canvas target depends on Billing')
  await expect(details).toContainText('Links to')
  await select.press('Tab')
  await expect(details).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(select).toBeFocused()
  await expect(details).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Page links' }).uncheck()
  await page.mouse.move(x, y)
  await expect(details).toContainText('Billing')
  await expect(details).not.toContainText('Links to')
  await page.getByRole('tab', { name: 'List' }).click()
  await expect(page.locator('canvas[role=application]')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Tree' }).click()
  await expect(page.locator('[data-tree-scroll]')).toBeVisible()
})

test('historical views and comparisons never reuse current page links', async ({ page }) => {
  await openPair(page)
  const timeline = page.getByRole('slider', { name: 'Point in time' })
  await expect(timeline).toHaveAttribute('aria-valuemin', /.+/)
  await timeline.press('Home')
  await expect(page.getByText('Page links are available only in the current view.')).toBeVisible()
  const select = page.getByRole('combobox', { name: 'Connections' })
  await expect(select.locator('option')).toHaveCount(3)
  await select.selectOption(rootId)
  await expect(page.getByRole('region', { name: 'Connections' })).toContainText('No connections match these filters.')
  await page.getByRole('button', { name: /^Time / }).click()
  await page.getByRole('checkbox', { name: 'Show changes since' }).check()
  await expect(page.locator('canvas[role=application]')).toHaveAttribute('aria-label', /2 nodes, 0 links/)
})

test.describe('document graph on touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  test('tap to inspect and tap away in Russian', async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
    const { x, y } = await openPair(page, true)
    await page.touchscreen.tap(x, y)
    const details = page.getByRole('region', { name: 'Связи страницы' })
    await expect(details).toContainText('Ссылается на')
    await page.touchscreen.tap(x, y + 100)
    await expect(details).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Связи страницы' })).toBeVisible()
  })
})

for (const backend of ['worker', 'main']) {
  test(`dense document graph uses one request on ${backend}`, async ({ page }) => {
    if (backend === 'main') await page.addInitScript(() => {
      Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', { value: undefined })
    })
    const data = fixture(800)
    const nodes = data.nodes.map((n) => ({ ...n, kind: 'document' }))
    const pageLinks = nodes.flatMap(({ id }, i) => Array.from({ length: 5 }, (_, j) => ({
      from: id, to: nodes[(i + j + 1) % nodes.length]!.id,
    })))
    let reads = 0
    await page.route('**/api/v1/documents/graph?**', (route) => {
      reads++
      return route.fulfill({ json: { ...data, nodes, edges: [], pageLinks, truncated: true } })
    })
    await page.goto(prefix + '/documents')
    await ready(page)
    await expect(page.locator('canvas[role=application]')).toHaveAttribute('data-renderer', backend)
    await expect(page.getByText(/Partial graph/)).toBeVisible()
    await expect(page.getByText('Unlinked pages')).toHaveCount(0)
    await page.getByRole('combobox', { name: 'Connections' }).selectOption(rootId)
    await expect(page.getByRole('region', { name: 'Connections' }).getByRole('listitem')).toHaveCount(10)
    expect(reads).toBe(1)
  })
}
