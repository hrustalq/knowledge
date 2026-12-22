<script setup lang="ts">
/**
 * An operation's request (#78): its code samples, and the try-it console that
 * edits them. One draft feeds both, so the sample on screen is the request the
 * console sends — less the credentials, which a sample never carries.
 *
 * The console mounts only when asked for, and opens above the samples in
 * place (Collapse). The draft survives closing and reopening the console
 * while the same operation and revision stay selected.
 */
import { computed, reactive, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { Play, X } from 'lucide-vue-next'
import {
  apiServerOptions,
  codeSamplesFor,
  sampleRequestFor,
  type ApiOperationInfo,
  type SampleInputs,
} from '@knowledge/contracts'
import type { OperationView } from '@/entities/api-operation/model/api-spec'
import { Button } from '@knowledge/ui/button'
import { Collapse } from '@knowledge/ui/collapse'
import ApiCodeSamples from './ApiCodeSamples.vue'
import ApiTryConsole from './ApiTryConsole.vue'
import { useTryEnv, type TryDraft } from '../model/use-try-env'

const props = defineProps<{
  document: Record<string, unknown>
  operation: ApiOperationInfo
  view: OperationView
  workspaceId: string
}>()
const { t } = useI18n()
const uid = useId()

const env = useTryEnv()
const servers = computed(() => apiServerOptions(props.document))
const serverUrl = computed(() => servers.value.find((s) => s.url === env.serverUrl)?.url ?? servers.value[0]?.url ?? null)

/** The spec's own examples for what is required; never a value invented from a type. */
function initialDraft(): TryDraft {
  const pick = (where: string, all: boolean) =>
    Object.fromEntries(
      props.view.parameters
        .filter((p) => p.in === where && (all || p.required) && !p.credential)
        .map((p) => [p.name, p.example ?? '']),
    )
  const sample = sampleRequestFor(props.document, props.operation)
  return {
    path: pick('path', true),
    query: pick('query', false),
    headers: pick('header', false),
    body: sample?.body?.text ?? null,
    contentType: sample?.body?.contentType ?? null,
  }
}
const example = initialDraft()
const draft = reactive<TryDraft>({ ...example, path: { ...example.path }, query: { ...example.query }, headers: { ...example.headers } })

const filled = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== ''))
// A required credential parameter would otherwise fall back to its example.
// Only the send path receives the values entered in the console.
const placeholders = (where: string) => Object.fromEntries(
  props.view.parameters.filter(p => p.in === where && p.credential && p.required).map(p => [p.name, '<credential>']),
)
const masked = { query: placeholders('query'), headers: placeholders('header') }
function inputs(credentials: Pick<TryDraft, 'query' | 'headers'>): SampleInputs {
  return {
    serverUrl: serverUrl.value,
    path: filled(draft.path),
    query: filled({ ...draft.query, ...credentials.query }),
    headers: filled({ ...draft.headers, ...credentials.headers }),
    body: draft.body,
    contentType: draft.contentType,
  }
}
const request = computed(() => sampleRequestFor(props.document, props.operation, inputs(env)))
const samples = computed(() => codeSamplesFor(props.document, props.operation, inputs(masked)))

const open = ref(false)
</script>

<template>
  <section v-if="request">
    <h4 class="kn-op-section-title">
      {{ t('apiSamples.title') }}
      <Button
        :variant="open ? 'secondary' : 'outline'"
        size="sm"
        class="ml-auto h-7 font-sans text-ui"
        :aria-expanded="open"
        :aria-controls="`${uid}-console`"
        @click="open = !open"
      >
        <X v-if="open" />
        <Play v-else />
        {{ open ? t('apiTry.close') : t('apiTry.open') }}
      </Button>
    </h4>
    <div class="kn-op-pad space-y-5">
      <Collapse :open="open">
        <div :id="`${uid}-console`" class="pb-1">
          <ApiTryConsole
            :document="document"
            :operation="operation"
            :view="view"
            :draft="draft"
            :example-body="example.body"
            :env="env"
            :request="request"
            :server-url="serverUrl"
            :workspace-id="workspaceId"
          />
        </div>
      </Collapse>
      <ApiCodeSamples :samples="samples" />
    </div>
  </section>
</template>
