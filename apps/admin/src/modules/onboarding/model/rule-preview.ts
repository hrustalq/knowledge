import {
  CAPABILITY_IDS, type CapabilityAvailability, type CapabilityFamily,
  type CapabilityId, type CapabilityPrerequisite, type DraftQuestion, type DraftRecommendationRules,
  type PersonalizationAnswer, type DRAFT_METHODOLOGIES, type PROFILE_GOALS, type CAPABILITY_INTERESTS,
} from '@knowledge/contracts'
import { previewRecommendationRules } from '@knowledge/contracts/onboarding/recommendations'

export interface Scenario {
  goal?: typeof PROFILE_GOALS[number]
  group?: CapabilityFamily
  methods: (typeof DRAFT_METHODOLOGIES[number])[]
  interests: Partial<Record<CapabilityId, typeof CAPABILITY_INTERESTS[number]>>
  limits: Partial<Record<CapabilityId, 'platform' | 'workspace-policy' | 'permission' | CapabilityPrerequisite>>
}

function accessFor(capabilityId: CapabilityId, limits: Scenario['limits']): CapabilityAvailability {
  const reason = limits[capabilityId] ?? null
  const row = { capabilityId, hidden: false, reason, blockedBy: null }
  if (!reason) return { ...row, status: 'enabled', actions: ['setup'] }
  if (reason === 'permission') return { ...row, status: 'denied', actions: [] }
  if (reason === 'platform' || reason === 'workspace-policy') return { ...row, status: 'unavailable', actions: [] }
  return { ...row, status: 'missing-prerequisite', actions: [] }
}

export function simulateRules(
  rules: DraftRecommendationRules, scenario: Scenario, visible: DraftQuestion[], answers: Record<string, string | string[]>,
) {
  const inputs: PersonalizationAnswer[] = []
  if (scenario.goal) inputs.push({ key: 'goals', value: [scenario.goal] })
  for (const [id, value] of Object.entries(scenario.interests)) {
    if (value) inputs.push({ key: 'interests.' + id, value })
  }
  // Use only visible mappings. An explicit methodology can also come from
  // an older text field. Unknown styles suppress fallback without selecting a blueprint.
  for (const q of visible) {
    const value = answers[q.id]
    if (!q.key || !value?.length || q.key === 'responsibilities') continue
    inputs.push({ key: q.key, value })
  }
  const access = CAPABILITY_IDS.map(id => accessFor(id, scenario.limits))
  return previewRecommendationRules(rules, inputs, access, scenario.methods, scenario.group)
}
