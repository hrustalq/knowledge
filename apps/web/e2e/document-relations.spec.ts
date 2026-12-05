import { expect, test, type Page, type Locator } from '@playwright/test'
import type { RelationWithProvenance } from '@knowledge/contracts'

// The Связи block on a page (#1599): each relation is a chip carrying an icon
// for the target's kind, the target's name and the edge type, and a provenance
// card on hover, focus or tap. Only a `doc:` graph key navigates — an entity
// target (a component, a concept) offers the card and nothing else, and must
// not look like a link.
//
// The page and its link target are real rows created through the REST route
// (the neighbouring specs' pattern) because the server render reads the detail
// for real; only `GET /v1/documents/:id/relations` is route-mocked, so the
// three shapes the acceptance names — a page, an entity, a long name — are
// served without seeding the graph. The project and its pages are a throwaway
// fixture: this product has no document delete, and a project holding pages
// cannot be removed without moving them elsewhere.
const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'

const PAGE_TARGET = 'Relation target page'
const ENTITY_TARGET = 'Billing webhook'
/** Long enough to truncate inside a chip at any width the rail takes. */
const LONG_NAME =
  'Регламент согласования изменений в архитектуре платформы и порядок их выкатки на продакшен-контур'
const SNIPPET = 'The billing webhook retries a failed delivery three times before it parks the event.'

let projectId: string
let pageId: string
let targetId: string

test.beforeAll(async ({ request }) => {
  const project = await request.post(`${API}/v1/projects`, {
    data: { workspaceId: WORKSPACE, name: `Relation chips ${Date.now()}` },
  })
  expect(project.ok()).toBe(true)
  ;({ project: { projectId } } = await project.json())

  const create = (title: string) =>
    request.post(`${API}/v1/documents`, {
      data: {
        workspaceId: WORKSPACE,
        projectId,
        title,
        visibility: 'workspace',
        content: { mode: 'inline', format: 'markdown', text: `# ${title}\n\nThe body.\n` },
      },
    })
  const source = await create('Relation source page')
  expect(source.ok()).toBe(true)
  ;({ documentId: pageId } = await source.json())
  const target = await create(PAGE_TARGET)
  expect(target.ok()).toBe(true)
  ;({ documentId: targetId } = await target.json())
})

const chips = (page: Page): Locator => page.locator('.kn-widget-rail .kn-relation')
const card = (page: Page) => page.locator('[data-slot=hover-card-content]')

/** The three shapes, in order: a page target, an entity target, a long name. */
function relations(): RelationWithProvenance[] {
  return [
    {
      type: 'DEPENDS_ON',
      from: `doc:${pageId}`,
      to: { key: `doc:${targetId}`, type: 'document', name: PAGE_TARGET },
      provenance: { revisionId: 'revision-1', extractor: 'frontmatter', confidence: 1 },
    },
    {
      type: 'MENTIONS',
      from: `doc:${pageId}`,
      to: { key: 'component:billing-webhook', type: 'component', name: ENTITY_TARGET },
      provenance: {
        revisionId: 'revision-1',
        extractor: 'inferred',
        confidence: 0.83,
        sourceChunkId: 'chunk-1',
        snippet: SNIPPET,
      },
    },
    {
      type: 'RELATES_TO',
      from: `doc:${pageId}`,
      to: { key: 'concept:release-approvals', type: 'concept', name: LONG_NAME },
      provenance: { revisionId: 'revision-1', extractor: 'inferred', confidence: 0.61 },
    },
  ]
}

/** The three shapes plus more entity relations than the preview draws. */
function withFillers(base: RelationWithProvenance[], count: number): RelationWithProvenance[] {
  return [
    ...base,
    ...Array.from({ length: count }, (_, i): RelationWithProvenance => ({
      type: 'RELATES_TO',
      from: `doc:${pageId}`,
      to: { key: `concept:topic-${i + 1}`, type: 'concept', name: `Related topic ${i + 1}` },
      provenance: { revisionId: 'revision-1', extractor: 'inferred', confidence: 0.5 },
    })),
  ]
}

/** Serve the relations read and open the page with the Overview widget open (`?tab=`). */
async function openPage(page: Page, served: RelationWithProvenance[]): Promise<void> {
  await page.route(new RegExp(`/v1/documents/${pageId}/relations$`), (route) =>
    route.fulfill({ json: { documentId: pageId, relations: served } }),
  )
  await page.goto(`/documents/${pageId}?tab=overview`)
  await expect(chips(page).first()).toBeVisible()
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('a page target links, an entity target does not, and both carry the card', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPage(page, relations())

  await expect(chips(page)).toHaveCount(3)
  // Every chip says what it points at and how, and draws its kind as an icon.
  await expect(chips(page).nth(0)).toContainText(PAGE_TARGET)
  await expect(chips(page).nth(0)).toContainText('DEPENDS_ON')
  await expect(chips(page).nth(0).locator('svg')).toHaveCount(1)
  await expect(chips(page).nth(1)).toContainText(ENTITY_TARGET)
  await expect(chips(page).nth(1)).toContainText('MENTIONS')
  await expect(chips(page).nth(2)).toContainText('RELATES_TO')

  // Only the `doc:` target is a link; the entity is a focusable span, so its
  // card still opens from the keyboard but nothing offers a navigation.
  expect(await chips(page).nth(0).evaluate((el) => el.tagName)).toBe('A')
  await expect(chips(page).nth(0)).toHaveAttribute('href', `/documents/${targetId}`)
  expect(await chips(page).nth(1).evaluate((el) => el.tagName)).toBe('SPAN')
  await expect(chips(page).nth(1)).toHaveAttribute('tabindex', '0')

  // The long name truncates inside its chip instead of widening the rail — and
  // the span measured is asserted to hold that name, so an unrelated overflow
  // cannot pass for the truncation the chip promises.
  const longName = chips(page).nth(2).locator('span.truncate')
  await expect(longName).toHaveText(LONG_NAME)
  expect(await longName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

  // Hovering the page target opens the provenance card: extractor and
  // confidence, the full name, and the way through for a reader with no click.
  await chips(page).nth(0).hover()
  await expect(card(page)).toBeVisible()
  await expect(card(page)).toContainText(PAGE_TARGET)
  await expect(card(page)).toContainText('frontmatter · confidence 1')
  await expect(card(page).getByRole('link', { name: 'Open page' })).toHaveAttribute('href', `/documents/${targetId}`)

  await page.keyboard.press('Escape')
  await expect(card(page)).toBeHidden()

  // The entity target's card carries its snippet and offers no link at all.
  await chips(page).nth(1).hover()
  await expect(card(page)).toBeVisible()
  await expect(card(page)).toContainText(ENTITY_TARGET)
  await expect(card(page)).toContainText('inferred · confidence 0.83')
  await expect(card(page)).toContainText('Snippet the relation was inferred from')
  await expect(card(page)).toContainText(SNIPPET)
  await expect(card(page).getByRole('link')).toHaveCount(0)

  // Focus opens the same card, which shows the name the chip had to truncate.
  await page.mouse.move(2, 2)
  await expect(card(page)).toBeHidden()
  await chips(page).nth(2).focus()
  await expect(card(page)).toBeVisible()
  await expect(card(page)).toContainText(LONG_NAME)
  // Blur closes it.
  await chips(page).nth(2).evaluate((el) => (el as HTMLElement).blur())
  await expect(card(page)).toBeHidden()

  // A press on the page target opens that page…
  await chips(page).nth(0).click()
  await expect(page).toHaveURL(new RegExp(`/documents/${targetId}$`))
  await expect(page.getByRole('heading', { level: 1, name: PAGE_TARGET })).toBeVisible()

  // …and a press on an entity target stays where it is. The whole URL is
  // compared, not a prefix: a query or hash change is a navigation too.
  await page.goto(`/documents/${pageId}?tab=overview`)
  await expect(chips(page)).toHaveCount(3)
  const beforeEntityPress = page.url()
  await chips(page).nth(1).click()
  expect(page.url()).toBe(beforeEntityPress)
  await expect(page.getByRole('heading', { level: 1, name: 'Relation source page' })).toBeVisible()
})

test('the twelve-item preview and the and-more control behave as before', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPage(page, withFillers(relations(), 11))

  await expect(chips(page)).toHaveCount(12)
  const more = page.getByRole('button', { name: '+2 more' })
  await expect(more).toBeVisible()

  await more.click()
  await expect(chips(page)).toHaveCount(14)
  // Expanding does not change the chip shape: the page target is still a link.
  await expect(chips(page).nth(0)).toHaveAttribute('href', `/documents/${targetId}`)

  await page.getByRole('button', { name: 'Show fewer' }).click()
  await expect(chips(page)).toHaveCount(12)
})

test('the chips wrap at 390 with no horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openPage(page, withFillers(relations(), 11))

  await expect(chips(page)).toHaveCount(12)
  const boxes = await chips(page).evaluateAll((els) =>
    els.map((el) => {
      const box = el.getBoundingClientRect()
      return { left: box.left, right: box.right, top: Math.round(box.top) }
    }),
  )
  // More than one line: the row wraps instead of running off the screen.
  expect(new Set(boxes.map((b) => b.top)).size).toBeGreaterThan(1)
  expect(boxes.every((b) => b.left >= -0.5 && b.right <= 390.5)).toBe(true)

  // The block itself never pans sideways, and neither does the page.
  const row = page.locator('.kn-relations')
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)

  // The long name still truncates rather than forcing the chip wider — measured
  // on the span that holds that name, not on whichever chip sits second.
  const longName = chips(page).nth(2).locator('span.truncate')
  await expect(longName).toHaveText(LONG_NAME)
  expect(await longName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
})

// A phone has no hover: there the chip is a popover's trigger, and one tap
// opens the card — `(hover: hover)` is what the component asks, so this context
// exercises the touch branch the desktop cases never reach.
test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('a tap opens the card, and a page target is opened from the card', async ({ page }) => {
    await openPage(page, relations())
    const panel = page.locator('[data-slot=popover-content]')

    // An entity target: the tap opens the card and the page stays put — the
    // whole URL, so a query or hash change cannot pass as "did not navigate".
    const opened = page.url()
    await chips(page).nth(1).tap()
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('inferred · confidence 0.83')
    await expect(panel).toContainText(SNIPPET)
    await expect(panel.getByRole('link')).toHaveCount(0)
    expect(page.url()).toBe(opened)
    // A second tap closes it, so only one card is open at a time below.
    await chips(page).nth(1).tap()
    await expect(panel).toBeHidden()

    // A page target: the tap opens the card instead of navigating, and the
    // card's own link is the way through.
    await chips(page).nth(0).tap()
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('frontmatter · confidence 1')
    expect(page.url()).toBe(opened)
    await expect(panel.getByRole('link', { name: 'Open page' })).toHaveAttribute('href', `/documents/${targetId}`)

    await panel.getByRole('link', { name: 'Open page' }).click()
    await expect(page).toHaveURL(new RegExp(`/documents/${targetId}$`))
  })
})
