<script setup lang="ts">
/**
 * The repository's pipeline plugin candidates (#1737, docs/features/91 §
 * Connector page): scan `.knowledge/plugins/` at the connector's indexed head
 * (read, never executed), then **Publish** one exact `id@version` into the
 * workspace registry.
 *
 * The scan route 404s while `CONNECTOR_PLUGIN_SCRIPTS` is off, and the flag is
 * off by default — a 404 hides the card rather than explaining a feature the
 * deployment does not have. Publishing invalidates the registry list, so the
 * editor's plugin select offers the new `id@version` at once.
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { Loader2 } from 'lucide-vue-next'
import type {
  ApproveConnectorPluginRequest,
  ConnectorPluginCandidate,
  ConnectorPluginCandidatesResponse,
  ConnectorPluginKind,
} from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { isApiRequestError } from '@/shared/api/http'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'

const props = defineProps<{ connectorId: string }>()
const { t } = useI18n()
const queryClient = useQueryClient()
const workspaceId = getWorkspaceId()

/** The plugin kind's catalogue key — literal keys, so the i18n check sees them. */
const KIND_KEY: Record<ConnectorPluginKind, string> = {
  parser: 'connectors.pipeline.pluginKind.parser',
  builder: 'connectors.pipeline.pluginKind.builder',
  both: 'connectors.pipeline.pluginKind.both',
}

const scan = ref<ConnectorPluginCandidatesResponse | null>(null)
const scanning = ref(false)
const publishing = ref<string | null>(null)
const failed = ref<string | null>(null)
/** True once the scan route answered 404 (`CONNECTOR_PLUGIN_SCRIPTS` off). */
const hidden = ref(false)

function candidateKey(candidate: ConnectorPluginCandidate): string {
  return `${candidate.pluginId}@${candidate.version ?? ''}`
}

function canPublish(candidate: ConnectorPluginCandidate): boolean {
  return (
    candidate.version !== null &&
    candidate.checksum !== null &&
    candidate.defect === null &&
    scan.value?.commit !== null &&
    scan.value?.commit !== undefined
  )
}

async function runScan() {
  if (scanning.value) return
  scanning.value = true
  failed.value = null
  try {
    scan.value = (await api.post('/v1/connectors/{id}/pipeline/plugin-candidates', {
      path: { id: props.connectorId },
    })) as ConnectorPluginCandidatesResponse
  } catch (e) {
    if (isApiRequestError(e) && e.status === 404) {
      hidden.value = true
      return
    }
    failed.value = errorMessage(e, t)
  } finally {
    scanning.value = false
  }
}

async function publish(candidate: ConnectorPluginCandidate) {
  const current = scan.value
  if (!current?.commit || !canPublish(candidate) || publishing.value !== null) return
  publishing.value = candidateKey(candidate)
  try {
    const body: ApproveConnectorPluginRequest = {
      workspaceId,
      connectorId: props.connectorId,
      pluginId: candidate.pluginId,
      version: candidate.version as string,
      commit: current.commit,
      checksum: candidate.checksum as string,
    }
    await api.post('/v1/connector-plugins', { body })
    candidate.approved = true
    toast.success(t('connectors.pipeline.candidates.published', { ref: candidateKey(candidate) }))
    void queryClient.invalidateQueries({ queryKey: ['/v1/connector-plugins'] })
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    publishing.value = null
  }
}
</script>

<template>
  <section v-if="!hidden" class="space-y-3">
    <header class="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h2 class="text-sm font-medium">{{ t('connectors.pipeline.candidates.title') }}</h2>
        <p class="text-muted-foreground mt-0.5 text-xs">{{ t('connectors.pipeline.candidates.hint') }}</p>
      </div>
      <Button size="sm" variant="outline" :disabled="scanning" @click="runScan">
        <Loader2 v-if="scanning" class="size-3.5 animate-spin" aria-hidden="true" />
        {{ t('connectors.pipeline.candidates.scan') }}
      </Button>
    </header>
    <p v-if="failed" class="text-destructive text-xs" role="alert">{{ failed }}</p>
    <template v-if="scan">
      <p class="text-muted-foreground text-xs break-words">
        {{
          scan.commit
            ? t('connectors.pipeline.candidates.source', { repo: scan.sourceRepo, commit: scan.commit.slice(0, 7) })
            : t('connectors.pipeline.candidates.notPulled', { repo: scan.sourceRepo })
        }}
      </p>
      <p v-if="!scan.candidates.length" class="text-muted-foreground text-sm">
        {{ t('connectors.pipeline.candidates.empty') }}
      </p>
      <ul v-else class="divide-y rounded-lg border">
        <li
          v-for="candidate in scan.candidates"
          :key="candidateKey(candidate)"
          class="flex flex-wrap items-start justify-between gap-3 p-3 text-sm"
        >
          <div class="min-w-0 space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ candidate.pluginId }}</span>
              <Badge variant="outline">
                {{ candidate.version ? t('connectors.pipeline.version', { version: candidate.version }) : t('connectors.pipeline.candidates.noVersion') }}
              </Badge>
              <Badge v-if="candidate.kind" variant="outline">{{ t(KIND_KEY[candidate.kind]) }}</Badge>
            </div>
            <p v-if="candidate.manifest?.description" class="text-muted-foreground text-xs break-words">
              {{ candidate.manifest.description }}
            </p>
            <p
              v-if="candidate.checksum"
              class="text-muted-foreground font-mono text-caption"
              :title="candidate.checksum"
            >
              {{ t('connectors.pipeline.candidates.checksum', { hash: candidate.checksum.slice(0, 12) }) }}
            </p>
            <p v-if="candidate.defect" class="text-destructive text-xs">
              {{ t('connectors.pipeline.candidates.defect', { reason: candidate.defect }) }}
            </p>
          </div>
          <Badge v-if="candidate.approved" variant="outline">{{ t('connectors.pipeline.candidates.approved') }}</Badge>
          <Button
            v-else
            size="sm"
            :disabled="!canPublish(candidate) || publishing !== null"
            :aria-label="t('connectors.pipeline.candidates.publishRef', { ref: candidateKey(candidate) })"
            @click="publish(candidate)"
          >
            <Loader2
              v-if="publishing === candidateKey(candidate)"
              class="size-3.5 animate-spin"
              aria-hidden="true"
            />
            {{ t('connectors.pipeline.candidates.publish') }}
          </Button>
        </li>
      </ul>
    </template>
  </section>
</template>
