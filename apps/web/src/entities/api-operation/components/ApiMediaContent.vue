<script setup lang="ts">
/**
 * One body of an operation (#78) — a request body, a response, a message
 * payload — as Swagger draws it: an Example tab and a Schema tab over the same
 * media type. Several media types share one strip, with the type picked beside
 * it.
 *
 * Requests show only declared examples. Other bodies label the fallback
 * generated from the schema by the same helper as the code samples.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { exampleForSchema } from '@knowledge/contracts'
import { schemaTree, typeLabel, type ContentView } from '@/entities/api-operation/model/api-spec'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import ApiCode, { type ApiCodeLang } from './ApiCode.vue'
import ApiSchema from './ApiSchema.vue'
import ApiTabs from './ApiTabs.vue'

const props = defineProps<{ document: Record<string, unknown>; contents: ContentView[]; request?: boolean }>()
const { t } = useI18n()

const mediaType = ref(props.contents[0]?.mediaType ?? '')
const current = computed(() => props.contents.find((c) => c.mediaType === mediaType.value) ?? props.contents[0] ?? null)
const tree = computed(() => (current.value ? schemaTree(props.document, current.value.schema) : []))

const selectedExample = ref(0)
watch(mediaType, () => { selectedExample.value = 0 })
const example = computed(() => {
  const c = current.value
  if (!c) return null
  const own = c.examples[selectedExample.value]
  if (!own && props.request) return null
  const value = own ? own.value : exampleForSchema(props.document, c.schema)
  if (!own && value == null) return null
  const text = typeof value === 'string' && value !== '' ? value : JSON.stringify(value, null, 2)
  return { own, text }
})
const lang = computed<ApiCodeLang | null>(() => {
  const m = current.value?.mediaType ?? ''
  if (/json/iu.test(m)) return 'json'
  if (/xml|html/iu.test(m)) return 'xml'
  return null
})

const tabs = computed(() =>
  [
    example.value && { id: 'example', label: t('apiRef.tab.example') },
    (tree.value.length > 0 || (props.request && current.value?.schema !== undefined)) && { id: 'schema', label: t('apiRef.tab.schema') },
  ].filter((x): x is { id: string; label: string } => !!x),
)
const tab = ref<string>('example')
const shown = computed(() => (tabs.value.some((x) => x.id === tab.value) ? tab.value : (tabs.value[0]?.id ?? null)))
const strip = ref<InstanceType<typeof ApiTabs> | null>(null)
</script>

<template>
  <div v-if="current" class="min-w-0 space-y-2.5">
    <div class="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <ApiTabs
        v-if="tabs.length"
        ref="strip"
        :model-value="shown ?? ''"
        :tabs="tabs"
        :label="t('apiRef.tab.label')"
        size="sm"
        class="min-w-0 flex-auto"
        @update:model-value="(v) => (tab = v)"
      />
      <Select v-if="contents.length > 1" v-model="mediaType">
        <SelectTrigger class="h-7 w-auto max-w-full font-mono text-xs" :aria-label="t('apiTry.contentType')"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="c in contents" :key="c.mediaType" :value="c.mediaType" class="font-mono text-xs">{{ c.mediaType }}</SelectItem>
        </SelectContent>
      </Select>
      <code v-else-if="shown !== 'example'" class="wrap-anywhere pb-1.5 font-mono text-xs text-muted-foreground">{{ current.mediaType }}</code>
    </div>

    <div v-if="shown === 'example' && example" :id="strip?.panelId('example')" role="tabpanel" :aria-labelledby="strip?.tabId('example')" class="kn-fade-swap space-y-1.5">
      <Select v-if="current.examples.length > 1" v-model="selectedExample">
        <SelectTrigger class="h-7 w-auto max-w-full text-xs" :aria-label="t('apiRef.tab.example')"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="(item, i) in current.examples" :key="i" :value="i">{{ item.name }}</SelectItem>
        </SelectContent>
      </Select>
      <ApiCode :code="example.text" :lang="lang" :caption="current.mediaType" max-height="20rem" />
      <p v-if="!example.own" class="text-xs text-muted-foreground">{{ t('apiRef.generatedExample') }}</p>
    </div>
    <div v-else-if="shown === 'schema'" :id="strip?.panelId('schema')" role="tabpanel" :aria-labelledby="strip?.tabId('schema')" class="kn-fade-swap">
      <ApiSchema :key="current.mediaType" :document="document" :nodes="tree" :type="typeLabel(document, current.schema)" />
    </div>
    <p v-else class="text-sm text-muted-foreground">{{ t('apiRef.noSchema') }}</p>
  </div>
</template>
