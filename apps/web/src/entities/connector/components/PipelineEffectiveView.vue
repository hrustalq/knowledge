<script setup lang="ts">
/**
 * What the next run will execute (#1737, docs/features/91 § Connector page):
 * the connector's pipeline narrowed by `.knowledge/pipeline.yml`, what the
 * file removed or refused, and every stable warning code the editor localizes.
 *
 * Read-only on purpose. The file is the repository's half of the decision and
 * this panel is where its effect is visible; the warnings are codes from the
 * contract, never English prose, so both languages read the same answer.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  PIPELINE_CONFIG_PATH,
  type ConnectorPipelineEffectiveResponse,
  type ConnectorPipelineWarning,
  type ConnectorPipelineWarningCode,
} from '@knowledge/contracts'
import { Badge } from '@knowledge/ui/badge'

/** The component's props: the effective-view answer, as the API returns it. */
const props = defineProps<{ response: ConnectorPipelineEffectiveResponse }>()
const { t } = useI18n()

/**
 * Code → the catalogue key. Literal keys on purpose: the i18n catalogue check
 * proves every message is reachable from source by its text.
 */
const WARNING_KEY: Record<ConnectorPipelineWarningCode, string> = {
  'unknown-id': 'connectors.pipeline.warnings.unknownId',
  'not-selected': 'connectors.pipeline.warnings.notSelected',
  'plugin-not-allowed': 'connectors.pipeline.warnings.pluginNotAllowed',
  'built-in-version': 'connectors.pipeline.warnings.builtInVersion',
  'plugin-version': 'connectors.pipeline.warnings.pluginVersion',
  'plugin-version-locked': 'connectors.pipeline.warnings.pluginVersionLocked',
  duplicate: 'connectors.pipeline.warnings.duplicate',
  'required-omitted': 'connectors.pipeline.warnings.requiredOmitted',
  'plugin-not-approved': 'connectors.pipeline.warnings.pluginNotApproved',
}

const SLOTS: readonly { key: 'parsers' | 'builders'; title: string }[] = [
  { key: 'parsers', title: 'connectors.pipeline.parsersTitle' },
  { key: 'builders', title: 'connectors.pipeline.buildersTitle' },
]

function slotName(slot: 'parsers' | 'builders'): string {
  return slot === 'parsers' ? t('connectors.pipeline.slotParsers') : t('connectors.pipeline.slotBuilders')
}

function warningText(warning: ConnectorPipelineWarning): string {
  return t(WARNING_KEY[warning.code], { id: warning.id, slot: slotName(warning.slot) })
}

function configEntries(config: Record<string, unknown>): [string, string][] {
  return Object.entries(config).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
}

const disabled = computed<string[]>(() => {
  const steering = props.response.repoSteering
  if (!steering) return []
  return [...steering.disabledParsers, ...steering.disabledBuilders]
})

type Selection = { id: string; version: number | string; config: Record<string, unknown> }

function selections(slot: 'parsers' | 'builders'): Selection[] {
  return slot === 'parsers' ? props.response.effective.parsers : props.response.effective.builders
}
</script>

<template>
  <section class="space-y-3">
    <header>
      <h2 class="text-sm font-medium">{{ t('connectors.pipeline.effective.title') }}</h2>
      <p class="text-muted-foreground mt-0.5 text-xs">{{ t('connectors.pipeline.effective.hint') }}</p>
    </header>
    <div v-if="response.error" class="rounded-md border kn-callout-warning px-3 py-2 text-sm" role="status">
      {{ t('connectors.pipeline.effective.archiveUnavailable') }}
      <span class="text-muted-foreground mt-0.5 block text-xs">{{ response.error.message }}</span>
    </div>
    <div class="grid gap-4 lg:grid-cols-2">
      <div v-for="entry in SLOTS" :key="entry.key" class="rounded-lg border p-3">
        <h3 class="text-xs font-medium">{{ t(entry.title) }}</h3>
        <ul class="mt-2 space-y-2">
          <li v-for="selection in selections(entry.key)" :key="selection.id" class="text-sm">
            <span class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ selection.id }}</span>
              <Badge variant="outline">{{ t('connectors.pipeline.version', { version: selection.version }) }}</Badge>
            </span>
            <span
              v-if="configEntries(selection.config).length"
              class="text-muted-foreground mt-0.5 block font-mono text-caption break-words"
            >
              {{ configEntries(selection.config).map(([key, value]) => `${key}: ${value}`).join(' · ') }}
            </span>
          </li>
        </ul>
      </div>
    </div>
    <div class="space-y-2 rounded-lg border p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-xs font-medium">{{ t('connectors.pipeline.repoFile.title') }}</h3>
        <code class="font-mono text-caption">{{ PIPELINE_CONFIG_PATH }}</code>
      </div>
      <template v-if="response.repoSteering">
        <p class="text-muted-foreground text-xs">
          {{
            response.repoSteering.present
              ? t('connectors.pipeline.repoFile.present', { hash: response.repoSteering.hash })
              : t('connectors.pipeline.repoFile.absent')
          }}
        </p>
        <ul v-if="response.repoSteering.errors.length" class="text-destructive space-y-0.5 text-xs" role="alert">
          <li v-for="(line, index) in response.repoSteering.errors" :key="index">{{ line }}</li>
        </ul>
        <p v-if="disabled.length" class="text-muted-foreground text-xs">
          {{ t('connectors.pipeline.repoFile.disabled', { ids: disabled.join(', ') }) }}
        </p>
        <ul v-if="response.repoSteering.refused.length" class="space-y-0.5 text-xs">
          <li v-for="(warning, index) in response.repoSteering.refused" :key="`${warning.code}:${warning.id}:${index}`">
            {{ warningText(warning) }}
          </li>
        </ul>
      </template>
      <p v-else class="text-muted-foreground text-xs">{{ t('connectors.pipeline.effective.archiveUnavailable') }}</p>
    </div>
    <div v-if="response.warnings.length" class="space-y-1 rounded-md border kn-callout-warning p-3">
      <h3 class="text-xs font-medium">{{ t('connectors.pipeline.warningsTitle') }}</h3>
      <ul class="text-panel-warning-ink space-y-0.5 text-xs">
        <li v-for="(warning, index) in response.warnings" :key="`${warning.code}:${warning.slot}:${warning.id}:${index}`">
          {{ warningText(warning) }}
        </li>
      </ul>
    </div>
  </section>
</template>
