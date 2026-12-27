import { createApp, ref } from 'vue'
import { expect, it } from 'vitest'
import { useSetupDisplay, type SetupDisplay } from './use-setup-display'

it('uses defaults without a provider and follows confirmed settings only in the personal form', () => {
  const app = createApp({})
  const defaults = app.runWithContext(() => useSetupDisplay())
  const saved = ref<SetupDisplay>()
  app.provide('setupDisplay', saved)
  const personal = app.runWithContext(() => useSetupDisplay())
  const workspace = app.runWithContext(() => useSetupDisplay(false))
  expect(personal.spacing.value).toEqual(defaults.spacing.value)
  expect(personal.guidance.value).toBeUndefined()

  saved.value = { density: 'compact', guidance: 'minimal' }
  const compact = personal.spacing.value
  expect(personal.guidance.value).toBe('minimal')
  expect(compact.stack).not.toBe(defaults.spacing.value.stack)

  saved.value = { density: 'spacious', guidance: 'steps' }
  expect(personal.guidance.value).toBe('steps')
  expect(personal.spacing.value.stack).not.toBe(compact.stack)
  expect(personal.spacing.value.row).not.toBe(compact.row)
  expect(workspace.spacing.value).toEqual(defaults.spacing.value)
  expect(workspace.guidance.value).toBeUndefined()

  saved.value = undefined
  expect(personal.spacing.value).toEqual(defaults.spacing.value)
  expect(personal.guidance.value).toBeUndefined()
})
