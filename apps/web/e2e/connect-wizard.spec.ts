import { expect, test } from '@playwright/test'

/**
 * The Connect AI wizard's new answers (#1782): several tools at once, the OS
 * choice, per-component scopes with their refusals, memory hooks tied to a
 * workspace-pinned key, and the `knowledge init` command as the primary output
 * with the curl script kept as the no-Node fallback.
 *
 * Runs against the real dev stack (AUTH_MODE=none, like the rest of the e2e
 * suite), so no key is minted: the command carries no environment line and the
 * memory hooks say why they stay off.
 */

async function english(page: import('@playwright/test').Page, baseURL: string | undefined) {
  await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
}

test('derives the CLI command from tools, OS, scopes and memory', async ({ page, baseURL }) => {
  await english(page, baseURL)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/setup/connect?client=claude-code')

  // You
  await expect(page.getByRole('heading', { name: 'What do you mostly do?' })).toBeVisible()
  await page.getByRole('radio', { name: /I build software/ }).check()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Tools: `?client=` preselects Claude Code; add Codex and change the OS.
  await expect(page.getByRole('heading', { name: 'Which tools connect?' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /^Claude Code/ })).toBeChecked()
  // The tile's native checkbox is sr-only, so the visible tile label is what a person clicks.
  await page.getByText('Codex', { exact: true }).click()
  await expect(page.getByRole('checkbox', { name: /^Codex/ })).toBeChecked()
  await page.getByRole('radio', { name: 'macOS', exact: true }).check()
  const preview = page.locator('pre[role="group"][aria-label="Terminal — paste and run"]')
  await expect(preview).toContainText('--harness claude-code,codex')
  await expect(preview).toContainText('--os macos')
  await page.getByRole('button', { name: 'Continue' }).click()

  // Work (defaults from the role)
  await expect(page.getByRole('heading', { name: 'What should the agent do?' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Reach: all workspaces by default
  await expect(page.getByRole('heading', { name: 'How far should it reach?' })).toBeVisible()
  await expect(page.getByRole('radio', { name: /^All workspaces/ })).toBeChecked()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Scope: Codex has no project config and no global hooks, so both are disabled with the reason.
  await expect(page.getByRole('heading', { name: 'Where does each piece go?' })).toBeVisible()
  const mcp = page.getByRole('group', { name: 'MCP config' })
  await expect(mcp.getByRole('radio', { name: /^Project/ })).toBeDisabled()
  await expect(mcp.getByText(/Codex has no project config/)).toBeVisible()
  const hooks = page.getByRole('group', { name: 'Hooks' })
  await expect(hooks.getByRole('radio', { name: /^Global/ })).toBeDisabled()
  await expect(hooks.getByText(/Codex has no global hooks file/)).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Install: memory hooks need a workspace-pinned key, and the reason says so.
  await expect(page.getByRole('heading', { name: 'How should it be installed?' })).toBeVisible()
  const memory = page.getByRole('group', { name: /^Memory hooks/ })
  await expect(memory.getByRole('radio', { name: /^Nudge/ })).toBeDisabled()
  await expect(memory.getByRole('radio', { name: /^Auto/ })).toBeDisabled()
  await expect(memory.getByText(/pinned to one workspace/).first()).toBeVisible()
  await expect(memory.getByRole('radio', { name: /^Off/ })).toBeChecked()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Command: the CLI command leads, package-manager tabs switch it, and the curl script stays as fallback.
  await expect(page.getByRole('heading', { name: 'Run this command' })).toBeVisible()
  const snippet = page.locator('pre[role="group"][aria-label="Terminal — paste and run"]')
  await expect(snippet).toContainText('npx @hrustalq/knowledge-cli@latest init --url')
  await expect(snippet).toContainText('--harness claude-code,codex')
  await expect(snippet).toContainText('--os macos')
  await expect(snippet).toContainText('--knowledge all')
  await expect(snippet).toContainText('--memory off')
  await expect(snippet).toContainText('--yes')
  await expect(snippet).not.toContainText('--api-key')
  await page.getByRole('tab', { name: 'pnpm dlx' }).click()
  await expect(snippet).toContainText('pnpm dlx @hrustalq/knowledge-cli@latest init')
  await page.getByRole('button', { name: 'No Node? Use the curl script' }).click()
  await expect(page.getByRole('group', { name: 'Claude Code — curl script' })).toContainText('/setup/install?client=claude-code')
  await expect(page.getByRole('group', { name: 'Codex — curl script' })).toContainText('/setup/install?client=codex')
  await expect(page.getByRole('heading', { name: 'What gets written' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  // Skill and Check still follow; Done returns to the manage page.
  await expect(page.getByRole('heading', { name: /Teach Claude Code, Codex how to use it/ })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check the connection' })).toBeVisible()
  await expect(page.getByText(/AUTH_MODE=none/)).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page).toHaveURL(/\/settings\/ai\/connect/)
})

test('the wizard fits a phone width', async ({ page, baseURL }) => {
  await english(page, baseURL)
  const width = 390
  await page.setViewportSize({ width, height: 844 })
  await page.goto('/setup/connect?client=claude-code')
  await expect(page.getByRole('heading', { name: 'What do you mostly do?' })).toBeVisible()
  await page.getByRole('radio', { name: /I build software/ }).check()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Which tools connect?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
})
