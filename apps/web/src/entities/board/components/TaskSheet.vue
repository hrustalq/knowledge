<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { confirm } from '@knowledge/ui/confirm'
import { Badge } from '@knowledge/ui/badge'
import { useI18n } from 'vue-i18n'
import { FileText, ListTree, Sparkles, X } from 'lucide-vue-next'
import { BOARD_KINDS, BOARD_SKILL_ID, BOARD_STATUSES, type BoardTaskInfo, type ProjectBoardResponse } from '@knowledge/contracts'
import { Input } from '@knowledge/ui/input'
import { Textarea } from '@knowledge/ui/textarea'
import { Label } from '@knowledge/ui/label'
import TaskDetails from './TaskDetails.vue'
import { useProjectsStore } from '@/stores/projects'
import BoardSelect from './BoardSelect.vue'
import BoardLinkPicker from './BoardLinkPicker.vue'
import { Button } from '@knowledge/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@knowledge/ui/sheet'
import { useFeaturesStore } from '@/stores/features'
import { api } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useRouteScope } from '@/shared/route-scope'
import { openItems, taskProposal } from '../model/board'

const props = defineProps<{
  projectId: string
  task: BoardTaskInfo
  board: ProjectBoardResponse
  editable: boolean
  failure: string
  busy: boolean
  routed?: boolean
  refreshError: boolean
  persist: (task: BoardTaskInfo, children: string[], unlinkDocumentIds: string[]) => Promise<boolean>
}>()
const emit = defineEmits<{ close: []; retry: []; navigate: [id: number] }>()
const { t } = useI18n()
const scope = useRouteScope()
const features = useFeaturesStore()
const projects = useProjectsStore()
const projectName = computed(() => projects.items.find(p => p.projectId === props.projectId)?.name)
const editing = ref(!props.task.id || (!props.routed && props.editable))
// Keep the version the author actually opened, even if the query refreshes while editing.
function clone(task: BoardTaskInfo) {
  return { ...task, tags: [...task.tags], documentIds: [...task.documentIds], related: [...task.related], blockedBy: [...task.blockedBy] }
}
const draft = ref(clone(props.task))
let original = JSON.stringify(draft.value)
const linkedAtOpen = new Set(props.task.id ? props.task.documentIds : [])
function edit() {
  draft.value = clone(props.task)
  original = JSON.stringify(draft.value)
  linkedAtOpen.clear()
  for (const id of props.task.documentIds) linkedAtOpen.add(id)
  editing.value = true
}
const labels = ref('')
const tags = computed(() => [...new Set([...draft.value.tags, ...labels.value.split(',').map(s => s.trim()).filter(Boolean)])])
const invalidTags = computed(() => tags.value.length > 32 || tags.value.some(tag => tag.length > 48))
const suggestions = computed(() => [...new Set(props.board.tasks.flatMap(x => x.tags))]
  .filter(tag => !draft.value.tags.includes(tag) && tag.toLowerCase().includes(labels.value.trim().toLowerCase())).slice(0, 6))
function addTags() {
  if (invalidTags.value) return
  draft.value.tags = tags.value
  labels.value = ''
}
function tagKey(event: KeyboardEvent) {
  if (event.isComposing || !['Enter', ','].includes(event.key)) return
  event.preventDefault()
  addTags()
}
const breakdown = ref('')
const lines = computed(() => breakdown.value.split('\n').map(s => s.trim()).filter(Boolean))
const invalid = computed(() => lines.value.length > 50 || lines.value.some(s => s.length > 240))
const candidates = computed(() => props.board.tasks.filter(x => x.id !== draft.value.id))
const documents = computed(() => props.board.documents.filter(x => draft.value.documentIds.includes(x.id)))
const available = computed(() => props.board.documents.filter(x => !draft.value.documentIds.includes(x.id)))
const source = computed(() => documents.value.find(x => x.id === draft.value.documentIds[0]))
const working = ref(false)
const problem = ref('')
const proposal = ref<ReturnType<typeof taskProposal>>()
const relations = ['blockedBy', 'related'] as const
const linked = computed(() => ({
  children: candidates.value.filter(x => x.parentId === draft.value.id),
  blocks: candidates.value.filter(x => x.blockedBy.includes(draft.value.id)),
}))
const disabled = computed(() => !props.editable || props.busy || working.value)
const taskOptions = computed(() => candidates.value.map(x => ({ label: '#' + x.id + ' · ' + x.title, value: x.id })))
const kinds = computed(() => BOARD_KINDS.map(value => ({ value, label: t(`board.kinds.${value}`) })))
const statuses = computed(() => BOARD_STATUSES.map(value => ({ value, label: t(`board.statuses.${value}`) })))
const releases = computed(() => [{ value: null, label: t('board.none') }, ...props.board.releases.map(x => ({ value: x.id, label: x.name }))])
function linkDocument(id: string) {
  const page = available.value.find(x => x.id === id)
  if (!page) return
  draft.value.documentIds.push(page.id)
  if (!draft.value.title) draft.value.title = page.title.slice(0, 240)
}
async function derive(skill: boolean) {
  const documentId = source.value?.id
  if (!documentId || working.value) return
  working.value = true
  problem.value = ''
  try {
    if (!skill) {
      const { markdown } = await api.get('/v1/documents/{id}/content', { path: { id: documentId } })
      const items = openItems(markdown)
      if (!items.length) problem.value = t('board.noItems')
      else {
        draft.value.kind = 'epic'
        draft.value.parentId = null
        breakdown.value = items.join('\n')
      }
      return
    }
    const { thread } = await api.post('/v1/assistant/threads', { body: { workspaceId: scope.workspaceId, documentId } })
    const result = await api.post('/v1/assistant/threads/{id}/messages', {
      path: { id: thread.id }, config: { timeout: 0 },
      body: { mode: 'ask', content: t('board.prompt'), documentId, skillIds: [BOARD_SKILL_ID], taskRole: 'documentation' },
    })
    if (result.enabled) proposal.value = taskProposal(result.assistantMessage.content)
    if (!proposal.value) problem.value = t('board.noProposal')
  } catch (e) {
    problem.value = errorMessage(e, t)
  } finally {
    working.value = false
  }
}
function apply() {
  const suggestion = proposal.value!
  draft.value.title = suggestion.title
  draft.value.description = suggestion.description
  draft.value.kind = suggestion.children.length ? 'epic' : 'task'
  if (draft.value.kind === 'epic') draft.value.parentId = null
  breakdown.value = suggestion.children.join('\n')
  proposal.value = undefined
}
// A permission refresh can hide a source while this draft is still open.
watch(() => props.board.documents, pages => {
  const visible = new Set(pages.map(p => p.id))
  draft.value.documentIds = draft.value.documentIds.filter(id => visible.has(id))
  for (const id of linkedAtOpen) if (!visible.has(id)) linkedAtOpen.delete(id)
})
let saved = false
function canLeave() {
  if (!editing.value || saved) return true
  if (props.busy) return false
  if (!labels.value && !breakdown.value && !proposal.value && original === JSON.stringify(draft.value)) return true
  return confirm({ title: t('board.discard'), description: draft.value.title.trim() || t('board.add'), action: t('common.discard'), destructive: true })
}
onBeforeRouteLeave(canLeave)
onBeforeRouteUpdate((to, from) => props.routed || to.query.thread !== from.query.thread ? canLeave() : true)
async function leave(id?: number) {
  // The full board changes the route. Chat swaps the selected item in place.
  if (props.busy || (!props.routed && !await canLeave())) return
  if (id) emit('navigate', id)
  else emit('close')
}
async function save() {
  if (disabled.value || invalid.value || invalidTags.value || !draft.value.title.trim() || proposal.value) return
  const unlink = [...linkedAtOpen].filter(id => !draft.value.documentIds.includes(id))
  const documentIds = draft.value.documentIds.filter(id => !linkedAtOpen.has(id))
  saved = await props.persist({ ...draft.value, tags: tags.value, documentIds }, lines.value, unlink)
  if (saved) emit('close')
}
</script>

<template>
  <Sheet open @update:open="!$event && leave()">
    <SheetContent class="w-full gap-0 motion-reduce:animate-none sm:max-w-xl">
      <div class="border-b px-5 py-4 pr-12">
        <SheetTitle class="flex items-center gap-2 text-sm">
          <span class="truncate text-muted-foreground">{{ projectName }}</span>
          <span v-if="task.id" class="shrink-0">#{{ task.id }}<template v-if="task.kind !== 'task'"> · {{ t(`board.kinds.${task.kind}`) }}</template></span>
          <span v-else class="shrink-0">{{ t('board.add') }}</span>
        </SheetTitle>
        <SheetDescription class="mt-1 text-xs">{{ t('board.visibility') }}</SheetDescription>
      </div>
      <template v-if="!editing">
        <TaskDetails :editable="editable" :task="task" :board="board" :project-id="projectId" @navigate="leave" />
        <footer class="flex flex-wrap justify-end gap-2 border-t p-4">
          <Button v-if="refreshError" variant="link" @click="emit('retry')">{{ t('common.retry') }}</Button>
          <Button variant="outline" @click="leave()">{{ t('common.close') }}</Button>
          <Button v-if="editable" @click="edit">{{ t('board.edit') }}</Button>
        </footer>
      </template>
      <form v-else class="flex min-h-0 flex-1 flex-col text-sm" @submit.prevent="save">
        <div class="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <section class="space-y-2">
            <template v-if="editable">
              <Label>{{ t('board.documents') }}</Label>
              <BoardLinkPicker
                :label="t('board.documents')" :placeholder="t('board.chooseDocument')" :disabled="disabled || !!proposal"
                :options="available.map(x => ({ value: x.id, label: x.title }))" @choose="linkDocument"
              />
            </template>
            <div v-for="doc in documents" :key="doc.id" class="flex items-center gap-2">
              <FileText class="size-4 shrink-0 text-muted-foreground" />
              <RouterLink class="min-w-0 flex-1 break-words text-primary hover:underline" :to="scope.projectPath(projectId, '/documents/' + encodeURIComponent(doc.urlSlug))">
                {{ doc.title }}
              </RouterLink>
              <Button v-if="editable" type="button" variant="ghost" size="icon-sm" :disabled="working || busy || !!proposal" :aria-label="t('board.unlink', { name: doc.title })" @click="draft.documentIds = draft.documentIds.filter(id => id !== doc.id)"><X /></Button>
            </div>
            <template v-if="editable && !task.id && source && !proposal">
              <p class="break-words text-xs text-muted-foreground">{{ t('board.derive', { title: source.title }) }}</p>
              <div class="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" :disabled="working || busy || !!breakdown" @click="derive(false)"><ListTree />{{ t('board.split') }}</Button>
                <Button v-if="features.isOn('assistant')" type="button" size="sm" variant="outline" :disabled="working || busy" @click="derive(true)"><Sparkles />{{ t('board.skill') }}</Button>
              </div>
              <p v-if="working" role="status">{{ t('board.preparing') }}</p>
              <p v-if="problem" role="alert" class="text-destructive">{{ problem }}</p>
            </template>
            <div v-if="proposal" class="space-y-2 rounded-lg bg-muted p-3 [overflow-wrap:anywhere]">
              <h3 class="font-medium">{{ proposal.title }}</h3>
              <p class="whitespace-pre-wrap">{{ proposal.description }}</p>
              <ul class="list-disc pl-5"><li v-for="(line, i) in proposal.children" :key="i">{{ line }}</li></ul>
              <Button type="button" size="sm" @click="apply">{{ t('board.apply') }}</Button>
              <Button type="button" size="sm" variant="ghost" @click="proposal = undefined">{{ t('common.cancel') }}</Button>
            </div>
          </section>
          <fieldset class="space-y-4" :disabled="disabled">
            <Label class="grid gap-2">{{ t('board.name') }}
              <Textarea v-model="draft.title" required maxlength="240" rows="2" class="font-medium" />
            </Label>
            <div class="grid grid-cols-2 gap-3">
              <div class="grid min-w-0 gap-2">
                <Label>{{ t('board.kind') }}</Label>
                <BoardSelect v-model="draft.kind" :disabled="disabled" :label="t('board.kind')" :options="kinds" @update:model-value="value => { if (value === 'epic') draft.parentId = null }" />
              </div>
              <div class="grid min-w-0 gap-2">
                <Label>{{ t('board.status') }}</Label>
                <BoardSelect v-model="draft.status" :disabled="disabled" :label="t('board.status')" :options="statuses" />
              </div>
            </div>
            <Label class="grid gap-2">{{ t('board.description') }}
              <Textarea v-model="draft.description" maxlength="16000" rows="4" />
            </Label>
            <div class="grid grid-cols-2 gap-3">
              <Label class="grid min-w-0 gap-2">{{ t('board.area') }}
                <Input v-model="draft.area" list="board-areas" maxlength="80" />
                <datalist id="board-areas"><option v-for="area in new Set(board.tasks.map(x => x.area).filter(Boolean))" :key="area">{{ area }}</option></datalist>
              </Label>
              <div class="grid min-w-0 gap-2">
                <Label>{{ t('board.release') }}</Label>
                <BoardSelect v-model="draft.releaseId" :disabled="disabled" :label="t('board.release')" :options="releases" />
              </div>
            </div>
            <div class="space-y-2">
              <Label class="grid gap-2">{{ t('board.labels') }}<Input v-model="labels" :placeholder="t('board.tagHint')" :aria-invalid="invalidTags" @keydown="tagKey" /></Label>
              <div v-if="draft.tags.length" class="flex flex-wrap gap-1">
                <Badge v-for="tag in draft.tags" :key="tag" variant="secondary" class="max-w-full whitespace-normal break-all">
                  {{ tag }}
                  <Button v-if="editable" type="button" variant="ghost" size="icon-sm" class="size-5" :aria-label="t('board.unlink', { name: tag })" @click="draft.tags = draft.tags.filter(x => x !== tag)"><X /></Button>
                </Badge>
              </div>
              <p v-if="invalidTags" role="alert" class="text-xs text-destructive">{{ t('board.tagLimit') }}</p>
              <div v-if="suggestions.length && draft.tags.length < 32" class="flex flex-wrap gap-1">
                <Button v-for="tag in suggestions" :key="tag" variant="outline" size="sm" type="button" class="h-auto max-w-full whitespace-normal break-all py-1 text-xs" @click="draft.tags.push(tag); labels = ''">
                  + {{ tag }}
                </Button>
              </div>
            </div>
            <div v-if="draft.kind !== 'epic'" class="grid min-w-0 gap-2">
              <Label>{{ t('board.parent') }}</Label>
              <BoardSelect
                v-model="draft.parentId" :disabled="disabled" :label="t('board.parent')"
                :options="[{ value: null, label: t('board.none') }, ...taskOptions]"
              />
            </div>
          </fieldset>
          <Button v-if="draft.parentId" type="button" variant="link" size="sm" :disabled="busy" @click="leave(draft.parentId)">{{ t('board.openParent', { id: draft.parentId }) }}</Button>
          <section v-for="(list, key) in linked" v-show="list.length" :key="key">
            <h3 class="font-medium">{{ t(`board.${key}`) }}</h3>
            <Button variant="link" v-for="x in list" :key="x.id" type="button" class="block h-auto whitespace-normal px-0 py-1 text-left text-primary [overflow-wrap:anywhere] hover:underline" :disabled="busy" @click="leave(x.id)">
              #{{ x.id }} · {{ x.title }} · {{ t(`board.statuses.${x.status}`) }}
            </Button>
          </section>
          <Label v-if="editable" class="grid gap-2">{{ t('board.decompose') }}
            <Textarea v-model="breakdown" rows="3" :placeholder="t('board.onePerLine')" :disabled="busy || working" />
            <span v-if="invalid" role="alert" class="text-destructive">{{ t('board.limit') }}</span>
          </Label>
          <section v-for="key in relations" :key="key">
            <Label v-if="editable || draft[key].length" class="mb-2">{{ t(`board.${key}`) }}</Label>
            <BoardLinkPicker
              v-if="editable" :label="t(`board.${key}`)" :placeholder="t('board.chooseTask')" :disabled="disabled"
              :options="taskOptions.filter(x => !draft[key].includes(x.value)).map(x => ({ label: x.label, value: String(x.value) }))"
              @choose="draft[key].push(Number($event))"
            />
            <div v-for="x in candidates.filter(x => draft[key].includes(x.id))" :key="x.id" class="flex items-center gap-2">
              <Button variant="link" type="button" class="h-auto flex-1 justify-start whitespace-normal px-0 py-1 text-left text-primary [overflow-wrap:anywhere] hover:underline" :disabled="busy" @click="leave(x.id)">#{{ x.id }} · {{ x.title }} · {{ t(`board.statuses.${x.status}`) }}</Button>
              <Button v-if="editable" type="button" variant="ghost" size="icon-sm" :disabled="busy" :aria-label="t('board.unlink', { name: x.title })" @click="draft[key] = draft[key].filter(id => id !== x.id)"><X /></Button>
            </div>
          </section>
        </div>
        <footer class="flex flex-wrap justify-end gap-2 border-t p-4">
          <p v-if="refreshError" role="alert" class="w-full text-muted-foreground">
            {{ t('board.refreshError') }}
            <Button type="button" variant="link" size="sm" @click="emit('retry')">{{ t('common.retry') }}</Button>
          </p>
          <p v-if="failure" class="w-full text-destructive" role="alert">{{ failure }}</p>
          <Button type="button" variant="outline" :disabled="busy" @click="leave()">{{ editable ? t('common.cancel') : t('common.close') }}</Button>
          <Button v-if="editable" type="submit" :disabled="busy || working || invalid || invalidTags || !!proposal || !draft.title.trim()">{{ task.id ? t('common.save') : t('board.create') }}</Button>
        </footer>
      </form>
    </SheetContent>
  </Sheet>
</template>
