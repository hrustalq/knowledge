import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { operationAnchor, type ApiOperationInfo, type ApiSpecDocumentResponse, type ListApiOperationsResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { findOperation, groupByTag, openApiSelection, operationRowKey } from '@/entities/api-operation/model/api-spec'

function operationFilters() {
  return { search: '', folded: new Set<string | null>(), searchFolded: new Set<string | null>(), scrollTop: 0 }
}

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
  // The rail and sheet mount independently. Keep their filters for this document.
  const rail = ref<HTMLElement | null>(null)
  const filters = ref(operationFilters())
  watch(documentId, () => { filters.value = operationFilters() })

  const linkedKey = computed(() => typeof route.query.op === 'string' ? route.query.op || null : null)
  // Keep an implicit first choice across a revision change, but reset it on
  // Back to a URL without an operation or when leaving the document.
  const wanted = ref(linkedKey.value)
  watch([documentId, linkedKey], ([, key]) => { wanted.value = key })
  const selection = computed(() => openApiSelection(spec.value, list.value, wanted.value))

  // A missing deep link offers a fallback. Wait for the reader to choose it.
  const selected = computed(() => selection.value.missingKey ? null : selection.value.operation)
  const error = computed(() => specQuery.error.value ?? opsQuery.error.value)
  const feedback = computed(() => {
    if (error.value) return 'page.errorTitle'
    if (operations.value.length) return null
    if (!list.value) return 'common.loading'
    if (list.value.revisionStatus === 'failed') return 'revisionStatus.failed'
    if (list.value.revisionStatus !== 'indexed') return 'apiRef.indexing'
    return 'apiRef.empty'
  })

  /** Only AsyncAPI channels have a scroll-spy and expandable cards. */
  const active = ref<string | null>(null)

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
    if (op.protocol === 'async') {
      active.value = operationRowKey(op)
      setOpen(op, true)
    }
    void nextTick(() => {
      const card = document.getElementById(operationDomId(op))
      card?.scrollIntoView({ behavior, block: 'start' })
      if (op.protocol === 'http') card?.querySelector('h3')?.focus({ preventScroll: true })
    })
  }

  function select(op: ApiOperationInfo) {
    if (op.protocol !== 'http') return reveal(op, 'smooth')
    const current = selected.value === op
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
      if (spec.value?.kind !== 'asyncapi' || seeded || !rows.length) return
      seeded = true
      if (rows.length <= 3) setAll(true)
      const hit = findOperation(rows, linkedKey.value)
      if (hit) reveal(hit)
    },
    { immediate: true },
  )

  watch(
    [linkedKey, selected],
    ([key, op], [previousKey, previous]) => {
      if (!op) return
      wanted.value ??= op.entityKey
      // A background refresh of the same row must leave the reader typing.
      if (key === previousKey && op.entityKey === previous?.entityKey && op.revisionId === previous.revisionId) return
      if (key || previousKey) reveal(op)
    },
    { immediate: true },
  )

  return {
    spec,
    operations,
    groups,
    rail,
    filters,
    selection,
    selected,
    active,
    select,
    isOpen,
    setOpen,
    allOpen,
    setAll,
    revisionStatus: computed(() => list.value?.revisionStatus ?? null),
    error,
    feedback,
  }
}

export type ApiReferenceState = ReturnType<typeof useApiReference>
