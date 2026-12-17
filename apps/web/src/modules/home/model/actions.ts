import { computed, type Component } from 'vue'
import { FilePlus2, Sparkles, Upload, Workflow } from 'lucide-vue-next'
import { usePermission } from '@/stores/permissions'
import { useFeaturesStore } from '@/stores/features'

export interface HomeAction {
  to: string
  label: string
  icon: Component
}

export function useHomeActions() {
  const canContribute = usePermission('workspace:contribute')
  const canView = usePermission('workspace:view')
  const features = useFeaturesStore()
  return computed(() => {
    const out: HomeAction[] = []
    if (canContribute.value) {
      out.push({ to: '/create', label: 'home.actions.newPage', icon: FilePlus2 })
      out.push({ to: '/upload', label: 'home.actions.import', icon: Upload })
    }
    if (canView.value && features.isOn('assistant')) out.push({ to: '/assistant', label: 'home.actions.ask', icon: Sparkles })
    if (canContribute.value && features.isOn('workflows')) out.push({ to: '/workflows', label: 'home.actions.workflow', icon: Workflow })
    return out
  })
}
