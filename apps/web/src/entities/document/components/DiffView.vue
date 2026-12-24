<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { useQueryClient } from '@tanstack/vue-query'
import { ArrowDownFromLine, ArrowUpFromLine, UnfoldVertical, LoaderCircle } from 'lucide-vue-next'
import type { CompareResponse, MergeRequestThread, MergeRequestThreadAnchor } from '@knowledge/contracts'
import { fetchApi } from '@/shared/api/queries'
import { matchAnchoredThreads } from '../model/thread-anchors'
import { diffRows } from '../model/diff-rows'
import { addContext, contextGap, contextRange, CONTEXT_STEP, type Direction, type Gap } from '../model/diff-context'

const { t } = useI18n()
const queryClient = useQueryClient()
const props = withDefaults(
  defineProps<{
    compare: CompareResponse
    threads?: MergeRequestThread[]
    canComment?: boolean
    split?: boolean
    /** Only stored revisions support context reads. Local previews have synthetic IDs. */
    expandable?: boolean
    sourceTitle?: string
  }>(),
  { threads: () => [], canComment: false, split: false, expandable: false, sourceTitle: '' },
)

const emit = defineEmits<{ 'create-thread': [anchor: MergeRequestThreadAnchor] }>()
const inlineThreads = computed(() => matchAnchoredThreads(props.compare, props.threads).inline)
const syntax = shallowRef<typeof import('../model/diff-syntax')>()
const language = ref('')
onMounted(async () => {
  if (props.expandable) syntax.value = await import('../model/diff-syntax').catch(() => undefined)
})

const hunks = shallowRef(props.compare.hunks)
const pending = ref<number>()
const failed = ref<number>()
watch(() => props.compare, (compare) => {
  hunks.value = compare.hunks
  pending.value = failed.value = undefined
})

const blocks = computed(() => {
  const list = hunks.value
  const tail = props.expandable && contextGap(list, list.length)
  return Array.from({ length: list.length + Number(!!tail) }, (_, i) => {
    const hunk = list[i]
    return {
      hunk,
      gap: props.expandable ? contextGap(list, i) : null,
      colors: hunk && syntax.value?.diffSyntax(hunk.lines, props.sourceTitle, language.value),
    }
  })
})
const display = computed(() => blocks.value.map(block => ({
  ...block, rows: block.hunk ? diffRows(block.hunk.lines, props.split, block.colors) : [],
})))

const arrows = { up: ArrowUpFromLine, down: ArrowDownFromLine, both: UnfoldVertical }
const labels = { up: 'review.expandUp', down: 'review.expandDown', both: 'review.expandBoth' }
const signs = { added: '+', deleted: '−', context: '' }
function expandLabel(gap: Gap, direction: Direction) {
  const n = Math.min(gap.count, CONTEXT_STEP)
  return t(labels[direction], { n }, n)
}

async function expand(gap: Gap, direction: Direction) {
  if (pending.value !== undefined) return
  const current = hunks.value
  const { start, end } = contextRange(gap, direction)
  pending.value = gap.index
  failed.value = undefined
  try {
    const { lines } = await fetchApi(queryClient, '/v1/documents/{id}/diff-context', {
      path: { id: props.compare.documentId },
      query: { revision: props.compare.to.revisionId, lines: `${start}-${end}` },
    })
    if (current !== hunks.value) return
    if (lines.length !== end - start + 1) throw new Error('Incomplete context')
    pending.value = undefined
    hunks.value = addContext(current, gap, direction, lines)
  } catch {
    if (current !== hunks.value) return
    pending.value = undefined
    failed.value = gap.index
  }
}
function commentOn(line: { new?: number; text: string }) {
  if (line.new === undefined) return
  emit('create-thread', {
    type: 'line',
    revisionId: props.compare.to.revisionId,
    line: line.new,
    excerpt: line.text,
  })
}
</script>

<template>
  <div class="space-y-4">
    <div v-if="compare.structural && compare.structural.changes.length" class="rounded-md border p-3 text-sm">
      <p class="mb-1 text-xs font-medium text-muted-foreground">{{ t('revisions.structural', { source: compare.structural.source }) }}</p>
      <p v-for="(c, i) in compare.structural.changes" :key="i" class="font-mono text-xs">
        <span :class="c.kind === 'added' ? 'text-panel-tip-ink' : c.kind === 'removed' ? 'text-panel-caution-ink' : 'text-panel-warning-ink'">{{ c.kind }}</span>
        {{ c.path || '(root)' }}
      </p>
    </div>
    <p v-if="compare.hunks.length === 0" class="text-sm text-muted-foreground">{{ t('review.noLineChanges') }}</p>
    <div v-else class="overflow-x-auto rounded-md border font-mono text-xs leading-5">
      <div :class="{ 'min-w-[38rem]': split }">
        <template v-for="({ hunk, gap, rows }, i) in display" :key="i">
          <div class="flex min-h-8 items-center gap-2 bg-panel-note/10 pr-2 text-muted-foreground">
            <div class="flex min-w-12 shrink-0 self-stretch" :class="{ 'min-w-24': !split }">
              <template v-if="gap">
                <button
                  v-for="dir in gap.directions" :key="dir" type="button"
                  class="grid min-h-8 min-w-7 flex-1 place-items-center bg-panel-note/15 text-panel-note-ink hover:bg-primary hover:text-primary-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
                  :disabled="pending !== undefined" :title="expandLabel(gap, dir)" :aria-label="expandLabel(gap, dir)"
                  @click="expand(gap, dir)"
                >
                  <LoaderCircle v-if="pending === i" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  <component :is="arrows[dir]" v-else class="size-4" aria-hidden="true" />
                </button>
              </template>
            </div>
            <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 py-1">
              <span v-if="hunk">@@ -{{ hunk.oldStart }},{{ hunk.oldLines }} +{{ hunk.newStart }},{{ hunk.newLines }} @@</span>
              <span v-if="gap" class="font-sans">{{ t('review.hiddenLines', { n: gap.count }, gap.count) }}</span>
              <span v-if="failed === i" role="alert" class="font-sans text-destructive">{{ t('review.contextFailed') }}</span>
              <select
                v-if="i === 0 && syntax" v-model="language" :aria-label="t('review.syntax')"
                class="ml-auto max-w-full rounded border bg-background px-1 py-0.5 font-sans text-xs text-foreground"
              >
                <option value="">{{ t('review.autoSyntax') }}</option>
                <option v-for="lang in syntax.languages" :key="lang" :value="lang">{{ lang }}</option>
              </select>
            </div>
          </div>
          <template v-for="row in rows" :key="row.newLine ?? `old-${row.cells[0]?.line.old}`">
            <div class="group grid pointer-coarse:leading-6" :class="split ? 'grid-cols-2 divide-x' : 'grid-cols-1'">
              <div
                v-for="(cell, side) in row.cells" :key="side" class="diff-cell flex min-w-0"
                :class="{ 'bg-muted/50': !cell }" :data-kind="cell?.line.kind"
              >
                <template v-if="cell">
                  <span v-if="!split || side === 0" class="gutter" aria-hidden="true">{{ cell.line.old }}</span>
                  <span v-if="!split || side === 1" class="gutter relative" :class="{ 'pl-5 pointer-coarse:pl-6': canComment }">
                    <span aria-hidden="true">{{ cell.line.new }}</span>
                    <button
                      v-if="canComment && cell.line.new !== undefined" type="button"
                      class="absolute top-0 left-0 size-5 rounded bg-primary text-center text-primary-foreground group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:size-6 [@media(hover:hover)]:opacity-0"
                      :title="t('review.commentOnLine')" :aria-label="t('review.commentOnLineN', { n: cell.line.new })"
                      @click="commentOn(cell.line)"
                    >+</button>
                  </span>
                  <span class="w-5 shrink-0 select-none text-center" aria-hidden="true">{{ signs[cell.line.kind] }}</span>
                  <code class="min-w-0 flex-1 pr-2 whitespace-pre-wrap wrap-anywhere"><template v-if="cell.parts"><span
                    v-for="(part, j) in cell.parts" :key="j" :class="[part.classes, { edit: part.changed }]"
                  >{{ part.text }}</span></template><template v-else>{{ cell.line.text }}</template></code>
                </template>
              </div>
            </div>
            <div
              v-for="thread in row.newLine ? inlineThreads.get(row.newLine) : []" :key="thread.threadId"
              class="border-y bg-background px-3 py-2 font-sans"
            >
              <slot name="thread" :thread="thread" />
            </div>
          </template>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.diff-cell[data-kind="added"] { --change: var(--kn-panel-tip); }
.diff-cell[data-kind="deleted"] { --change: var(--kn-panel-caution); }
.diff-cell[data-kind] { background-color: color-mix(in oklab, var(--change, transparent) 11%, transparent); }
.gutter {
  flex: none;
  min-width: 3rem;
  text-align: right;
  padding-right: 0.375rem;
  user-select: none;
  color: color-mix(in oklab, var(--muted-foreground) 65%, var(--foreground));
  background-color: color-mix(in oklab, var(--change, transparent) 12%, transparent);
}
/* Keep the syntax palette readable on both tinted row backgrounds. */
code {
  --kn-panel-note: var(--primary);
  --kn-panel-tip: color-mix(in oklab, var(--kn-draw-green) 70%, var(--foreground));
  --kn-panel-warning: color-mix(in oklab, var(--kn-draw-amber) 60%, var(--foreground));
}
.edit {
  color: var(--foreground);
  background-color: color-mix(in oklab, var(--change) 34%, transparent);
}
</style>
