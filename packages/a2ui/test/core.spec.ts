import { describe, expect, it } from 'vitest'
import type { A2uiActionMessage, A2uiComponent } from '@knowledge/a2ui/protocol'
import { A2UI_VERSION } from '@knowledge/a2ui/protocol'
import { getAtPointer, setAtPointer } from '@knowledge/a2ui/pointer'
import { resolveDynamic, A2UI_FUNCTION_NAMES } from '@knowledge/a2ui/functions'
import {
  applyMessage,
  applyMessages,
  emptySurface,
  eventActionMessage,
  resolveChildren,
  resolveComponentProps,
} from '@knowledge/a2ui/surface'
import { validateComponents } from '@knowledge/a2ui/validate'
import { A2uiCompileError, compileAgentTurn, stripA2uiBlocks } from '@knowledge/a2ui/compile'
import { knowledgeCatalog } from '@knowledge/a2ui/catalog'

describe('json pointers', () => {
  it('reads nested objects and arrays', () => {
    const model = { guests: [{ name: 'Alex' }, { name: 'Sam' }] }
    expect(getAtPointer(model, '/guests/1/name')).toBe('Sam')
    expect(getAtPointer(model, '/missing/x')).toBeUndefined()
  })

  it('writes a copy, creates missing steps, and deletes on null', () => {
    const model: Record<string, unknown> = { draft: { title: 'a' } }
    const edited = setAtPointer(model, '/draft/body', 'b')
    expect(getAtPointer(edited, '/draft/body')).toBe('b')
    expect(model).toEqual({ draft: { title: 'a' } })
    expect(setAtPointer(edited, '/draft/body', null)).toEqual({ draft: { title: 'a' } })
  })
})

describe('data binding and functions', () => {
  it('resolves @path against the model, and relative paths against a list scope', () => {
    const dataModel = { guests: [{ name: 'Alex' }] }
    expect(resolveDynamic({ '@path': '/guests/0/name' }, { dataModel })).toBe('Alex')
    expect(resolveDynamic({ '@path': 'name' }, { dataModel, scope: '/guests/0' })).toBe('Alex')
    expect(resolveDynamic({ '@call': '@index' }, { dataModel, index: 2 })).toBe(2)
  })

  it('formats with an explicit locale, never the host one', () => {
    const dataModel = { count: 3, at: '2026-01-16T14:30:00Z' }
    expect(resolveDynamic({ '@call': 'formatNumber', args: { value: 1234.5, decimals: 1 } }, { dataModel, locale: 'de' })).toBe('1.234,5')
    expect(resolveDynamic({ '@call': 'pluralize', args: { value: 1, one: 'item', other: 'items' } }, { dataModel, locale: 'en' })).toBe('item')
    expect(resolveDynamic({ '@call': 'formatString', args: { value: '${/count} left' } }, { dataModel })).toBe('3 left')
    expect(
      resolveDynamic({ '@call': 'formatDate', args: { value: { '@path': '/at' }, format: 'MMM dd, yyyy' } }, { dataModel, locale: 'en' }),
    ).toMatch(/Jan 16, 2026|Jan 17, 2026/)
  })

  it('returns a validation result, never throws', () => {
    expect(resolveDynamic({ '@call': 'required', args: { value: '' } }, { dataModel: {} })).toMatchObject({ valid: false })
    expect(resolveDynamic({ '@call': 'email', args: { value: 'a@b.co' } }, { dataModel: {} })).toMatchObject({ valid: true })
  })
})

describe('the surface engine', () => {
  const components: A2uiComponent[] = [
    { id: 'root', component: 'Column', children: ['title', 'submit'] },
    { id: 'title', component: 'Text', text: { '@path': '/title' } },
    { id: 'submit', component: 'Button', child: 'label', variant: 'primary', action: { event: { name: 'go', context: { who: { '@path': '/who' } } } } },
    { id: 'label', component: 'Text', text: 'Go' },
  ]

  it('creates, updates, edits data and deletes a surface', () => {
    let surfaces = applyMessage(
      {},
      {
        version: A2UI_VERSION,
        createSurface: { surfaceId: 's1', catalogId: knowledgeCatalog.catalogId, components, dataModel: { title: 'Hi', who: 'Ada' } },
      },
    )
    expect(surfaces.s1.components.root).toBeDefined()

    surfaces = applyMessage(surfaces, {
      version: A2UI_VERSION,
      updateDataModel: { surfaceId: 's1', path: '/title', value: 'Bye' },
    })
    expect(surfaces.s1.dataModel.title).toBe('Bye')

    surfaces = applyMessage(surfaces, {
      version: A2UI_VERSION,
      updateComponents: { surfaceId: 's1', components: [{ id: 'title', component: 'Text', text: 'Replaced' }] },
    })
    expect(surfaces.s1.components.title.text).toBe('Replaced')

    surfaces = applyMessage(surfaces, { version: A2UI_VERSION, deleteSurface: { surfaceId: 's1' } })
    expect(surfaces).toEqual({})
  })

  it('resolves props, children and an action context', () => {
    const surface = applyMessages([
      {
        version: A2UI_VERSION,
        createSurface: { surfaceId: 's1', components, dataModel: { title: 'Hi', who: 'Ada' } },
      },
    ]).s1

    expect(resolveComponentProps(surface, surface.components.title)).toEqual({ text: 'Hi' })
    expect(resolveChildren(surface, surface.components.root)).toEqual([{ id: 'title' }, { id: 'submit' }])

    const button = surface.components.submit
    const message = eventActionMessage(surface, 'submit', button.action as never, {
      now: new Date('2026-01-01T00:00:00Z'),
    })
    expect(message.action).toMatchObject({
      name: 'go',
      surfaceId: 's1',
      sourceComponentId: 'submit',
      timestamp: '2026-01-01T00:00:00.000Z',
      context: { who: 'Ada' },
    })
  })

  it('repeats a list template once per item, with a scope each', () => {
    const surface = applyMessages([
      {
        version: A2UI_VERSION,
        createSurface: {
          surfaceId: 's1',
          dataModel: { items: [{ title: 'a' }, { title: 'b' }] },
          components: [
            { id: 'root', component: 'List', children: { path: '/items', componentId: 'row' } },
            { id: 'row', component: 'Text', text: { '@path': 'title' } },
          ],
        },
      },
    ]).s1

    const refs = resolveChildren(surface, surface.components.root)
    expect(refs).toEqual([
      { id: 'row', scope: '/items/0', index: 0 },
      { id: 'row', scope: '/items/1', index: 1 },
    ])
    expect(resolveComponentProps(surface, surface.components.row, refs[1]).text).toBe('b')
  })

  it('drops an update aimed at a surface it never saw', () => {
    const surfaces = applyMessage(
      {},
      { version: A2UI_VERSION, updateComponents: { surfaceId: 'ghost', components } },
    )
    expect(surfaces).toEqual({})
    expect(emptySurface('x').components).toEqual({})
  })
})

describe('validation', () => {
  it('refuses an unknown component, a missing prop, a bad enum and a dangling child', () => {
    const issues = validateComponents(
      [
        { id: 'root', component: 'Column', children: ['a', 'ghost'] },
        { id: 'a', component: 'Mystery' },
        { id: 'b', component: 'Text' },
        { id: 'c', component: 'Text', text: 'x', variant: 'huge' },
        { id: 'd', component: 'Text', text: 'x', weight: 2 },
      ],
      knowledgeCatalog,
    )
    const messages = issues.map((issue) => `${issue.componentId}: ${issue.message}`).join('\n')
    expect(messages).toContain('unknown component "Mystery"')
    expect(messages).toContain('child "ghost" is not in the surface')
    expect(messages).toContain('Text needs "text"')
    expect(messages).toContain('Text.variant must be one of')
    expect(messages).toContain('Text has no property "weight"')
  })

  it('needs a root on a new surface and accepts bindings as any prop type', () => {
    expect(validateComponents([{ id: 'a', component: 'Text', text: 'x' }], knowledgeCatalog, { requireRoot: true })).toEqual([
      { componentId: 'root', message: 'a surface needs a component with id "root"' },
    ])
    expect(
      validateComponents(
        [{ id: 'root', component: 'Text', text: { '@path': '/title' } }],
        knowledgeCatalog,
        { requireRoot: true },
      ),
    ).toEqual([])
  })
})

describe('compiling a model answer', () => {
  it('splits prose from the block and normalises the shorthand', () => {
    const answer = [
      'Here is the picker.',
      '',
      '<a2ui>',
      JSON.stringify({
        dataModel: { picked: 'a' },
        components: [
          { id: 'root', component: 'Column', children: ['pick', 'go'] },
          { id: 'pick', component: 'ChoicePicker', options: [{ label: 'A', value: 'a' }], value: { '@path': '/picked' } },
          { id: 'go', component: 'Button', child: 'goText', action: { event: { name: 'confirm' } } },
          { id: 'goText', component: 'Text', text: 'Confirm' },
        ],
      }),
      '</a2ui>',
    ].join('\n')

    const turn = compileAgentTurn(answer, { surfaceId: 'thread-1' })
    expect(turn.prose).toBe('Here is the picker.')
    expect(turn.messages).toHaveLength(1)
    expect(turn.messages[0]).toMatchObject({
      version: '1.0',
      createSurface: { surfaceId: 'thread-1', catalogId: knowledgeCatalog.catalogId, dataModel: { picked: 'a' } },
    })
  })

  it('accepts project and item references and rejects a board item without its number', () => {
    const projectId = '55555555-5555-4555-8555-555555555555'
    const compile = (props: Record<string, unknown>) => compileAgentTurn(
      '<a2ui>' + JSON.stringify({ components: [{ id: 'root', projectId, ...props }] }) + '</a2ui>',
      { surfaceId: 't' },
    )
    expect(compile({ component: 'ProjectBoard' }).messages).toHaveLength(1)
    expect(compile({ component: 'BoardTask', taskId: 8 }).messages).toHaveLength(1)
    expect(() => compile({ component: 'BoardTask' })).toThrow(A2uiCompileError)
    expect(() => compile({ component: 'BoardTask', taskId: 8, status: 'done' })).toThrow(A2uiCompileError)
  })

  it('rejects a block the catalog refuses, naming the component', () => {
    const answer = `<a2ui>${JSON.stringify({ components: [{ id: 'root', component: 'Text' }] })}</a2ui>`
    expect(() => compileAgentTurn(answer, { surfaceId: 't' })).toThrow(A2uiCompileError)
    try {
      compileAgentTurn(answer, { surfaceId: 't' })
    } catch (error) {
      expect((error as A2uiCompileError).issues.join()).toContain('Text needs "text"')
    }
  })

  it('keeps a turn with no block as plain prose', () => {
    expect(compileAgentTurn('Just text.', { surfaceId: 't' })).toEqual({ prose: 'Just text.', messages: [] })
  })

  it('strips a block even when the catalog refused it, leaving the words', () => {
    const answer = 'Here you go.\n\n<a2ui>{"components":[{"id":"root","component":"Nope"}]}</a2ui>\n\nAnything else.'
    expect(stripA2uiBlocks(answer)).toBe('Here you go.\n\nAnything else.')
  })

  it('hides every prefix of a streamed block and resumes the prose after it', () => {
    const first = 'Before <a2ui>{}</a2ui>after.'
    const block = '<a2ui id="form">\n{"components":[{"id":"root"}]}\n</a2ui>'
    for (let end = 0; end <= block.length; end++) {
      expect(stripA2uiBlocks(first + block.slice(0, end), { streaming: true })).toBe('Before after.')
    }
    expect(stripA2uiBlocks(first + block + ' Next.', { streaming: true })).toBe('Before after. Next.')
    expect(stripA2uiBlocks('a < b and <a2ui-example>', { streaming: true })).toBe('a < b and <a2ui-example>')
    expect(stripA2uiBlocks('a <')).toBe('a <')
  })

  it('keeps only completed surfaces and prose if stopped inside the next block', () => {
    const first = '<a2ui>{"deleteSurface":{}}</a2ui>'
    const answer = first + 'Still here. <a2ui>{"components":[]} </a2'
    expect(stripA2uiBlocks(answer)).toBe('Still here.')
    expect(compileAgentTurn(answer, { surfaceId: 't' })).toEqual({
      prose: 'Still here.',
      messages: [{ version: '1.0', deleteSurface: { surfaceId: 't' } }],
    })
  })
})

describe('catalog', () => {
  it('describes every function the renderer implements', () => {
    expect(Object.keys(knowledgeCatalog.functions).sort()).toEqual([...A2UI_FUNCTION_NAMES].sort())
  })
})

// The action message type is what the host sends onward; keep the shape checked.
const _actionShape: A2uiActionMessage['action']['name'] = 'go'
void _actionShape
