import { describe, expect, it } from 'vitest'
import { operationEntityKey, type ApiOperationInfo } from '@knowledge/contracts'
import { SCHEMA_DEPTH, deref, expandRecursive, groupByTag, openApiSelection, operationRowKey, operationView, resolvePointer, schemaTree, serversOf, typeLabel } from './api-spec'

const doc = {
  openapi: '3.1.1',
  info: { title: 'Billing', version: '1' },
  servers: [{ url: 'https://api.example.com' }],
  security: [{ bearer: [] }],
  paths: {
    '/users/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: {
        summary: 'Get a user',
        parameters: [{ $ref: '#/components/parameters/Expand' }],
        responses: {
          '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
          'x-note': 'Not a status',
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
  },
  components: {
    parameters: { Expand: { name: 'expand', in: 'query', schema: { type: 'array', items: { type: 'string' } } } },
    responses: { NotFound: { description: 'No such user' } },
    schemas: {
      User: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          role: { type: 'string', enum: ['admin', 'member'] },
          manager: { $ref: '#/components/schemas/User' },
          tags: { type: 'array', items: { $ref: '#/components/schemas/Tag' } },
        },
      },
      Tag: { type: 'object', properties: { name: { type: 'string' } } },
    },
  },
}

const op = (o: Partial<ApiOperationInfo>): ApiOperationInfo => ({
  documentId: 'd',
  revisionId: 'r',
  protocol: 'http',
  method: 'GET',
  path: '/users/{id}',
  operationId: null,
  entityKey: 'op:billing:get-/users/{}',
  summary: null,
  tags: [],
  deprecated: false,
  pointer: '/paths/~1users~1{id}/get',
  ...o,
})

describe('OpenAPI selection', () => {
  const spec = { kind: 'openapi', documentId: 'd', revisionId: 'r' } as const
  const path = '/orders/{id}'
  const row = (method: string) => op({ method, path, entityKey: operationEntityKey('orders', method, path) })
  const get = row('GET')
  const patch = row('PATCH')
  const list = { ...spec, revisionStatus: 'indexed', operations: [get, patch] }
  const key = operationRowKey(patch)

  it('starts on the first row and resolves either link form without confusing methods on one path', () => {
    expect(openApiSelection(spec, list, null)).toEqual({ operation: get, missingKey: null })
    for (const wanted of [patch.entityKey, key]) {
      expect(openApiSelection(spec, list, wanted)).toEqual({ operation: patch, missingKey: null })
    }
  })

  it('retains the key but uses the new revision’s row, falling back only after indexing', () => {
    const next = { ...spec, revisionId: 'next' }
    const updated = { ...patch, revisionId: 'next', summary: 'Updated' }
    const nextList = { ...list, revisionId: 'next', operations: [updated] }
    expect(openApiSelection(next, nextList, key).operation).toBe(updated)
    expect(openApiSelection(next, nextList, get.entityKey)).toEqual({ operation: updated, missingKey: get.entityKey })
    expect(openApiSelection(next, { ...nextList, operations: [] }, key)).toEqual({ operation: null, missingKey: key })
    expect(openApiSelection(next, { ...nextList, operations: [] }, null)).toEqual({ operation: null, missingKey: null })
  })

  it('never selects stale rows or reports a missing operation during loading, indexing or a failed read', () => {
    for (const pending of [
      undefined, { ...list, documentId: 'other' }, { ...list, revisionId: 'old' },
      { ...list, revisionStatus: 'indexing' }, { ...list, revisionStatus: 'failed' },
    ]) {
      expect(openApiSelection(spec, pending, key)).toEqual({ operation: null, missingKey: null })
    }
    expect(openApiSelection(undefined, list, key).operation).toBeNull()
    expect(openApiSelection({ ...spec, kind: 'asyncapi' }, list, key)).toEqual({ operation: null, missingKey: null })
  })
})

describe('api-spec reading', () => {
  it('resolves pointers and refs, and stops at a cycle', () => {
    expect(resolvePointer(doc, '/paths/~1users~1{id}/get/summary')).toBe('Get a user')
    expect(deref(doc, { $ref: '#/components/schemas/Tag' }).ref).toBe('#/components/schemas/Tag')
    expect(deref(doc, { $ref: '#/components/schemas/User' }, ['#/components/schemas/User']).cycle).toBe(true)
    expect(deref(doc, { $ref: 'https://x/y.json' }).node).toBeNull()
  })

  it('reads an operation with inherited path params, ref params and ref responses', () => {
    const v = operationView(doc, op({}))!
    expect(v.parameters.map((p) => `${p.in}:${p.name}:${p.type}`)).toEqual(['path:id:string', 'query:expand:array<string>'])
    expect(v.responses.map((r) => [r.status, r.description])).toEqual([
      ['200', 'ok'],
      ['404', 'No such user'],
    ])
    expect(v.security).toEqual([['bearer']])
  })

  it('keeps alternatives, scopes and anonymous access distinct from absent security', () => {
    const read = (get: object) => operationView({ get }, op({ pointer: '/get' }))!
    expect(read({}).security).toBeNull()
    expect(read({ security: [] }).security).toEqual([])
    expect(read({ security: [{ oauth: ['read'], key: [] }, {}] }).security).toEqual([['oauth (read)', 'key'], []])
  })

  it('overrides only matching locations, distinguishes examples from defaults and protects API key fields', () => {
    const view = operationView({
      components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
      parameters: [{ name: 'x-key', in: 'query', example: 'old' }, { name: 'x-key', in: 'header', example: 'demo' }],
      get: { parameters: [
        { name: 'x-key', in: 'query', schema: { examples: [false] } },
        { name: 'limit', in: 'query', schema: { default: 5, enum: [5, 10] } },
      ] },
    }, op({ pointer: '/get' }))!
    expect(view.parameters).toMatchObject([
      { in: 'header', example: 'demo', credential: true },
      { in: 'query', example: 'false', credential: false },
      { name: 'limit', example: null },
    ])
  })

  it('stops at recursive array items and skips cyclic or external example references', () => {
    const ref = { $ref: '#/loop' }
    const spec = {
      loop: { type: 'array', items: ref }, cycle: { $ref: '#/cycle' },
      get: { requestBody: { content: { 'application/json': { examples: {
        first: { $ref: '#/cycle' }, external: { externalValue: 'https://example.test' }, last: { value: null },
      } } } } },
    }
    const tree = schemaTree(spec, { properties: { loop: { type: 'array', items: ref } } })
    expect(tree[0].children).toEqual([])
    expect(operationView(spec, op({ pointer: '/get' }))?.requestBody?.contents[0].examples).toEqual([{ name: 'last', value: null }])
  })

  it('builds a schema tree that marks recursion instead of following it', () => {
    const tree = schemaTree(doc, { $ref: '#/components/schemas/User' })
    expect(tree.map((n) => n.name)).toEqual(['id', 'role', 'manager', 'tags'])
    expect(tree[0]).toMatchObject({ type: 'string<uuid>', required: true })
    expect(tree[1].enumValues).toEqual(['admin', 'member'])
    expect(tree[2]).toMatchObject({ recursive: true, refName: 'User', children: [] })
    expect(tree[3].type).toBe('array<Tag>')
    expect(tree[3].children.map((n) => n.name)).toEqual(['name'])
  })

  it('counts what a node holds and opens a recursion one level on request', () => {
    const tree = schemaTree(doc, { $ref: '#/components/schemas/User' })
    expect(tree[0].count).toBeNull()
    expect(tree[3].count).toEqual({ kind: 'fields', n: 1, array: true })
    const manager = tree[2]
    expect(manager).toMatchObject({ lazy: true, count: { kind: 'fields', n: 4, array: false } })
    const next = expandRecursive(doc, manager)
    expect(next.map((n) => n.name)).toEqual(['id', 'role', 'manager', 'tags'])
    // The repeat inside is a marker again, one level deeper.
    expect(next[2]).toMatchObject({ recursive: true, lazy: true, depth: manager.depth + 1 })
  })

  it('stops opening a recursion at the depth cap', () => {
    let level = schemaTree(doc, { $ref: '#/components/schemas/User' })
    for (let i = 0; i < SCHEMA_DEPTH && level[2]?.lazy; i++) level = expandRecursive(doc, level[2])
    expect(level[2].lazy).toBe(false)
    expect(level[2].depth + 1).toBeGreaterThanOrEqual(SCHEMA_DEPTH)
  })

  it('labels types', () => {
    expect(typeLabel(doc, { type: ['string', 'null'] })).toBe('string | null')
    expect(typeLabel(doc, { $ref: '#/components/schemas/Tag' })).toBe('Tag')
  })

  it('groups by first tag with untagged last, and reads servers', () => {
    const groups = groupByTag([{ tags: [] }, { tags: ['B'] }, { tags: ['A', 'B'] }])
    expect(groups.map((g) => g.tag)).toEqual(['B', 'A', null])
    expect(serversOf(doc)).toEqual(['https://api.example.com'])
    expect(serversOf({ servers: { prod: { host: 'mq.example.com', protocol: 'amqp' } } })).toEqual(['amqp://mq.example.com'])
  })

  it('reads AsyncAPI 2.x messages off the operation', () => {
    const asyncDoc = {
      asyncapi: '2.6.0',
      channels: { 'user/signedup': { subscribe: { message: { name: 'Signup', payload: { type: 'object' } } } } },
    }
    const v = operationView(asyncDoc, op({ protocol: 'async', method: 'subscribe', path: 'user/signedup', pointer: '/channels/user~1signedup/subscribe' }))!
    expect(v.messages.map((m) => m.name)).toEqual(['Signup'])
  })
})
