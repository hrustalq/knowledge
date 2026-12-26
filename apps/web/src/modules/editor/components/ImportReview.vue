<script setup lang="ts">
/**
 * Read what came out, fix it, then commit it.
 *
 * This is deliberately the *same shell* as `/documents/:id/edit`: the title in
 * the editor's own lede slot, the prose column owning the scroll, a rail down
 * the side. The whole reason this refactor exists is that the import path and
 * the authoring path had drifted into two different products — so correcting a
 * heading the PDF parser guessed wrong is the same gesture here as it will be
 * on the page tomorrow, in the same component, at the same measure.
 *
 * The rail carries everything that is true of the *parse* rather than of the
 * document: where the text came from, what the parser found, and what it could
 * not carry. That last one is the important one — an import that quietly loses
 * half a document and says nothing is the failure this flow exists to prevent —
 * so the losses sit beside the text, legible while you read it, rather than in
 * a toast that has already gone.
 *
 * It also offers a page template (issue #69). An imported document says what it
 * says, so the template does not restructure it: its tags and relations are
 * merged in on submit, and its category becomes the default filing.
 */
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { AlertTriangle, ChevronDown, FolderTree, LayoutTemplate, ScanText } from 'lucide-vue-next'
import type { ImportJobInfo, ImportMeta } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Collapse } from '@knowledge/ui/collapse'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { RichEditor } from '@/entities/rich-editor'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { useTemplatesStore } from '@/entities/template'
import { PARSER_ICONS } from '../model/formats'
import { formatBytes } from '@/shared/utils/format'

const { t } = useI18n()

const props = defineProps<{
  job: ImportJobInfo
  meta: ImportMeta
  warnings: string[]
  projectId: string
  category: string
  parentId: string
}>()

const emit = defineEmits<{ back: []; ready: [markdown: string] }>()

const title = defineModel<string>('title', { required: true })
const markdown = defineModel<string>('markdown', { required: true })
/** `''` for none — a Select item cannot carry an empty value, hence `NO_TEMPLATE`. */
const templateRef = defineModel<string>('templateRef', { default: '' })

const editorRef = ref<InstanceType<typeof RichEditor> | null>(null)
const warningsOpen = ref(false)

const projects = useProjectsStore()
const documents = useDocumentsStore()
const templates = useTemplatesStore()
onMounted(() => void templates.ensureLoaded())

const NO_TEMPLATE = '__none__'
const templateValue = computed({
  get: () => templateRef.value || NO_TEMPLATE,
  set: (value: string) => (templateRef.value = value === NO_TEMPLATE ? '' : value),
})

const ParserIcon = computed(() => (props.job.parser ? PARSER_ICONS[props.job.parser] : ScanText))

/** Only the counts this parser actually produced — no zeroed placeholders. */
const found = computed(() => {
  const m = props.meta
  const parts: string[] = []
  if (m.pages) parts.push(`${m.pages} ${m.pages === 1 ? 'page' : 'pages'}`)
  if (m.slides) parts.push(`${m.slides} ${m.slides === 1 ? 'slide' : 'slides'}`)
  if (m.sections) parts.push(`${m.sections} ${m.sections === 1 ? 'section' : 'sections'}`)
  if (m.words) parts.push(t('import.words', { n: m.words }, m.words))
  if (m.images) parts.push(`${m.images} ${m.images === 1 ? 'image' : 'images'}`)
  return parts
})

const destination = computed(() => {
  const project = projects.items.find((p) => p.projectId === props.projectId)?.name ?? t('import.project')
  const parent = props.parentId
    ? documents.items.find((d) => d.documentId === props.parentId)?.title
    : null
  return [project, parent, props.category].filter(Boolean) as string[]
})

/**
 * Never submit stale text: the editor debounces, so the page flushes through
 * here before it reads the markdown.
 */
function flush(): string {
  // The v-model prop reflects this emission only on the next render.
  return editorRef.value?.flush() ?? markdown.value
}
defineExpose({ flush })

const mentionablePages = computed(() =>
  documents.items.map((d) => ({ documentId: d.documentId, title: d.title, category: d.category })),
)

const empty = computed(() => markdown.value.trim().length === 0)
</script>

<template>
  <div class="kn-page-body">
    <!-- The same main column the editor page uses: RichEditor fills it, and its
         own surface is what scrolls. -->
    <div class="kn-page-main">
      <RichEditor ref="editorRef" v-model="markdown" :pages="mentionablePages" @ready="emit('ready', flush())">
        <template #lede>
          <textarea
            v-model="title"
            class="kn-title-input"
            rows="1"
            :placeholder="t('import.pageTitle')"
            :aria-label="t('import.pageTitle')"
            spellcheck="false"
            @keydown.enter.prevent="editorRef?.focus()"
          />
          <p v-if="empty" class="mt-2 text-sm text-muted-foreground">
            {{ t('import.parserFoundNoText') }}
          </p>
        </template>
      </RichEditor>
    </div>

    <aside class="kn-import-rail">
      <!-- Provenance: what this was, and what the parser made of it. -->
      <section class="space-y-3 border-b p-4">
        <h2 class="text-sm font-semibold">{{ t('import.importedFrom') }}</h2>
        <div class="flex items-start gap-3">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-primary">
            <component :is="ParserIcon" class="size-4" aria-hidden="true" />
          </span>
          <div class="min-w-0 text-sm">
            <p class="truncate font-medium" :title="job.sourceFilename">{{ job.sourceFilename }}</p>
            <p class="text-muted-foreground">{{ formatBytes(job.sizeBytes) }}</p>
          </div>
        </div>
        <p v-if="found.length" class="text-sm text-muted-foreground">{{ found.join(' · ') }}</p>
        <p class="text-xs text-muted-foreground">{{ t('import.originalStaysAttached') }}</p>
      </section>

      <!-- What the parse could not carry. Never swallowed. -->
      <section
        v-if="warnings.length"
        class="border-b kn-callout-warning p-4 text-sm"
      >
        <p class="flex items-center gap-2 font-medium text-panel-warning-ink">
          <AlertTriangle class="size-4 shrink-0" aria-hidden="true" />
          {{ t('import.thingsToCheck', { n: warnings.length }, warnings.length) }}
        </p>
        <ul class="mt-2 space-y-1.5 text-panel-warning-ink">
          <li v-for="w in warnings.slice(0, 2)" :key="w" class="flex gap-2">
            <span class="mt-2 size-1 shrink-0 rounded-full bg-current opacity-60" aria-hidden="true" />
            <span>{{ w }}</span>
          </li>
        </ul>
        <!-- The rest expand rather than appear: a list that jumps to full
             height makes you re-find the line you were reading. This is where
             that idiom was first written; it now lives in ui/collapse so every
             disclosure in the app opens the same way. -->
        <Collapse :open="warningsOpen" :unmount="false">
          <ul class="space-y-1.5 text-panel-warning-ink">
            <li v-for="w in warnings.slice(2)" :key="w" class="flex gap-2 pt-1.5">
              <span class="mt-2 size-1 shrink-0 rounded-full bg-current opacity-60" aria-hidden="true" />
              <span>{{ w }}</span>
            </li>
          </ul>
        </Collapse>
        <button
          v-if="warnings.length > 2"
          type="button"
          class="mt-2 flex items-center gap-1 text-xs font-medium text-panel-warning-ink underline-offset-4 hover:underline"
          @click="warningsOpen = !warningsOpen"
        >
          {{ warningsOpen ? t('editor.showFewer') : t('editor.showAll', { n: warnings.length }) }}
          <ChevronDown class="size-3 transition-transform duration-150" :class="warningsOpen && 'rotate-180'" />
        </button>
      </section>

      <section class="space-y-3 p-4">
        <h2 class="text-sm font-semibold">{{ t('import.whereItGoes') }}</h2>
        <p class="flex items-start gap-2 text-sm text-muted-foreground">
          <FolderTree class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{{ destination.join(' › ') }}</span>
        </p>
        <Button variant="outline" size="sm" @click="emit('back')">{{ t('import.changeDestination') }}</Button>
      </section>

      <section class="space-y-3 border-t p-4">
        <h2 class="flex items-center gap-2 text-sm font-semibold">
          <LayoutTemplate class="size-4 text-muted-foreground" aria-hidden="true" />
          {{ t('import.template') }}
        </h2>
        <Select v-model="templateValue">
          <SelectTrigger class="w-full" :aria-label="t('import.template')"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem :value="NO_TEMPLATE">{{ t('import.noTemplate') }}</SelectItem>
            <SelectItem v-for="tpl in templates.offered" :key="tpl.ref" :value="tpl.ref">
              {{ `${tpl.icon ?? ''} ${tpl.name}`.trim() }}
            </SelectItem>
          </SelectContent>
        </Select>
        <p class="text-xs text-muted-foreground">{{ t('import.templateHint') }}</p>
      </section>
    </aside>
  </div>
</template>

<style scoped>
/*
 * A wider measure than the editor page's.
 *
 * `--kn-measure` is 46rem globally, which is the right reading width for
 * *writing* a page from scratch. Reviewing an import is a different job: you
 * are checking a parse against a document you already know, scanning tables and
 * headings rather than composing sentences, and the rail already takes 24–28rem
 * of the width. At 46rem the prose sat in the middle of the column with a third
 * of it empty on either side. The property inherits, so setting it here reaches
 * `.kn-prose` inside RichEditor without touching any other surface.
 */
.kn-page-main {
  --kn-measure: 58rem;
}

/* The editor's authoring padding assumes a narrow column; with a wide measure
   the horizontal part is just extra gutter on top of the centring. */
.kn-page-main :deep(.kn-editor-content) {
  padding-inline: 2rem;
}

@media (max-width: 1023px) {
  .kn-page-body {
    flex-direction: column;
    overflow-y: auto;
  }
}

/* Matches the editor page's assistant rail and the detail page's rail scale. */
.kn-import-rail {
  display: flex;
  flex: none;
  flex-direction: column;
  width: 24rem;
  min-height: 0;
  overflow-y: auto;
  border-left: 1px solid var(--border);
  background: var(--background);
}

@media (min-width: 1280px) {
  .kn-import-rail {
    width: 28rem;
  }
}

/*
 * Below the editor's own breakpoint a rail would leave the prose column
 * unusably narrow, so it goes under the text instead of beside it — and the
 * body stacks rather than splits.
 */
@media (max-width: 1023px) {
  .kn-import-rail {
    width: 100%;
    overflow-y: visible;
    border-top: 1px solid var(--border);
    border-left: none;
  }
}

</style>
