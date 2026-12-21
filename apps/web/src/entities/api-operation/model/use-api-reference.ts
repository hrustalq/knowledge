import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { useRoute } from 'vue-router'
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
 * Every operation is on the page; the rail scrolls to one and the content
 * reports back which one is being read (`active`), the way "On this page" does
 * for a page's headings. `?op=<entityKey>` scrolls to that operation once on
 * arrival — an opening instruction, not two-way state.
 */
export function useApiReference(documentId: Ref<string>, revisionId: Ref<string | null>, enabled: Ref<boolean>) {
  const route = useRoute()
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
    if (data?.documentId !== documentId.value || (revisionId.value && data.revisionId !== revisionId.value)) return
    return data
  })
  const list = computed(() => opsQuery.data.value as ListApiOperationsResponse | undefined)
  const operations = computed<ApiOperationInfo[]>(() => list.value?.operations ?? [])
  const groups = computed(() => groupByTag(operations.value))

  // Keep the intended operation through indexing, even if a revision loses it.
  // The card observer tracks viewport position separately from explicit choices.
  const linkedKey = computed(() => typeof route.query.op === 'string' ? route.query.op || null : null)
  const wanted = ref(linkedKey.value)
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

  function scrollTo(op: ApiOperationInfo, behavior: ScrollBehavior = 'smooth') {
    if (import.meta.env.SSR) return
    active.value = operationRowKey(op)
    if (op.protocol === 'http') wanted.value = active.value
    setOpen(op, true)
    // After the card has opened its first frame, so the scroll lands on its head.
    void nextTick(() => document.getElementById(operationDomId(op))?.scrollIntoView({ behavior, block: 'start' }))
  }

  let arrived = false
  watch([documentId, revisionId], ([id], [previousId]) => {
    if (id !== previousId || linkedKey.value) wanted.value = linkedKey.value
    active.value = null
    arrived = false
    seeded = false
    expanded.value = new Set()
  })

  // The opening instruction, once the cards exist (and the spec they need).
  watch(
    [operations, spec, selection],
    async ([rows, s, selected]) => {
      if (!seeded && rows.length > 0) {
        seeded = true
        if (rows.length <= 3) setAll(true)
      }
      if (arrived || rows.length === 0 || !s) return
      if (s.kind === 'openapi' && !selected.operation) return
      if (selected.operation) wanted.value ??= operationRowKey(selected.operation)
      arrived = true
      if (!linkedKey.value || selected.missingKey) return
      const hit = selected.operation ?? findOperation(rows, linkedKey.value)
      if (!hit) return
      await nextTick()
      if (spec.value === s) scrollTo(hit, 'auto')
    },
    { immediate: true },
  )

  return {
    spec,
    operations,
    groups,
    selection,
    active,
    scrollTo,
    isOpen,
    setOpen,
    allOpen,
    setAll,
    revisionStatus: computed(() => list.value?.revisionStatus ?? null),
    error: computed(() => (specQuery.error.value as Error | null) ?? null),
  }
}

export type ApiReferenceState = ReturnType<typeof useApiReference>
