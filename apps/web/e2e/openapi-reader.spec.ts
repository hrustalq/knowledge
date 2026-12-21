import { expect, test } from '@playwright/test'
import { getOrderKey, patchOrderKey, seedOrders } from './fixtures/openapi-orders'

test('the large Orders spec opens by operation key and a later revision removes only GET', async ({ request, page }) => {
  const { documentId, removedRevisionId } = await seedOrders(request)
  const reader = `/documents/${documentId}`
  await page.goto(`${reader}?op=${encodeURIComponent(getOrderKey)}`)
  const get = page.locator(`[data-op="${getOrderKey}"]`)
  await expect(get).toContainText('Look up a purchase', { timeout: 30_000 })
  await expect(get).toContainText('expand')
  await page.goto(`${reader}?revision=${removedRevisionId}&op=${encodeURIComponent(patchOrderKey)}`)
  await expect(page.locator(`[data-op="${patchOrderKey}"]`)).toContainText('Update a purchase', { timeout: 20_000 })
  await expect(get).toHaveCount(0)
})
