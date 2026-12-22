import { expect, type APIRequestContext } from '@playwright/test'
import { apiSpecContentType, operationEntityKey, type ListApiOperationsResponse } from '@knowledge/contracts/api'

const api = process.env.E2E_API_URL ?? 'http://localhost:3000'
const workspaceId = '11111111-1111-4111-8111-111111111111'
const path = '/orders/{id}'
export const getOrderKey = operationEntityKey('orders', 'GET', path)
export const patchOrderKey = operationEntityKey('orders', 'PATCH', path)

// The synthetic Orders case from #1964, usable before file import ships.
function ordersSpec(withGet: boolean) {
  const order = { $ref: '#/components/schemas/Order' }
  const example = { id: 'ord-42', lines: [{ sku: 'pen', quantity: 2 }] }
  const ok = {
    description: 'Order details',
    content: {
      'application/json': { schema: order, example },
      'text/plain': { schema: { type: 'string' }, example: 'Order summary' },
    },
  }
  const error = { type: 'object', properties: { message: { type: 'string' } } }
  const get = {
    tags: ['Orders', 'Fulfillment'],
    summary: 'Look up a purchase',
    description: 'Returns the order and its line items.',
    parameters: [
      { name: 'expand', in: 'query', description: 'Include related records.', schema: { type: 'string' }, example: 'lines' },
      { name: 'X-Trace', in: 'header', schema: { type: 'string' }, examples: { trace: { $ref: '#/components/examples/Trace' } } },
    ],
    responses: {
      200: ok,
      204: { description: 'No changes' },
      default: {
        description: 'Other result',
        content: { 'application/json': { examples: {
          Disabled: { value: false }, Zero: { value: 0 }, Empty: { value: '' }, Missing: { value: null },
        } } },
      },
      404: { description: 'Not found', content: { 'application/json': { schema: error } } },
    },
  }
  const paths = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [
    `/catalog/items/${i}`,
    { get: { tags: [`Catalog ${Math.floor(i / 25)}`], summary: `Item ${i}`, responses: { 200: { description: 'Item' } } } },
  ]))
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Orders', version: withGet ? '1' : '2', description: 'Manage purchases and line items.' },
    servers: [{ url: 'https://orders.example.test' }],
    security: [{ bearer: [] }],
    paths: {
      ...paths,
      [path]: {
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        ...(withGet ? { get } : {}),
        patch: {
          tags: ['Orders'],
          summary: 'Update a purchase',
          requestBody: { $ref: '#/components/requestBodies/Update' },
          responses: {
            200: ok,
            404: { description: 'Not found', content: { 'application/json': { schema: error, example: { message: 'Unknown order' } } } },
          },
        },
      },
      '/health': { get: { security: [], responses: { 204: { description: 'Healthy' } } } },
    },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      parameters: {
        OrderId: { name: 'id', in: 'path', required: true, description: 'Order identifier.', schema: { type: 'string' }, example: 'ord-42' },
      },
      examples: { Trace: { value: '<b>trace</b>' }, Update: { value: { ...example, note: '<img src="invalid">' } } },
      requestBodies: {
        Update: {
          required: true, description: 'Changes to apply.',
          content: {
            'application/json': { schema: order, examples: { WithNote: { $ref: '#/components/examples/Update' }, Minimal: { value: { id: 'ord-17' } } } },
            'text/plain': { schema: { type: 'string' }, example: 'Packed' },
          },
        },
      },
      schemas: {
        Order: {
          type: 'object', required: ['id'],
          properties: {
            id: { type: 'string' },
            previous: order,
            lines: { type: 'array', items: { $ref: '#/components/schemas/Line' } },
          },
        },
        Line: { type: 'object', properties: { sku: { type: 'string' }, quantity: { type: 'integer' } } },
      },
    },
  })
}

/** Leave the full spec at head and remove GET on a branch of the same document. */
export async function seedOrders(request: APIRequestContext) {
  const project = await request.post(`${api}/v1/projects`, {
    data: { workspaceId, name: `OpenAPI reader ${Date.now()}` },
  })
  await expect(project).toBeOK()
  const { project: { projectId } } = await project.json()
  async function createSpec(kind: 'openapi' | 'asyncapi', title: string, text: string) {
    const created = await request.post(`${api}/v1/documents`, {
      data: {
        workspaceId, projectId, title, visibility: 'workspace', kind,
        content: { mode: 'inline', format: 'json', text },
      },
    })
    await expect(created).toBeOK()
    return created.json()
  }
  const { documentId, revisionId } = await createSpec('openapi', 'Orders', ordersSpec(true))
  const url = `${api}/v1/documents/${documentId}`
  const branch = 'without-get'
  await expect(await request.post(`${url}/branches`, { data: { name: branch } })).toBeOK()
  const contentType = apiSpecContentType('openapi', 'json')
  const draft = await request.post(`${url}/revisions`, { data: { branch, contentType } })
  await expect(draft).toBeOK()
  const { revisionId: removedRevisionId } = await draft.json()
  const text = ordersSpec(false)
  const upload = await request.post(`${url}/uploads`, {
    data: { revisionId: removedRevisionId, contentType, filename: 'orders.json', sizeBytes: Buffer.byteLength(text) },
  })
  await expect(upload).toBeOK()
  const { upload: target } = await upload.json()
  await expect(await request.put(target.url, { data: text, headers: { 'Content-Type': contentType } })).toBeOK()
  await expect(await request.post(`${url}/revisions/${removedRevisionId}/finalize`, { data: {} })).toBeOK()

  // Wait for both worker jobs, so navigation tests can start on either revision.
  for (const id of [revisionId, removedRevisionId]) {
    const full = id === revisionId
    await expect.poll(async () => {
      const response = await request.get(`${api}/v1/api-specs/${documentId}/operations?revisionId=${id}`)
      await expect(response).toBeOK()
      const list: ListApiOperationsResponse = await response.json()
      const keys = list.operations.map((op) => op.entityKey)
      return { status: list.revisionStatus, count: keys.length, get: keys.includes(getOrderKey), patch: keys.includes(patchOrderKey) }
    }, { timeout: 30_000 }).toEqual({ status: 'indexed', count: full ? 303 : 302, get: full, patch: true })
  }
  const { documentId: eventsId } = await createSpec('asyncapi', 'Order events', JSON.stringify({
    asyncapi: '2.6.0',
    info: { title: 'Order events', version: '1' },
    channels: {
      'orders/created': { subscribe: { message: {
        name: 'OrderCreated', payload: { type: 'object', properties: { orderId: { type: 'string' } } },
      } } },
      'orders/cancelled': { publish: { message: { name: 'OrderCancelled' } } },
    },
  }))
  return { documentId, revisionId, removedRevisionId, eventsId }
}
