<script setup lang="ts">
/**
 * The wizard's skill step (#1225, #1782): what the skill is, the commands
 * that install it and the capture hook for each chosen tool, one by one rather
 * than as the one-liner the command step already hands out; and what a
 * developer's agent does when a ticket starts. The skill is fetched as the key
 * just minted when there is one, because the SKILL.md describes the credential
 * that reads it.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { ChevronRight, Download, ExternalLink, KeyRound } from 'lucide-vue-next'
import type { ApiKeyScope } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Collapse } from '@knowledge/ui/collapse'
import { api } from '@/shared/api/queries'
import { saveFile } from '@/shared/api/api'
import {
  CopyBlock,
  SKILL_NAME,
  captureKitInstallCommand,
  skillInstallCommand,
  skillStackInstallCommand,
  type McpClientGuide,
} from '@/entities/access'

const props = defineProps<{
  url: string
  clients: McpClientGuide[]
  /** The server takes keys, so every installer curl carries one. */
  auth: boolean
  apiKey: string | null
  keyScope: ApiKeyScope | null
  format: 'single' | 'stack'
  kit: boolean
  ticket: boolean
}>()
const { t } = useI18n()

const skill = ref<string | null>(null)
const needsFile = computed(() => props.clients.some((c) => !c.skillDir))
// Only a tool with no skills directory needs the file itself (Download).
watch(
  () => (needsFile.value ? (props.apiKey ?? '') : null),
  async (asKey) => {
    if (asKey === null) return
    try {
      // Not the query cache: its key carries no credential, so a read as the new key would collide.
      skill.value = (await api.get('/v1/mcp/skill', {
        config: { responseType: 'text', ...(asKey ? { headers: { Authorization: `Bearer ${asKey}` } } : {}) },
      })) as unknown as string
    } catch {
      skill.value = null
    }
  },
  { immediate: true },
)

/** The clients with a skills directory or a capture hook to install: the ones this step has commands for. */
const withCommands = computed(() =>
  props.clients
    .map((client) => ({
      client,
      stack: client.skillDir && props.format === 'stack' ? skillStackInstallCommand(props.url, client.skillDir, props.auth) : null,
      /** A read key is refused the kit, so the command leaves it out (#1347). */
      kitIncluded: props.kit && !!client.captureKit && props.keyScope !== 'read',
    }))
    .filter((row) => row.client.skillDir || row.kitIncluded),
)
const anyKitClient = computed(() => props.clients.some((c) => !!c.captureKit))
const separate = ref(false)

function download() {
  if (skill.value) saveFile(new Blob([skill.value], { type: 'text/markdown' }), 'SKILL.md')
}
</script>

<template>
  <div class="grid min-w-0 gap-4">
    <p class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t('connect.skill.hint') }}</p>

    <template v-if="needsFile">
      <p class="kn-measure text-xs text-muted-foreground">{{ t('connect.skill.noSkillDirMany') }}</p>
      <div>
        <Button variant="outline" size="sm" class="gap-1.5" :disabled="!skill" @click="download">
          <Download class="size-3.5" />{{ t('connect.skill.download') }}
        </Button>
      </div>
    </template>

    <div v-if="withCommands.length" class="min-w-0">
      <button
        type="button"
        class="-mx-1 inline-flex min-h-6 items-center gap-1 rounded-md px-1 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring"
        :aria-expanded="separate"
        @click="separate = !separate"
      >
        <ChevronRight class="size-3.5 transition-transform motion-reduce:transition-none" :class="separate ? 'rotate-90' : ''" aria-hidden="true" />
        {{ t('connect.setup.separate') }}
      </button>
      <Collapse :open="separate">
        <div class="grid min-w-0 gap-4 pt-2">
          <section v-for="row in withCommands" :key="row.client.id" class="grid min-w-0 gap-2">
            <h3 class="text-sm font-medium">{{ row.client.name }}</h3>
            <template v-if="row.client.skillDir">
              <CopyBlock v-if="row.stack" :code="row.stack" :label="t('connect.skill.stackFor', { client: row.client.name, path: row.client.skillDir })" />
              <CopyBlock
                v-else
                :code="skillInstallCommand(`${url}/skill`, row.client.skillDir, auth)"
                :label="t('connect.skill.installFor', { client: row.client.name, path: `${row.client.skillDir}/${SKILL_NAME}/SKILL.md` })"
              />
              <p v-if="row.stack" class="kn-measure text-caption text-muted-foreground">{{ t('connect.skill.stackHint') }}</p>
            </template>
            <CopyBlock
              v-if="row.kitIncluded && row.client.captureKit"
              :code="captureKitInstallCommand(`${url}/capture-kit`, row.client.captureKit, auth)"
              :label="t('connect.wizard.skill.kitTitle')"
            />
          </section>
        </div>
      </Collapse>
    </div>
    <p class="kn-measure text-caption text-muted-foreground">{{ t('connect.skill.alsoServed') }}</p>

    <section v-if="kit && anyKitClient" class="grid min-w-0 gap-2 border-t pt-4">
      <h3 class="text-sm font-medium">{{ t('connect.capture.title') }}</h3>
      <p v-if="keyScope === 'read'" class="flex items-start gap-2 rounded-lg border border-dashed px-3 py-2.5 text-xs text-muted-foreground">
        <KeyRound class="size-3.5 shrink-0 translate-y-0.5" aria-hidden="true" />
        <span>{{ t('connect.capture.refused') }}</span>
      </p>
      <template v-else>
        <p class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t('connect.capture.hintMany') }}</p>
        <p class="text-caption text-muted-foreground">
          <!-- A new tab: leaving the wizard would drop a key that exists only on this page. -->
          <RouterLink to="/captures" target="_blank" rel="noopener" class="inline-flex items-center gap-0.5 text-primary underline underline-offset-2">
            {{ t('connect.capture.review') }}<ExternalLink class="size-3" aria-hidden="true" />
          </RouterLink>
        </p>
      </template>
    </section>

    <section v-if="ticket" class="grid min-w-0 gap-1 border-t pt-4">
      <h3 class="text-sm font-medium">{{ t('connect.capture.ticket.title') }}</h3>
      <p class="kn-measure text-xs leading-relaxed text-muted-foreground">
        {{ t('connect.capture.ticket.hintMany') }}
        <template v-if="clients.some((c) => c.captureKit === 'cursor')">{{ t('connect.capture.ticket.cursor') }}</template>
      </p>
    </section>
  </div>
</template>
