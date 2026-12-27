<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useQueryClient } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { blueprintText, isMethodology, type CapabilityId, type Locale, type RecommendationReason } from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'
import { submission, type Submission } from '../model/confirmed-actions'
import ActionResults from './ActionResults.vue'
import { usePermission } from '@/stores/permissions'
import { BlueprintTreePreview, type ProjectStart } from '@/entities/project'
import { answerLabel, type Attempt } from '../model/questionnaire'
import { readReview, reviewPlan, type ReviewAccess, type ReviewContext, type ReviewEdits } from '../model/recommendation-review'

const props = defineProps<{ attempt: Attempt; context: ReviewContext; edits: ReviewEdits }>()
const emit = defineEmits<{ back: []; done: []; applying: [] }>()
const submitted = shallowRef<Submission>()
const applying = computed(() => !!submitted.value || props.attempt.state !== 'ready-for-review')
const { t, locale } = useI18n({ useScope: 'parent' })
const lang = computed(() => locale.value as Locale)
const client = useQueryClient()
const edits = props.edits
const contribute = usePermission('workspace:contribute', () => props.context.workspaceId)
const access = shallowRef<ReviewAccess>()
const allowed = computed(() => access.value?.allowed && (!props.context.workspaceId || contribute.value))
const plan = computed(() => access.value && reviewPlan(props.attempt, access.value, edits))
// Keep keyed controls in place while priority edits change the ranking.
// Newly suggested tools follow the rows the person is already editing.
const tools = computed<ReturnType<typeof reviewPlan>['tools']>((previous = []) => {
  const rows = plan.value?.tools ?? []
  const order = new Map(previous.map((row, index) => [row.id, index]))
  return [...rows].sort((a, b) => (order.get(a.id) ?? previous.length) - (order.get(b.id) ?? previous.length))
})
const blueprint = computed(() => plan.value?.start?.kind === 'blueprint' ? plan.value.start.entry.blueprint : undefined)
const workspace = props.context.workspaceSlug
const busy = ref(false)
const problem = ref('')
const alert = ref<HTMLElement>()
const personalHeading = ref<HTMLElement>()
const choices = ['essential', 'interested', 'later', 'not-relevant', 'omit']
const questions = props.attempt.form.questions
const field = 'block min-h-11 w-full min-w-0 max-w-full rounded-md border bg-background px-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const button = 'min-h-11 h-auto max-w-full whitespace-normal'

function toolName(id: CapabilityId) {
  // A pinned prompt may be a full question. Conflicts need the tool name.
  return TOOL_LABELS[id][lang.value]
}

function startName(start: ProjectStart) {
  if (start.kind !== 'blueprint') return t(`projectMethod.names.${start.kind}`)
  const title = blueprintText(start.entry.blueprint.name, lang.value)
  return start.entry.builtIn ? title : t('projectMethod.custom', { title })
}

const methods = { construction: 'Construction', discovery: 'Discovery' } as const
function reasonFor(id: CapabilityId, reason?: RecommendationReason) {
  if (edits.tools[id]) return t('reviewPlan.manual')
  if (!reason || reason.source === 'preference') return t('reviewPlan.preference')
  if (reason.source === 'methodology') return t('reviewPlan.method', { method: methods[reason.methodology] })
  if (reason.source === 'usage') return t('reviewPlan.usage')
  if (reason.source === 'experience') {
    const q = questions.find(q => q.key === 'experience.' + reason.domain)
    return t('reviewPlan.experience', { domain: q?.prompt[lang.value] })
  }
  const goals = questions.find(q => q.key === 'goals')
  const goal = goals && answerLabel(goals, [reason.goal], lang.value)
  return t(`reviewPlan.${reason.source}`, { goal })
}

// Only the final Apply submits these exact selections. No answers or access snapshots.
const personal = computed(() => {
  const current = plan.value
  if (!current) return []
  const tools = current.tools.filter(row => row.availability && !row.availability.hidden && row.choice !== 'omit' && (row.ready || row.suppressed))
    .map(row => ({ key: row.id, value: row.choice }))
  return [...tools, ...current.display.filter(row => row.choice !== 'omit').map(row => ({ key: row.q.key, value: row.choice }))]
})
const shared = computed(() => {
  if (!allowed.value || edits.skip || !edits.name.trim()) return
  if (workspace && !plan.value?.start) return
  return { workspaceId: props.context.workspaceId, name: edits.name.trim(), start: plan.value?.start, locale: lang.value }
})
const connections = computed(() => plan.value?.connections.filter(item => item.ready && edits.connections[item.id])
  .map(item => item.id) ?? [])
const contents = computed(() => blueprint.value && shared.value)
type Group = 'personal' | 'shared' | 'contents' | 'connections'
const confirmed = shallowRef<{
  personal?: typeof personal.value
  shared?: typeof shared.value
  contents?: typeof contents.value
  connections?: typeof connections.value
}>({})
// Changing an unrelated proposal must not undo an independent confirmation.
for (const [group, selection] of Object.entries({ personal, shared, contents, connections })) {
  watch(() => JSON.stringify(selection.value), () => {
    confirmed.value = { ...confirmed.value, [group]: undefined }
  })
}
watch(edits, () => { problem.value = '' })
watch(alert, el => el?.focus(), { flush: 'post' })

let left = false
onBeforeUnmount(() => { left = true })
const canApply = computed(() => {
  const { shared, personal, connections, contents } = confirmed.value
  if (shared?.start?.kind === 'blueprint' && !contents) return false
  return !!(personal || shared || connections)
})
function confirmGroup(group: Group | 'apply', next: ReviewAccess) {
  if (group === 'apply') {
    if (!canApply.value) return
    submitted.value = submission(props.attempt, next, confirmed.value)
    emit('applying')
    return
  }
  if (confirmed.value[group]) {
    confirmed.value = { ...confirmed.value, [group]: undefined }
    return
  }
  if (group === 'personal') confirmed.value = { ...confirmed.value, personal: personal.value }
  if (group === 'contents') confirmed.value = { ...confirmed.value, contents: contents.value }
  if (group === 'shared') confirmed.value = { ...confirmed.value, shared: shared.value }
  if (group === 'connections') confirmed.value = { ...confirmed.value, connections: connections.value }
}

async function check(group?: Group | 'apply') {
  const trigger = document.activeElement
  if (busy.value || applying.value) return
  if (group === 'shared' && !edits.name.trim()) {
    problem.value = 'nameRequired'
    return
  }
  busy.value = true
  problem.value = ''
  try {
    const next = await readReview(client, props.context, props.attempt)
    if (left) return
    const changed = access.value && JSON.stringify(next) !== JSON.stringify(access.value)
    access.value = next
    if (changed) {
      confirmed.value = {}
      problem.value = 'changed'
      return
    }
    if (!group) return
    confirmGroup(group, next)
  } catch {
    access.value = undefined
    confirmed.value = {}
    problem.value = 'failed'
  } finally {
    busy.value = false
    await nextTick()
    if (!left && !problem.value && document.activeElement === document.body && trigger instanceof HTMLElement) {
      if (trigger.isConnected) trigger.focus()
      else personalHeading.value?.focus()
    }
  }
}
onMounted(() => check())
useEventListener('focus', () => check())
</script>

<template>
  <ActionResults v-if="applying" :attempt-id="attempt.id" :context="context" :submission="submitted" @done="emit('done')" />
  <div v-else class="min-w-0 space-y-5 text-sm">
    <p>{{ t('reviewPlan.intro') }}</p>
    <p v-if="workspace" class="font-medium">{{ t('reviewPlan.target', { workspace }) }}</p>
    <div v-if="problem" ref="alert" role="alert" tabindex="-1" class="space-y-2 rounded-sm text-destructive focus:outline-2 focus:outline-ring">
      <p>{{ t(`reviewPlan.${problem}`) }}</p>
      <Button v-if="!access" type="button" variant="outline" @click="check()">{{ t('common.retry') }}</Button>
    </div>
    <p v-if="busy" role="status">{{ t('reviewPlan.checking') }}</p>
    <fieldset v-if="access && plan" :disabled="busy" class="min-w-0 space-y-6">
      <section class="space-y-3" aria-labelledby="review-personal">
        <h3 id="review-personal" ref="personalHeading" tabindex="-1" class="text-base font-semibold focus-visible:outline-2 focus-visible:outline-ring">{{ t('reviewPlan.personal') }}</h3>
        <p class="text-muted-foreground">{{ t('reviewPlan.private') }}</p>
        <p v-if="!plan.tools.length && !plan.display.length">{{ t('reviewPlan.none') }}</p>
        <div v-for="tool in tools" :key="tool.id" class="space-y-2 border-t pt-3" :data-tool="tool.id">
          <label class="block space-y-1">
            <span class="font-medium">{{ toolName(tool.id) }}</span>
            <select v-if="!tool.availability?.hidden" :class="field" :value="tool.choice" @change="edits.tools[tool.id] = ($event.target as HTMLSelectElement).value">
              <option v-for="choice in choices" :key="choice" :value="choice">{{ t(`reviewPlan.choices.${choice}`) }}</option>
            </select>
          </label>
          <p>{{ tool.availability?.hidden ? t('reviewPlan.hidden') : reasonFor(tool.id, tool.reason) }}</p>
          <p v-if="tool.requires" class="border-l-2 border-primary pl-3">{{ t('reviewPlan.requires', { tool: toolName(tool.requires) }) }}</p>
          <p v-if="tool.availability?.reason && !tool.suppressed" class="text-muted-foreground">
            {{ t(`reviewPlan.block.${tool.availability.reason}`, { tool: tool.availability.blockedBy && toolName(tool.availability.blockedBy) }) }}
            {{ t('reviewPlan.excluded') }}
          </p>
        </div>
        <div v-for="{ q, value, manual, choice } in plan.display" :key="q.id" class="space-y-2 border-t pt-3">
          <label class="block space-y-1">
            <span class="font-medium">{{ q.prompt[lang] }}</span>
            <select :class="field" :value="choice" @change="edits.display[q.key] = ($event.target as HTMLSelectElement).value">
              <option v-for="option in q.options" :key="option.value" :value="option.value">{{ option.label[lang] }}</option>
              <option value="omit">{{ t('reviewPlan.choices.omit') }}</option>
            </select>
          </label>
          <p>{{ t('reviewPlan.display', { answer: answerLabel(q, value, lang) }) }}</p>
          <p v-if="manual">{{ t('reviewPlan.theme', { theme: answerLabel(q, access.theme, lang) }) }}</p>
        </div>
        <Button v-if="personal.length" type="button" variant="outline" :class="button" :aria-pressed="!!confirmed.personal" @click="check('personal')">
          {{ t('reviewPlan.confirmPersonal') }}
        </Button>
        <p v-if="confirmed.personal" role="status">{{ t('reviewPlan.checked', { count: confirmed.personal.length }) }}</p>
      </section>

      <section class="space-y-3 border-t pt-4" aria-labelledby="review-shared">
        <h3 id="review-shared" class="text-base font-semibold">{{ t('reviewPlan.shared') }}</h3>
        <p>{{ t(workspace ? 'reviewPlan.newProject' : 'reviewPlan.newWorkspace') }}</p>
        <p v-if="!allowed">{{ t(workspace ? 'nav.noProjectPermission' : 'nav.noWorkspacePermission') }}</p>
        <template v-else>
          <label class="flex min-h-11 items-center gap-2">
            <input v-model="edits.skip" type="checkbox" class="size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
            {{ t('reviewPlan.rejectShared') }}
          </label>
          <label v-if="!edits.skip" class="block space-y-1 font-medium">
            <span>{{ t(workspace ? 'nav.projectName' : 'reviewPlan.workspaceName') }}</span>
            <input v-model="edits.name" :class="field" maxlength="120" autocomplete="off" :aria-invalid="problem === 'nameRequired'" />
          </label>
        </template>
      </section>

      <section class="space-y-3 border-t pt-4" aria-labelledby="review-project">
        <h3 id="review-project" class="text-base font-semibold">{{ t('reviewPlan.project') }}</h3>
        <p v-if="!workspace">{{ t('reviewPlan.needWorkspace') }}</p>
        <p v-else-if="edits.skip || !allowed">{{ t('reviewPlan.noProject') }}</p>
        <template v-else>
          <p>{{ t('projectMethod.audience') }}</p>
          <p>{{ edits.start ? t('reviewPlan.manual') : t(`projectMethod.reason.${plan.suggestion.reason}`) }}</p>
          <label class="block space-y-1 font-medium">
            <span>{{ t('projectMethod.choose') }}</span>
            <select :class="field" :value="plan.start?.key ?? ''" @change="edits.start = ($event.target as HTMLSelectElement).value">
              <option v-if="!plan.start" value="" disabled>{{ t('projectMethod.changed') }}</option>
              <option v-for="start in access.choices" :key="start.key" :value="start.key">{{ startName(start) }}</option>
            </select>
          </label>
          <template v-if="blueprint">
            <p v-if="blueprint.description">{{ blueprintText(blueprint.description, lang) }}</p>
            <p class="text-muted-foreground">{{ t(isMethodology(blueprint) ? 'projectMethod.linked' : 'projectMethod.copied') }}</p>
            <BlueprintTreePreview :tree="blueprint.tree" :locale="lang" wrap />
            <Button type="button" variant="outline" :class="button" :disabled="!contents" :aria-pressed="!!confirmed.contents" @click="check('contents')">
              {{ t('reviewPlan.confirmContents') }}
            </Button>
            <p v-if="confirmed.shared && !confirmed.contents" role="status">{{ t('reviewPlan.needContents') }}</p>
          </template>
          <p v-else-if="plan.start">{{ t(`reviewPlan.${plan.start.kind}`) }}</p>
        </template>
        <div aria-live="polite" class="space-y-2">
          <p v-for="conflict in plan.conflicts" :key="conflict.omitted" class="border-l-2 border-primary pl-3">
            {{ t('reviewPlan.optional', { method: methods[conflict.methodology], tool: toolName(conflict.omitted) }) }}
            <template v-if="conflict.alternative">{{ t('reviewPlan.alternative', { tool: toolName(conflict.alternative) }) }}</template>
          </p>
        </div>
      </section>
      <div v-if="allowed && !edits.skip && (!workspace || plan.start)" class="space-y-2">
        <Button type="button" variant="outline" :class="button" :aria-pressed="!!confirmed.shared" @click="check('shared')">
          {{ t('reviewPlan.confirmShared') }}
        </Button>
        <p v-if="confirmed.shared" role="status">{{ t('reviewPlan.sharedChecked', { name: confirmed.shared.name }) }}</p>
      </div>

      <section class="space-y-3 border-t pt-4" aria-labelledby="review-connections">
        <h3 id="review-connections" class="text-base font-semibold">{{ t('reviewPlan.external') }}</h3>
        <p>{{ t('reviewPlan.disclosure') }}</p>
        <p v-if="!plan.connections.length">{{ t('reviewPlan.none') }}</p>
        <div v-for="{ id, row, tool, ready } in plan.connections" :key="id" class="space-y-1">
          <p class="font-medium">{{ toolName(id) }}</p>
          <p>{{ tool ? reasonFor(id, tool.reason) : t('reviewPlan.ecosystem') }}</p>
          <p>{{ t(`reviewPlan.disclose.${id}`) }}</p>
          <label v-if="ready" class="flex min-h-11 items-center gap-2">
            <input v-model="edits.connections[id]" type="checkbox" class="size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
            {{ t('reviewPlan.include', { tool: toolName(id) }) }}
          </label>
          <p v-else>{{ row.reason ? t(`reviewPlan.block.${row.reason}`, { tool: row.blockedBy && toolName(row.blockedBy) }) : t('reviewPlan.excluded') }}</p>
        </div>
        <Button v-if="connections.length" type="button" variant="outline" :class="button" :aria-pressed="!!confirmed.connections" @click="check('connections')">
          {{ t('reviewPlan.confirmConnections') }}
        </Button>
        <p v-if="confirmed.connections" role="status">{{ t('reviewPlan.checked', { count: confirmed.connections.length }) }}</p>
      </section>
      <Button v-if="canApply" type="button" :class="button" @click="check('apply')">{{ t('reviewPlan.apply') }}</Button>
    </fieldset>
    <div class="flex flex-col gap-2 border-t pt-4 sm:flex-row sm:justify-between">
      <Button type="button" variant="outline" :class="button" @click="$emit('back')">{{ t('reviewPlan.back') }}</Button>
      <Button type="button" variant="outline" :class="button" @click="$emit('done')">{{ t('reviewPlan.close') }}</Button>
    </div>
  </div>
</template>
