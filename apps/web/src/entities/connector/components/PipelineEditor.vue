<script setup lang="ts">
/**
 * The connector pipeline editor (#1737, docs/features/91 § Connector page):
 * the catalogue's built-in parsers and builders plus the workspace's approved
 * plugins as one form.
 *
 * The form holds a draft and the contract validator (`validateConnectorPipeline`)
 * decides whether it may be saved, so an unknown built-in version is refused
 * before the request leaves, and the stable reason maps back to the row it
 * names (an inline error) or to the form when no row owns it. The draft is
 * rebuilt from `pipeline` whenever the server answer moves, which is also what
 * makes "open → save unchanged → the same document" hold.
 *
 * It takes the pipeline, the registry list and a `disabled` flag as props, so
 * the scope template mode (7.5) renders this same form against a scope's
 * pipeline instead of a connector's — `template` swaps the hints and the save
 * label to speak of the children a scope creates.
 */
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Loader2 } from 'lucide-vue-next'
import {
  CONNECTOR_BUILDERS,
  CONNECTOR_PARSERS,
  type ConnectorConfigField,
  type ConnectorPipeline,
  type ConnectorPluginSummary,
} from '@knowledge/contracts'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import {
  draftFromPipeline,
  newestApprovedVersion,
  pipelineError,
  pluginFitsSlot,
  validateDraft,
  type PipelineDraft,
  type PipelineError,
  type PipelineSelection,
  type PipelineSlot,
} from '../model/pipeline-editor'

const props = defineProps<{
  pipeline: ConnectorPipeline
  /** The workspace's approved and disabled plugins — the registry list as the API answers it. */
  plugins: readonly ConnectorPluginSummary[]
  disabled?: boolean
  saving?: boolean
  /** Scope template (7.5): the hints and save label speak of children, not this connector's run. */
  template?: boolean
}>()
const emit = defineEmits<{ save: [ConnectorPipeline] }>()
const { t } = useI18n()

/**
 * The reason leaf → the catalogue key. Literal keys on purpose: the i18n
 * catalogue check proves every message is reachable from source by its text.
 */
const ERROR_KEY: Record<string, string> = {
  notObject: 'connectors.pipeline.errors.notObject',
  unknownKey: 'connectors.pipeline.errors.unknownKey',
  version: 'connectors.pipeline.errors.version',
  empty: 'connectors.pipeline.errors.empty',
  invalidParser: 'connectors.pipeline.errors.invalidParser',
  invalidConfig: 'connectors.pipeline.errors.invalidConfig',
  unknownParser: 'connectors.pipeline.errors.unknownParser',
  unknownVersion: 'connectors.pipeline.errors.unknownVersion',
  pluginVersion: 'connectors.pipeline.errors.pluginVersion',
  duplicate: 'connectors.pipeline.errors.duplicate',
  missingRequired: 'connectors.pipeline.errors.missingRequired',
  buildersNotArray: 'connectors.pipeline.errors.buildersNotArray',
  invalidBuilder: 'connectors.pipeline.errors.invalidBuilder',
  unknownBuilder: 'connectors.pipeline.errors.unknownBuilder',
  unknownBuilderVersion: 'connectors.pipeline.errors.unknownBuilderVersion',
  unknown: 'connectors.pipeline.errors.unknown',
}

const SLOTS = computed<readonly { slot: PipelineSlot; title: string; hint: string }[]>(() => [
  {
    slot: 'parsers',
    title: 'connectors.pipeline.parsersTitle',
    hint: props.template ? 'connectors.pipeline.parsersHintTemplate' : 'connectors.pipeline.parsersHint',
  },
  {
    slot: 'builders',
    title: 'connectors.pipeline.buildersTitle',
    hint: props.template ? 'connectors.pipeline.buildersHintTemplate' : 'connectors.pipeline.buildersHint',
  },
])

const draft = reactive<PipelineDraft>(draftFromPipeline(props.pipeline))
const error = ref<PipelineError | null>(null)
watch(
  () => props.pipeline,
  (pipeline) => {
    draft.parsers = draftFromPipeline(pipeline).parsers
    draft.builders = draftFromPipeline(pipeline).builders
    error.value = null
  },
)

/** One row of the form: a catalogue built-in, a selected plugin, or both shapes unified. */
interface EditorRow {
  id: string
  label: string
  version: number | string
  description: string
  required: boolean
  selected: boolean
  /** The draft selection behind a selected row; null while a built-in is off. */
  selection: PipelineSelection | null
  configFields: readonly ConnectorConfigField[]
  /** Catalogue version for a built-in (toggling uses it), null for a plugin. */
  builtInVersion: number | null
  /** A newer approved version of a selected plugin, when the registry has one. */
  update: string | null
}

function builtInRows(slot: PipelineSlot): EditorRow[] {
  const catalogue = slot === 'parsers' ? CONNECTOR_PARSERS : CONNECTOR_BUILDERS
  return catalogue.map((info) => {
    const selection = draft[slot].find((s) => s.id === info.id) ?? null
    return {
      id: info.id,
      label: info.label,
      version: selection?.version ?? info.version,
      description: info.description,
      required: 'required' in info ? info.required : false,
      selected: selection !== null,
      selection,
      configFields: info.configFields,
      builtInVersion: info.version,
      update: null,
    }
  })
}

function pluginRows(slot: PipelineSlot): EditorRow[] {
  const builtIn = new Set<string>((slot === 'parsers' ? CONNECTOR_PARSERS : CONNECTOR_BUILDERS).map((info) => info.id))
  return draft[slot]
    .filter((selection) => !builtIn.has(selection.id))
    .map((selection) => {
      const row = props.plugins.find(
        (plugin) => plugin.pluginId === selection.id && plugin.version === String(selection.version),
      )
      return {
        id: selection.id,
        label: selection.id,
        version: selection.version,
        description: row?.manifest.description ?? '',
        required: false,
        selected: true,
        selection,
        configFields: row?.manifest.config ?? [],
        builtInVersion: null,
        update: newestApprovedVersion(props.plugins, selection.id, String(selection.version)),
      }
    })
}

const rowsBySlot = computed<Record<PipelineSlot, EditorRow[]>>(() => ({
  parsers: [...builtInRows('parsers'), ...pluginRows('parsers')],
  builders: [...builtInRows('builders'), ...pluginRows('builders')],
}))

/** The approved plugins this slot may add and does not already carry. */
function pluginOptions(slot: PipelineSlot): ConnectorPluginSummary[] {
  return props.plugins.filter(
    (plugin) => pluginFitsSlot(plugin, slot) && !draft[slot].some((s) => s.id === plugin.pluginId),
  )
}
const options = computed<Record<PipelineSlot, ConnectorPluginSummary[]>>(() => ({
  parsers: pluginOptions('parsers'),
  builders: pluginOptions('builders'),
}))
/** The Select cannot hold null: the picked registry row's uuid, cleared after each add. */
const pick = reactive<Record<PipelineSlot, string>>({ parsers: '', builders: '' })

function toggle(row: EditorRow, slot: PipelineSlot, on: boolean) {
  error.value = null
  if (row.builtInVersion !== null) {
    if (on) {
      if (!draft[slot].some((s) => s.id === row.id)) {
        draft[slot].push({ id: row.id, version: row.builtInVersion, config: {} })
      }
    } else {
      draft[slot] = draft[slot].filter((s) => s.id !== row.id)
    }
    return
  }
  if (!on) draft[slot] = draft[slot].filter((s) => s.id !== row.id)
}

function addPlugin(slot: PipelineSlot, registryId: string) {
  const row = props.plugins.find((plugin) => plugin.id === registryId)
  pick[slot] = ''
  if (!row) return
  draft[slot].push({ id: row.pluginId, version: row.version, config: {} })
  error.value = null
}

function applyUpdate(row: EditorRow) {
  if (!row.selection || row.update === null) return
  row.selection.version = row.update
  error.value = null
}

function fieldId(slot: PipelineSlot, row: EditorRow, key: string): string {
  return `pipeline-${slot}-${row.id}-${key}`
}

function fieldValue(row: EditorRow, key: string): string {
  const value = row.selection?.config[key]
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function setField(row: EditorRow, key: string, value: string) {
  if (!row.selection) return
  if (value === '') delete row.selection.config[key]
  else row.selection.config[key] = value
  error.value = null
}

const formError = computed(() => {
  const e = error.value
  if (!e || (e.slot !== null && e.id !== null)) return null
  return t(ERROR_KEY[e.key] ?? 'connectors.pipeline.errors.unknown', e.params)
})

function rowError(slot: PipelineSlot, id: string): string | null {
  const e = error.value
  if (!e || e.slot !== slot || e.id !== id) return null
  return t(ERROR_KEY[e.key] ?? 'connectors.pipeline.errors.unknown', e.params)
}

function save() {
  const result = validateDraft(draft)
  if (!result.ok) {
    error.value = pipelineError(result.reason)
    return
  }
  error.value = null
  emit('save', result.pipeline)
}

/** Two literal keys so the catalogue check resolves both. */
const saveLabel = computed(() =>
  props.template ? t('connectors.pipeline.saveTemplate') : t('connectors.pipeline.save'),
)
</script>

<template>
  <form class="space-y-6" @submit.prevent="save">
    <section v-for="entry in SLOTS" :key="entry.slot" class="space-y-3">
      <header>
        <h2 class="text-sm font-medium">{{ t(entry.title) }}</h2>
        <p class="text-muted-foreground mt-0.5 text-xs">{{ t(entry.hint) }}</p>
      </header>
      <ul class="divide-y rounded-lg border">
        <li v-for="row in rowsBySlot[entry.slot]" :key="row.id" class="space-y-2 p-3">
          <div class="flex items-start gap-2.5">
            <Checkbox
              :model-value="row.selected"
              :disabled="disabled || row.required"
              :aria-label="row.label"
              @update:model-value="(value) => toggle(row, entry.slot, Boolean(value))"
            />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium">{{ row.label }}</span>
                <Badge variant="outline">{{ t('connectors.pipeline.version', { version: row.version }) }}</Badge>
                <Badge v-if="row.required" variant="outline">{{ t('connectors.pipeline.required') }}</Badge>
                <Badge v-if="row.builtInVersion === null" variant="outline">{{ t('connectors.pipeline.pluginBadge') }}</Badge>
              </div>
              <p v-if="row.description" class="text-muted-foreground mt-0.5 text-xs">{{ row.description }}</p>
              <p v-if="row.builtInVersion !== null" class="text-muted-foreground mt-0.5 font-mono text-caption break-words">{{ row.id }}</p>
              <p v-if="row.update !== null" class="mt-1 text-xs">
                <button
                  type="button"
                  class="text-primary rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  @click="applyUpdate(row)"
                >
                  {{ t('connectors.pipeline.updateAvailable', { version: row.update }) }}
                </button>
              </p>
            </div>
          </div>
          <fieldset
            v-if="row.selection && row.configFields.length"
            class="ms-6 grid gap-3 sm:grid-cols-2"
            :disabled="disabled"
          >
            <legend class="sr-only">{{ t('connectors.pipeline.configLegend', { id: row.id }) }}</legend>
            <div v-for="field in row.configFields" :key="field.key" class="block space-y-1">
              <label :for="fieldId(entry.slot, row, field.key)" class="text-sm font-medium">
                {{ field.label }}<span v-if="field.required" class="text-destructive" aria-hidden="true"> *</span>
              </label>
              <Select
                v-if="field.kind === 'select'"
                :model-value="fieldValue(row, field.key)"
                :disabled="disabled"
                @update:model-value="(value) => setField(row, field.key, String(value ?? ''))"
              >
                <SelectTrigger
                  :id="fieldId(entry.slot, row, field.key)"
                  class="w-full"
                  :aria-label="field.label"
                  :disabled="disabled"
                >
                  <SelectValue :placeholder="field.placeholder ?? field.label" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="option in field.options ?? []" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </SelectItem>
                </SelectContent>
              </Select>
              <Input
                v-else
                :id="fieldId(entry.slot, row, field.key)"
                :model-value="fieldValue(row, field.key)"
                :placeholder="field.placeholder"
                :disabled="disabled"
                @update:model-value="(value) => setField(row, field.key, String(value ?? ''))"
              />
              <span v-if="field.help" class="text-muted-foreground block text-caption">{{ field.help }}</span>
            </div>
          </fieldset>
          <p v-if="rowError(entry.slot, row.id)" class="text-destructive ms-6 text-xs" role="alert">
            {{ rowError(entry.slot, row.id) }}
          </p>
        </li>
      </ul>
      <div v-if="!disabled && options[entry.slot].length" class="max-w-sm">
        <Select :model-value="pick[entry.slot]" @update:model-value="(value) => addPlugin(entry.slot, String(value ?? ''))">
          <SelectTrigger class="w-full" :aria-label="t('connectors.pipeline.addPlugin')">
            <SelectValue :placeholder="t('connectors.pipeline.addPlugin')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="plugin in options[entry.slot]" :key="plugin.id" :value="plugin.id">
              {{ plugin.pluginId }}@{{ plugin.version }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
    </section>
    <div class="flex flex-wrap items-center justify-end gap-3">
      <p v-if="formError" class="text-destructive text-xs" role="alert">{{ formError }}</p>
      <Button type="submit" size="sm" :disabled="disabled || saving">
        <Loader2 v-if="saving" class="size-3.5 animate-spin" aria-hidden="true" />
        {{ saveLabel }}
      </Button>
    </div>
  </form>
</template>
