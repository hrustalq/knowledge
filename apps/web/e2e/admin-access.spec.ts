import { expect, type Page } from '@playwright/test'
import { test } from './fixtures/admin-console'

const initial = {
  revision: 1, firstRun: true, passwordLogin: true, workspaceName: null,
  policy: { registration: 'invitation-only', requireVerifiedEmail: true, workspaceCreation: 'admin-only', defaultMembership: null },
}
const workspace = { workspaceId: '11111111-1111-1111-1111-111111111111', name: 'Design', slug: 'design' }
test.beforeEach(async ({ page }) => {
  await page.route('**/v1/workspaces', route => route.fulfill({ json: { workspaces: [workspace] } }))
})
const confirmation = { defaultMembership: null, registration: 'open', requireVerifiedEmail: true, workspaceCreation: 'self-service' }
const button = (page: Page, name: RegExp) => page.getByRole('button', { name })
const radio = (page: Page, name: RegExp) => page.getByRole('radio', { name })
const next = /Continue|Далее/
const confirm = /Confirm and save|Подтвердить и сохранить/
const saveRegistration = /Save — Registration|Сохранить — Регистрация/
const saveEmail = /Save — Email|Сохранить — Подтверждение/
const saveCreation = /Save — Workspace|Сохранить — Создание/

async function tabTo(page: Page, name: RegExp) {
  await page.keyboard.press('Tab')
  await expect(button(page, name)).toBeFocused()
}

async function fits(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test.describe(`Registration & Access · ${locale} · ${width}px`, () => {
      test.use({ locale, viewport: { width, height: 800 } })
      test('previews approval and chooses a workspace role before saving only that section', async ({ page }) => {
        const writes: object[] = []
        let snapshot = { ...initial, firstRun: false, workspaceName: null as string | null }
        await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
        await page.route('**/v1/admin/access-policy', route => {
          if (route.request().method() === 'PATCH') {
            const { revision, ...patch } = route.request().postDataJSON()
            writes.push({ revision, ...patch })
            const policy = { ...snapshot.policy, ...patch }
            snapshot = { ...snapshot, policy, revision: revision + 1, workspaceName: policy.defaultMembership ? workspace.name : null }
          }
          return route.fulfill({ json: snapshot })
        })
        await page.route('**/v1/workspaces', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
        await page.goto('/admin/access')
        const target = page.getByRole('combobox').first()
        const role = page.getByRole('combobox').nth(1)
        const saveMembership = button(page, /Save — Automatic|Сохранить — Автоматическое/)
        await expect(page.getByRole('alert')).toContainText(/Could not load|Не удалось загрузить/)
        await expect(target).toBeDisabled()
        await button(page, /Refresh workspaces|Обновить список/).press('Enter')
        await expect(target).toBeFocused()
        expect(await target.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        await page.keyboard.press('ArrowDown')
        await page.keyboard.press('Tab')
        await expect(role).toBeFocused()
        await expect(role).toHaveValue('viewer')
        await page.keyboard.press('ArrowDown')
        await expect(role).toHaveValue('editor')
        await page.keyboard.press('ArrowDown')
        await expect(role).toHaveValue('admin')
        await expect(page.getByText(/no platform administration rights|не даёт прав администратора платформы/)).toBeVisible()
        await fits(page, width)
        const approval = radio(page, /Approval required|С одобрением/)
        await approval.first().press('Space')
        await approval.last().press('Space')
        await expect(page.getByText(/Registered users can request|могут подать заявку на создание/)).toBeVisible()
        await expect(page.getByText(/no workspace membership|не даёт доступа к пространствам/)).toBeVisible()
        await button(page, saveRegistration).press('Enter')
        await expect(button(page, saveRegistration)).toBeDisabled()
        await expect(page.getByText(/in effect at approval|на момент одобрения/)).toBeVisible()
        await expect(saveMembership).toBeEnabled()
        await saveMembership.press('Enter')
        await expect(saveMembership).toBeDisabled()
        await expect(button(page, saveCreation)).toBeEnabled()
        await button(page, saveCreation).press('Enter')
        await expect(button(page, saveCreation)).toBeDisabled()
        await expect(target).toBeEnabled()
        await target.press('Home')
        await expect(saveMembership).toBeEnabled()
        await saveMembership.press('Enter')
        await expect(saveMembership).toBeDisabled()
        await expect(page.getByRole('status')).toContainText(/saved|сохранены/)
        expect(writes).toEqual([
          { revision: 1, registration: 'approval-required' },
          { revision: 2, defaultMembership: { workspaceId: workspace.workspaceId, role: 'admin' } },
          { revision: 3, workspaceCreation: 'approval-required' },
          { revision: 4, defaultMembership: null },
        ])
        await fits(page, width)
      })

      test('confirms the checklist by keyboard, retries and saves sections independently', async ({ page }) => {
        let snapshot = structuredClone(initial)
        const writes: object[] = []
        await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
        await page.route('**/v1/admin/access-policy', route => {
          if (route.request().method() === 'GET') return route.fulfill({ json: snapshot })
          const body = route.request().postDataJSON()
          writes.push(body)
          if (writes.length === 1) return route.fulfill({ status: 503, json: {} })
          const { revision, ...patch } = body
          snapshot = { ...snapshot, revision: revision + 1, firstRun: false, policy: { ...snapshot.policy, ...patch } }
          return route.fulfill({ json: snapshot })
        })
        await page.goto('/admin/')
        await expect(page.locator('html')).toHaveAttribute('lang', locale)
        await expect(page.getByRole('listitem')).toHaveCount(5)
        await expect(page.locator('[aria-current=step]')).toHaveText(/Registration|Регистрация/)
        await expect(radio(page, /Approval required|С одобрением/)).toBeEnabled()
        await expect(page.getByRole('radio')).toHaveCount(3)
        await fits(page, width)
        await page.keyboard.press('Tab')
        const invitation = radio(page, /Invitation only|По приглашению/)
        await expect(invitation).toBeFocused()
        expect(await invitation.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        await page.keyboard.press('ArrowRight')
        await expect(page.getByText(/without an invitation|без приглашения/)).toBeVisible()
        await tabTo(page, next)
        await page.keyboard.press('Enter')
        await expect(radio(page, /Required|Обязательно/)).toBeChecked()
        await page.keyboard.press('Tab')
        await tabTo(page, /Back|Назад/)
        await tabTo(page, next)
        await page.keyboard.press('Enter')
        await page.keyboard.press('Tab')
        await page.keyboard.press('ArrowRight')
        await expect(radio(page, /Self-service|Самостоятельно/)).toBeChecked()
        await tabTo(page, /Back|Назад/)
        await tabTo(page, next)
        await page.keyboard.press('Enter')
        await page.keyboard.press('Tab')
        await expect(page.getByRole('combobox')).toBeFocused()
        await expect(page.getByRole('combobox')).toHaveValue('')
        await tabTo(page, /Back|Назад/)
        await tabTo(page, next)
        await page.keyboard.press('Enter')
        await expect(page.getByText(/no workspace membership|не даёт доступа к пространствам/)).toBeVisible()
        await fits(page, width)
        expect(writes).toEqual([])
        await tabTo(page, /Back|Назад/)
        await tabTo(page, confirm)
        await page.keyboard.press('Enter')
        await expect(page.getByRole('alert')).toContainText(/save|сохранение/)
        await button(page, confirm).press('Enter')
        await expect(page.getByRole('status')).toContainText(/saved|сохранены/)
        expect(writes).toEqual([{ revision: 1, ...confirmation }, { revision: 1, ...confirmation }])
        await page.reload()
        await expect(button(page, saveCreation)).toBeDisabled()
        await expect(page.getByRole('listitem')).toHaveCount(0)
        await radio(page, /Invitation only|По приглашению/).check()
        await radio(page, /Optional|Необязательно/).check()
        await button(page, saveRegistration).click()
        await expect(button(page, saveRegistration)).toBeDisabled()
        await expect(button(page, saveEmail)).toBeEnabled()
        await expect(radio(page, /Self-service|Самостоятельно/)).toBeChecked()
        await button(page, saveEmail).click()
        await expect(page.getByText(/In effect now — Optional|Сейчас действует — Необязательно/)).toBeVisible()
        await expect(button(page, saveEmail)).toBeDisabled()
        expect(writes.slice(2)).toEqual([{ revision: 2, registration: 'invitation-only' }, { revision: 3, requireVerifiedEmail: false }])
        await fits(page, width)
      })
    })
  }
}

test('two consoles keep the winning revision and require explicit reload, even after a failed reload', async ({ page, context }) => {
  let revision = 1
  let reloadFails = false
  let writes = 0
  const workspaceName = 'A'.repeat(120)
  await context.route('**/v1/me', route => route.fulfill({ json: { locale: 'en', mode: 'session', isAdmin: true } }))
  await context.route('**/v1/admin/access-policy', route => {
    if (route.request().method() === 'PATCH') {
      writes++
      if (route.request().postDataJSON().revision !== revision) return route.fulfill({ status: 409, json: {} })
      revision++
    } else if (reloadFails) {
      reloadFails = false
      return route.fulfill({ status: 503, json: {} })
    }
    return route.fulfill({ json: {
      ...initial, revision, firstRun: false, workspaceName,
      policy: { ...initial.policy, registration: revision === 1 ? 'invitation-only' : 'open', defaultMembership: { role: 'admin', workspaceId: 'w' } },
    } })
  })
  await page.unroute('**/v1/workspaces')
  await context.route('**/v1/workspaces', route => route.fulfill({ json: {
    workspaces: [{ ...workspace, workspaceId: 'w', name: workspaceName }],
  } }))
  const other = await context.newPage()
  await page.setViewportSize({ width: 320, height: 800 })
  for (const tab of [page, other]) {
    await tab.goto('/admin/access')
    await expect(tab.getByText(/grant is inactive/)).toBeVisible()
    await expect(tab.getByRole('radio')).toHaveCount(8)
  }
  await radio(page, /^Open$/).check()
  const preview = page.getByRole('region', { name: 'Registration' })
  await expect(preview).toContainText(workspaceName)
  await expect(preview).toContainText('Workspace Admin')
  await expect(preview).toContainText('after email verification')
  await expect(preview).toContainText('no platform administration rights')
  await fits(page, 320)
  await button(page, saveRegistration).click()
  await expect(page.getByRole('status')).toContainText('saved')
  await radio(other, /Self-service/).check()
  await button(other, saveCreation).click()
  await expect(other.getByRole('alert')).toContainText('Another administrator')
  reloadFails = true
  await button(other, /Reload settings/).click()
  await expect(other.getByRole('alert')).toContainText('Could not load')
  await expect(button(other, saveCreation)).toBeDisabled()
  await button(other, /Reload settings/).click()
  await expect(radio(other, /^Open$/)).toBeChecked()
  await expect(radio(other, /Self-service/)).not.toBeChecked()
  expect(writes).toBe(2)
})

test('last login refusal is recoverable without a stale reload', async ({ page }) => {
  await page.route('**/v1/me', route => route.fulfill({ json: { locale: 'ru', mode: 'session', isAdmin: true } }))
  await page.route('**/v1/admin/access-policy', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      ...initial, firstRun: false, policy: { ...initial.policy, requireVerifiedEmail: false },
    } })
    return route.fulfill({ status: 409, json: {
      statusCode: 409, code: 'CONFLICT', message: '', path: '', timestamp: '', requestId: '', details: { reason: 'lastAdminLogin' },
    } })
  })
  await page.goto('/admin/access')
  await radio(page, /^Обязательно$/).check()
  await button(page, saveEmail).click()
  await expect(page.getByRole('alert')).toContainText('ни один администратор')
  await expect(button(page, saveEmail)).toBeEnabled()
})

for (const locale of ['en', 'ru']) {
  test('an unverified admin sees a warning and a verification path after saving · ' + locale, async ({ page }) => {
    let required = false
    let reads = 0
    await page.route('**/v1/me', route => route.fulfill({ json: {
      locale, mode: 'session', isAdmin: true, emailVerified: false, emailVerificationRequired: required,
    } }))
    await page.route('**/v1/admin/access-policy', route => {
      if (route.request().method() === 'GET') reads++
      else required = route.request().postDataJSON().requireVerifiedEmail
      return route.fulfill({ json: {
        ...initial, revision: required ? 2 : 1, firstRun: false, policy: { ...initial.policy, requireVerifiedEmail: required },
      } })
    })
    await page.goto('/admin/access')
    await radio(page, /^(Required|Обязательно)$/).press('Space')
    await expect(page.getByRole('alert')).toContainText(/Your email is unverified|Ваша почта не подтверждена/)
    await button(page, saveEmail).press('Enter')
    await expect(page.getByRole('status')).toContainText(/saved|сохранены/)
    const verify = page.getByRole('link', { name: /Verify email|Подтвердить почту/ })
    await expect(page.getByRole('heading')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(verify).toBeFocused()
    await expect(verify).toHaveAttribute('href', '/verify-email')
    await expect(button(page, saveRegistration)).toHaveCount(0)
    await page.goto('/admin/access')
    await expect(verify).toBeVisible()
    await expect(button(page, saveCreation)).toHaveCount(0)
    expect(reads).toBe(1)
  })
}

test('a verification requirement from another console replaces the blocked form', async ({ page }) => {
  await page.route('**/v1/me', route => route.fulfill({ json: {
    locale: 'en', mode: 'session', isAdmin: true, emailVerified: false, emailVerificationRequired: false,
  } }))
  await page.route('**/v1/admin/access-policy', route => route.fulfill({ status: 403, json: {
    statusCode: 403, code: 'FORBIDDEN', message: '', path: '', timestamp: '', requestId: '', details: { reason: 'emailUnverified' },
  } }))
  await page.goto('/admin/access')
  await expect(page.getByRole('link', { name: 'Verify email' })).toHaveAttribute('href', '/verify-email')
  await expect(page.getByRole('status')).toHaveCount(0)
  await expect(page.getByRole('button')).toHaveCount(0)
})

test('retry keeps the console open after the last admin verifies in another tab', async ({ page }) => {
  let verified = false
  await page.route('**/v1/me', route => route.fulfill({ json: {
    userId: 'admin', locale: 'en', mode: 'session', isAdmin: true, emailVerified: verified, emailVerificationRequired: verified,
  } }))
  await page.route('**/v1/admin/access-policy', route => {
    if (route.request().method() === 'PATCH' && !verified) {
      return route.fulfill({ status: 409, json: {
        statusCode: 409, code: 'CONFLICT', message: '', path: '', timestamp: '', requestId: '', details: { reason: 'lastAdminLogin' },
      } })
    }
    return route.fulfill({ json: {
      ...initial, revision: verified ? 2 : 1, firstRun: false, policy: { ...initial.policy, requireVerifiedEmail: verified },
    } })
  })
  await page.goto('/admin/access')
  await radio(page, /^Required$/).check()
  await button(page, saveEmail).click()
  await expect(page.getByText(/block the last administrator login/)).toBeVisible()
  verified = true
  await button(page, saveEmail).press('Enter')
  await expect(page.getByRole('status')).toContainText('settings saved')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await radio(page, /^Open$/).check()
  await expect(button(page, saveRegistration)).toBeEnabled()
})

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`platform queue reconciles a withdrawal before another decision, ${locale} at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      const application = {
        id: 'registration', kind: 'registration', applicant: 'applicant@example.test', status: 'pending',
        createdAt: '2026-11-05', expiresAt: '2026-12-05', justification: 'Handbooks', canApprove: true,
        notificationId: 'update',
      }
      let writes = 0
      await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
      await page.route('**/v1/platform-requests', route => route.fulfill({ json: { items: [application] } }))
      await page.route('**/v1/platform-requests/registration/decision', route => {
        expect(route.request().postDataJSON()).toEqual({ decision: 'approved', reason: 'Reviewed' })
        writes++
        application.status = 'withdrawn'
        return route.fulfill({ status: 409, json: {} })
      })
      await page.goto('/admin/access')
      await page.getByRole('link', { name: /Access requests|Заявки на доступ/ }).press('Enter')
      const article = page.getByRole('article')
      await expect(article).toContainText('Handbooks')
      const approve = button(page, /^Approve$|^Одобрить$/)
      await expect(approve).toBeDisabled()
      await article.getByRole('textbox').fill('  Reviewed ')
      await page.keyboard.press('Tab')
      await expect(approve).toBeFocused()
      expect(await approve.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
      await fits(page, width)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toBeFocused()
      await expect(approve).toHaveCount(0)
      await button(page, /Refresh requests|Обновить заявки/).press('Enter')
      await expect(article).toContainText(/Withdrawn|Отозвана/)
      await expect(approve).toHaveCount(0)
      expect(writes).toBe(1)
    })
  }
}

for (const locale of ['en', 'ru']) {
  test(`review refresh shows the granted workspace after a lost approval reply, ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 })
    let writes = 0
    let eligible = false
    await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
    await page.route('**/v1/platform-requests', route => route.fulfill({ json: { items: [{
      id: 'registration', kind: 'registration', applicant: 'applicant@example.test', createdAt: '2026-12-01',
      status: writes ? 'approved' : 'pending', canApprove: eligible && !writes, expiresAt: '2027-01-01',
      currentMemberships: writes ? [{ ...workspace, name: 'Revised team', role: 'editor' }] : undefined,
    }] } }))
    await page.route('**/v1/platform-requests/registration/decision', route => {
      writes++
      return route.abort()
    })
    await page.goto('/admin/requests')
    await page.getByRole('textbox').fill('Reviewed')
    const approve = button(page, /^Approve$|^Одобрить$/)
    await expect(approve).toBeDisabled()
    eligible = true
    const refresh = button(page, /Refresh requests|Обновить заявки/)
    await refresh.press('Enter')
    await expect(approve).toBeEnabled()
    await approve.press('Enter')
    await expect(page.getByRole('alert')).toBeFocused()
    await expect(approve).toHaveCount(0)
    await refresh.press('Enter')
    await button(page, /History|История/).press('Enter')
    await expect(page.getByRole('article')).toContainText(/Revised team.*(Editor|Редактор)/)
    await expect(approve).toHaveCount(0)
    await fits(page, 320)
    expect(writes).toBe(1)
  })
}

test('a deleted automatic target can be cleared without resubmitting it or changing the other sections', async ({ page }) => {
  let available = true
  const writes: object[] = []
  await page.route('**/v1/me', route => route.fulfill({ json: { locale: 'en', mode: 'session', isAdmin: true } }))
  await page.route('**/v1/workspaces', route => route.fulfill({ json: { workspaces: available ? [workspace] : [] } }))
  await page.route('**/v1/admin/access-policy', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      ...initial, firstRun: false, workspaceName: workspace.name,
      policy: { ...initial.policy, defaultMembership: { workspaceId: workspace.workspaceId, role: 'viewer' } },
    } })
    writes.push(route.request().postDataJSON())
    if (writes.length > 1) return route.fulfill({ json: { ...initial, firstRun: false, revision: 2 } })
    available = false
    return route.fulfill({ status: 400, json: {
      statusCode: 400, code: 'BAD_REQUEST', message: '', path: '', requestId: '', timestamp: '', details: { reason: 'workspaceUnavailable' },
    } })
  })
  await page.goto('/admin/access')
  const role = page.getByRole('combobox').last()
  await role.selectOption('editor')
  const save = button(page, /Save — Automatic/)
  await save.press('Enter')
  await expect(page.getByRole('alert')).toContainText('no longer available')
  await expect(save).toBeDisabled()
  await expect(role).toBeDisabled()
  await radio(page, /^Open$/).check()
  const registration = page.getByRole('region', { name: 'Registration', exact: true })
  await expect(registration).toContainText('This workspace is unavailable.')
  await expect(registration).not.toContainText(workspace.name)
  await page.getByRole('combobox').first().selectOption('')
  await save.press('Enter')
  await expect(page.getByRole('status')).toContainText('saved')
  expect(writes).toEqual([
    { revision: 1, defaultMembership: { workspaceId: workspace.workspaceId, role: 'editor' } },
    { revision: 1, defaultMembership: null },
  ])
})

for (const late of [false, true]) {
  test(`saving registration removes a deleted default when workspace choices arrive ${late ? 'after' : 'before'} saving`, async ({ page }) => {
    const policy = { ...initial.policy, defaultMembership: { workspaceId: workspace.workspaceId, role: 'viewer' } }
    await page.route('**/v1/me', route => route.fulfill({ json: { locale: 'en', mode: 'session', isAdmin: true } }))
    await page.route('**/v1/admin/access-policy', route => {
      const saved = route.request().method() === 'PATCH'
      return route.fulfill({ json: {
        ...initial, firstRun: false, revision: saved ? 2 : 1, workspaceName: saved ? null : workspace.name,
        policy: saved ? { ...policy, registration: 'open' } : policy,
      } })
    })
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    if (late) await page.route('**/v1/workspaces', async route => {
      await pending
      await route.fulfill({ json: { workspaces: [workspace] } })
    })
    await page.goto('/admin/access')
    const role = page.getByRole('combobox').last()
    if (late) await expect(role).toBeDisabled()
    else await expect(role).toBeEnabled()
    await radio(page, /^Open$/).check()
    await button(page, saveRegistration).press('Enter')
    await expect(page.getByRole('status').filter({ hasText: 'saved' })).toBeVisible()
    release()
    await expect(button(page, /Refresh workspaces/)).toBeEnabled()
    await expect(role).toBeDisabled()
    await expect(page.getByText('This workspace is unavailable.', { exact: false })).toBeVisible()
    await expect(page.getByRole('option', { name: /Design/ })).toHaveCount(0)
  })
}
