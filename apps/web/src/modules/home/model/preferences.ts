import { onMounted, ref } from 'vue'
import { homeLayoutOf } from '@knowledge/contracts'
import { getWorkspaceId } from '@/shared/api/api'
import { useAuthStore } from '@/stores/auth'
import { layoutDraft, type LayoutDraft } from './layout-draft'

export function readLayout(value: unknown): LayoutDraft | null {
  if (!value || typeof value !== 'object' || !('order' in value) || !Array.isArray(value.order)) return null
  return layoutDraft(homeLayoutOf(value.order), 'sizes' in value ? value.sizes : undefined)
}

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** Personal preferences live on this device. Read after hydration so the first frame matches SSR. */
export function useHomePreferences() {
  const auth = useAuthStore()
  const layout = ref<LayoutDraft | null>(null)
  const stars = ref<string[]>([])
  const ready = ref(false)
  const key = (part: string) => `kn:home:v1:${auth.me?.userId}:${getWorkspaceId()}:${part}`

  onMounted(() => {
    if (!auth.me) return
    layout.value = readLayout(read(key('layout')))
    const ids = read(key('stars'))
    if (Array.isArray(ids)) stars.value = [...new Set(ids.filter((id): id is string => typeof id === 'string'))]
    ready.value = true
  })

  function save(next: LayoutDraft | null) {
    if (next) localStorage.setItem(key('layout'), JSON.stringify(next))
    else localStorage.removeItem(key('layout'))
    layout.value = next
  }

  function toggleStar(id: string) {
    const next = stars.value.includes(id) ? stars.value.filter((v) => v !== id) : [id, ...stars.value]
    localStorage.setItem(key('stars'), JSON.stringify(next))
    stars.value = next
  }

  return { ready, layout, stars, save, toggleStar }
}
