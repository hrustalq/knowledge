import { expect, it } from 'vitest'
import type { SourceRecipeRule } from '@knowledge/contracts'
import { cleanRecipe, emptyRecipe } from './source-recipe'

it('keeps complete normalization rules and drops only unfinished ones', () => {
  const rules: SourceRecipeRule[] = [
    { kind: 'drop-section', heading: ' ' },
    { kind: 'drop-section', heading: 'Comments' },
    { kind: 'rename-heading', from: 'Old', to: ' ' },
    { kind: 'rename-heading', from: 'Old', to: 'New' },
    { kind: 'rewrite-links', from: ' ', to: '/new' },
    { kind: 'rewrite-links', from: '/old', to: '' },
  ]

  expect(cleanRecipe({ ...emptyRecipe(), rules }).rules).toEqual([rules[1], rules[3], rules[5]])
})
