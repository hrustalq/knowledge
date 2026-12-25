import { memberPrefix } from './fixtures/member-path'
import { expect, test } from '@playwright/test'

// A page created from the editor's Save draft must stay readable (#1462): the
// private draft is the author's, and opening it — by navigation or reload —
// shows what was saved rather than a 404.
const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'

// What an author writes: the blocks the editor schema has to carry.
const MARKDOWN = [
  '## Pasted heading',
  '',
  'A paragraph with a [link](https://example.com/docs) in it.',
  '',
  '- first bullet',
  '- second bullet',
  '',
  '```ts',
  'const answer = 42',
  '```',
  '',
  '| Column A | Column B |',
  '| --- | --- |',
  '| one | two |',
].join('\n')

test.describe('new page saved as a draft', () => {
  let projectId: string
  let prefix: string

  test.beforeAll(async ({ request }) => {
    const project = await request.post(`${API}/v1/projects`, {
      data: { workspaceId: WORKSPACE, name: `Draft save ${Date.now()}` },
    })
    expect(project.ok()).toBe(true)
    ;({ project: { projectId } } = await project.json())
    prefix = await memberPrefix(request, WORKSPACE, projectId)
  })

  test('a refused body upload leaves no page its author cannot open, and the next Save lands it', async ({ page, request }) => {
    await page.goto(prefix + '/create')
    await page.getByRole('textbox', { name: 'Page title' }).fill('Draft save retry')
    const body = page.locator('.ProseMirror').first()
    await body.click()
    await page.keyboard.insertText('## Retried heading\n\nA paragraph.')

    // The store refusing the body is what the report saw: the page is created,
    // the upload fails, and nothing ever finalizes the revision.
    const upload = '**/revisions/**/source.md**'
    await page.route(upload, (route) =>
      route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error><Code>SignatureDoesNotMatch</Code></Error>' }),
    )

    const created = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/v1/documents'),
    )
    await page.getByRole('button', { name: 'Save draft' }).click()
    const { documentId } = await (await created).json()

    // What the report calls a 404: the page reads, its content does not — to its
    // own author, because no revision on the default branch is finalized.
    expect((await request.get(`${API}/v1/documents/${documentId}/content`)).status()).toBe(404)

    // The editor took the page over instead of leaving it behind: the author
    // keeps the text and the next Save writes this same page.
    await expect(page).toHaveURL(prefix + '/documents/draft-save-retry/edit')
    await expect(page.getByText(/did not reach storage/)).toBeVisible()
    await expect(body).toContainText('Retried heading')

    await page.unroute(upload)
    await page.getByRole('button', { name: 'Save draft' }).click()
    await expect(page).toHaveURL(prefix + '/documents/draft-save-retry')
    await expect(page.getByText('Retried heading')).toBeVisible()
    await page.reload()
    await expect(page.getByText('Retried heading')).toBeVisible()

    const content = await request.get(`${API}/v1/documents/${documentId}/content`)
    expect(content.status()).toBe(200)
    expect((await content.json()).markdown).toContain('Retried heading')
  })

  test('the Markdown view carries the page both ways, and saves from either', async ({ page, request }) => {
    await page.goto(prefix + '/create')
    await page.getByRole('textbox', { name: 'Page title' }).fill('Source round trip')

    const toggle = page.getByRole('button', { name: 'Markdown', exact: true })
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')

    // Pasted as Markdown, then read by the rich editor through the schema.
    const source = page.getByRole('textbox', { name: 'Markdown source' })
    await source.fill(MARKDOWN)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')

    const prose = page.locator('.ProseMirror').first()
    await expect(prose.getByRole('heading', { name: 'Pasted heading' })).toBeVisible()
    await expect(prose.locator('li')).toHaveCount(2)
    await expect(prose.getByRole('link', { name: 'link' })).toHaveAttribute('href', 'https://example.com/docs')
    await expect(prose.locator('pre code')).toContainText('const answer = 42')
    await expect(prose.locator('table')).toContainText('one')

    // Back in the source view, the text is the editor's own serialization of
    // what it was given — the round trip both ways, not the textarea's copy.
    await toggle.click()
    await expect(source).toHaveValue(/## Pasted heading/)
    await expect(source).toHaveValue(/^- +first bullet$/m)
    await expect(source).toHaveValue(/\[link\]\(https:\/\/example\.com\/docs\)/)
    await expect(source).toHaveValue(/```ts/)
    await expect(source).toHaveValue(/\| Column A \| Column B \|/)

    const created = page.waitForResponse(
      r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/v1/documents'),
    )
    // Saving from the source view is the same revision path as from the editor.
    await page.getByRole('button', { name: 'Save draft' }).click()
    await expect(page).toHaveURL(prefix + '/documents/source-round-trip')
    await page.reload()

    for (const text of ['Pasted heading', 'first bullet', 'const answer = 42', 'Column A', 'one']) {
      await expect(page.getByText(text, { exact: false }).first()).toBeVisible()
    }
    const { documentId } = await (await created).json()
    const { markdown } = await (await request.get(`${API}/v1/documents/${documentId}/content`)).json()
    // The shapes that were pasted, not the serializer's exact spelling of them.
    expect(markdown).toContain('## Pasted heading')
    expect(markdown).toMatch(/^- +first bullet$/m)
    expect(markdown).toContain('```ts')
    expect(markdown).toContain('| Column A | Column B |')
    expect(markdown).toContain('[link](https://example.com/docs)')
  })
})
