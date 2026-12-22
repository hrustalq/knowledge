import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { operationAnchor, type ApiOperationInfo, type ApiSpecDocumentResponse, type ListApiOperationsResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { findOperation, groupByTag, openApiSelection, operationRowKey } from '@/entities/api-operation/model/api-spec'

/** The element id an operation's card carries: stable, so `#op-…` links keep working. */
export const operationDomId = operationAnchor

/**
 * One spec's reference state (#78), shared by the Operations widget in the page
 * rail and the operations in the main column, which live in separate slots of
 * the document page.
 *
 * OpenAPI follows the route. Only an explicit choice writes it, so restoring
 * a history entry, indexing and scrolling cannot add more history entries.
 * AsyncAPI keeps its opening link and scroll-spy.
 */
export function useApiReference(documentId: Ref<string>, revisionId: Ref<string | null>, enabled: Ref<boolean>) {
  const route = useRoute()
  const router = useRouter()
  const query = computed(() => (revisionId.value ? { revisionId: revisionId.value } : {}))

  const specQuery = useQuery(
    computed(() => ({
      ...apiQueryOptions('/v1/api-specs/{id}', { path: { id: documentId.value }, query: query.value }),
      enabled: enabled.value,
    })),
  )
  const opsQuery = useQuery(
    computed(() => ({
      ...apiQueryOptions('/v1/api-specs/{id}/operations', { path: { id: documentId.value }, query: query.value }),
      enabled: enabled.value,
      // Rows appear once the revision is indexed; until then, look again.
      refetchInterval: (q: { state: { data?: unknown } }) =>
        (q.state.data as ListApiOperationsResponse | undefined)?.revisionStatus === 'indexed' ? false : 3000,
    })),
  )

  const spec = computed(() => {
    const data = specQuery.data.value as ApiSpecDocumentResponse | undefined
    if (!enabled.value || data?.documentId !== documentId.value || (revisionId.value && data.revisionId !== revisionId.value)) return
    return data
  })
  const list = computed(() => {
    const data = opsQuery.data.value as ListApiOperationsResponse | undefined
    if (!spec.value || data?.documentId !== spec.value.documentId || data.revisionId !== spec.value.revisionId) return
    return data
  })
  const operations = computed<ApiOperationInfo[]>(() => {
    if (spec.value?.kind === 'openapi' && list.value?.revisionStatus !== 'indexed') return []
    return list.value?.operations ?? []
  })
  const groups = computed(() => groupByTag(operations.value))

  const linkedKey = computed(() => typeof route.query.op === 'string' ? route.query.op || null : null)
  // Keep an implicit first choice across a revision change, but reset it on
  // Back to a URL without an operation or when leaving the document.
  const wanted = ref(linkedKey.value)
  watch([documentId, linkedKey], ([, key]) => { wanted.value = key })
  const selection = computed(() => openApiSelection(spec.value, list.value, wanted.value))

  /** The operation being read, as the content's scroll-spy last saw it. */
  const active = ref<string | null>(null)

  /**
   * Cards open, by row key. A spec reads like Swagger UI: a column of one-line
   * operations, each opening in place. A short spec (three or fewer) starts
   * open, since a list of three is not worth a click; a long one starts closed,
   * which is also what keeps 300 operations from mounting 300 bodies.
   */
  const expanded = ref(new Set<string>())
  let seeded = false
  const isOpen = (op: { entityKey: string; method: string | null }) => expanded.value.has(operationRowKey(op))
  function setOpen(op: { entityKey: string; method: string | null }, open: boolean) {
    const next = new Set(expanded.value)
    if (open) next.add(operationRowKey(op))
    else next.delete(operationRowKey(op))
    expanded.value = next
  }
  const allOpen = computed(() => operations.value.length > 0 && operations.value.every(isOpen))
  function setAll(open: boolean) {
    expanded.value = open ? new Set(operations.value.map(operationRowKey)) : new Set()
  }

  function reveal(op: ApiOperationInfo, behavior: ScrollBehavior = 'auto') {
    if (import.meta.env.SSR) return
    active.value = operationRowKey(op)
    setOpen(op, true)
    void nextTick(() => document.getElementById(operationDomId(op))?.scrollIntoView({ behavior, block: 'start' }))
  }

  function select(op: ApiOperationInfo) {
    if (op.protocol !== 'http') return reveal(op, 'smooth')
    const current = selection.value.operation === op && !selection.value.missingKey
    if (current && linkedKey.value) return reveal(op)
    void router.push({
      query: { ...route.query, op: op.entityKey },
      hash: route.hash,
      replace: current,
    })
  }

  watch([documentId, revisionId], () => {
    active.value = null
    seeded = false
    expanded.value = new Set()
  })

  watch(
    operations,
    (rows) => {
      if (seeded || !rows.length) return
      seeded = true
      if (rows.length <= 3) setAll(true)
      if (spec.value?.kind === 'asyncapi') {
        const hit = findOperation(rows, linkedKey.value)
        if (hit) reveal(hit)
      }
    },
    { immediate: true },
  )

  watch(
    [linkedKey, () => selection.value.operation],
    ([key, op], [previousKey, previous], onCleanup) => {
      if (!op || selection.value.missingKey) return
      wanted.value ??= op.entityKey
      if (!key && !previousKey) return
      reveal(op)

      // On rapid Forward, the card above can still grow as it opens and
      // loads links. Hold the destination only until the reader scrolls.
      if (!previous || import.meta.env.SSR) return
      const above = document.getElementById(operationDomId(previous))
      const target = document.getElementById(operationDomId(op))
      const main = target?.closest('main')
      if (!above || !target || !main || !(above.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)) return
      let top: number
      const observer = new ResizeObserver(() => {
        if (main.scrollTop !== top) return observer.disconnect()
        target.scrollIntoView({ block: 'start' })
        top = main.scrollTop
      })
      void nextTick(() => { top = main.scrollTop })
      observer.observe(above)
      onCleanup(() => observer.disconnect())
    },
    { immediate: true },
  )

  return {
    spec,
    operations,
    groups,
    selection,
    active,
    select,
    isOpen,
    setOpen,
    allOpen,
    setAll,
    revisionStatus: computed(() => list.value?.revisionStatus ?? null),
    error: computed(() => specQuery.error.value ?? opsQuery.error.value),
  }
}

export type ApiReferenceState = ReturnType<typeof useApiReference>
