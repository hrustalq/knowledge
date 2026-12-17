<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, GitBranch, ListPlus, RotateCcw } from 'lucide-vue-next'
import type { MergeConflictHunk } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Textarea } from '@knowledge/ui/textarea'
import { changedSpan, hasMarkers, result, type Choice, type Conflict } from '../model/conflict-resolution'

const props = defineProps<{
  targetBranch: string
  sourceBranch: string
  hunk: MergeConflictHunk
  after: string
}>()
const conflict = defineModel<Conflict>({ required: true })
const { t } = useI18n()

const versions = computed(() => (['target', 'source'] as const).map(side => {
  const block = conflict.value
  const target = side === 'target'
  const text = block[side]
  const peer = target ? block.source : block.target
  return {
    side,
    branch: target ? props.targetBranch : props.sourceBranch,
    line: t(target ? 'mr.branch.targetLine' : 'mr.branch.sourceLine', { n: props.hunk[side].start }),
    label: target ? t('mr.branch.useTarget') : t('mr.branch.useSource'),
    span: changedSpan(text, peer),
    deleted: text === '',
    blank: !text.trim(),
  }
}))

// Keep custom text available when the reviewer tries another choice.
function choose(choice?: Choice) {
  conflict.value = { ...conflict.value, choice }
}

const selected = computed(() => conflict.value.choice ? result(conflict.value) : '')
const invalid = computed(() => hasMarkers(selected.value))

function edit(value: string | number) {
  conflict.value = { ...conflict.value, choice: 'custom', custom: String(value) }
}

const beforeLines = computed(() => conflict.value.before.trimEnd().split('\n').slice(-2).join('\n').replace(/^\r?\n/, ''))
const afterLines = computed(() => props.after.replace(/^(?:\r?\n)+/, '').split('\n').slice(0, 2).join('\n'))
</script>

<template>
  <div class="space-y-5">
    <div class="grid overflow-hidden rounded-lg border sm:grid-cols-2">
      <section
        v-for="version in versions"
        :key="version.side"
        class="flex min-w-0 flex-col gap-3 p-4 even:border-t sm:even:border-t-0 sm:even:border-l"
        :class="conflict.choice === version.side || conflict.choice === 'both' ? 'bg-primary/5' : 'bg-background'"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <h4 class="flex items-center gap-1.5 text-sm font-semibold wrap-anywhere">
              <GitBranch class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              {{ version.branch }}
            </h4>
            <p class="mt-1 text-xs text-muted-foreground tabular-nums">
              {{ version.line }}
            </p>
          </div>
          <Button
            size="sm"
            :variant="conflict.choice === version.side ? 'secondary' : 'outline'"
            :aria-pressed="conflict.choice === version.side"
            @click="choose(version.side)"
          >
            <Check v-if="conflict.choice === version.side" class="size-4 text-primary" aria-hidden="true" />
            {{ version.label }}
          </Button>
        </div>
        <p v-if="version.blank" class="text-sm text-muted-foreground italic">
          {{ version.deleted ? t('mr.branch.deleted') : t('mr.branch.blank') }}
        </p>
        <pre v-else class="font-mono text-sm leading-6 wrap-anywhere whitespace-pre-wrap">{{ version.span.before }}<mark
          class="rounded-xs text-foreground box-decoration-clone"
          :class="version.side === 'target' ? 'bg-panel-note/20' : 'bg-panel-important/20'"
        >{{ version.span.change }}</mark>{{ version.span.after }}</pre>
      </section>
    </div>

    <section class="space-y-2">
      <div class="flex flex-wrap items-center gap-2">
        <h4 class="mr-auto flex items-center gap-2 text-sm font-semibold">
          {{ t('mr.branch.result') }}
          <Check v-if="conflict.choice && !invalid" class="size-4 text-panel-tip-ink" :aria-label="t('mr.branch.resolved')" />
        </h4>
        <Button v-if="conflict.choice" variant="ghost" size="sm" @click="choose()">
          <RotateCcw class="size-3.5" aria-hidden="true" /> {{ t('mr.branch.reset') }}
        </Button>
        <Button
          v-if="conflict.custom !== undefined && conflict.choice !== 'custom'"
          variant="outline" size="sm" @click="choose('custom')"
        >
          {{ t('mr.branch.restoreEdit') }}
        </Button>
        <Button
          v-if="conflict.target && conflict.source"
          variant="outline" size="sm" :aria-pressed="conflict.choice === 'both'"
          @click="choose('both')"
        >
          <Check v-if="conflict.choice === 'both'" class="size-4 text-primary" aria-hidden="true" />
          <ListPlus v-else class="size-4" aria-hidden="true" />
          {{ t('mr.branch.both') }}
        </Button>
      </div>
      <div class="rounded-lg border bg-muted/40">
        <pre v-if="beforeLines" class="line-clamp-3 px-3 py-2 font-mono text-sm leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground">{{ beforeLines }}</pre>
        <Textarea
          :model-value="selected"
          :aria-label="t('mr.branch.result')"
          :aria-invalid="invalid"
          :placeholder="conflict.choice ? t('mr.branch.deleted') : t('mr.branch.placeholder')"
          spellcheck="false"
          class="min-h-24 resize-y bg-card font-mono leading-6 shadow-none dark:bg-card"
          @update:model-value="edit"
        />
        <pre v-if="afterLines" class="line-clamp-3 px-3 py-2 font-mono text-sm leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground">{{ afterLines }}</pre>
      </div>
      <p v-if="invalid" role="alert" class="text-sm text-destructive">{{ t('mr.branch.removeMarkers') }}</p>
    </section>
  </div>
</template>
