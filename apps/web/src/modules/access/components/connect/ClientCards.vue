<script setup lang="ts">
/**
 * The wizard's "which tools" question (#1225, #1782) as tiles: multi-select,
 * with Claude Code, Codex and Antigravity first and the rest of the client
 * table under "More clients". Each tile carries the harness's capability notes
 * for the chosen OS — project config, skills, hooks, memory hooks — so "where
 * can this go" is answered before the scope step asks. The mark is drawn in
 * `currentColor`; only a picked tile takes the indigo that marks a selection.
 * A native checkbox underneath carries keyboard and screen-reader behaviour.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Cable, ChevronDown, CircleCheck, Feather, Pi, SquareTerminal } from 'lucide-vue-next'
import { clientMark, harnessFacts, splitHarnesses, type McpClientGuide, type Os } from '@/entities/access'

const props = defineProps<{ clients: McpClientGuide[]; os: Os; legend: string }>()
const model = defineModel<string[]>({ required: true })
const { t } = useI18n()

const KIND: Record<string, 'cli' | 'editor' | 'desktop' | 'harness' | 'any'> = {
  'claude-code': 'cli',
  codex: 'cli',
  antigravity: 'editor',
  gemini: 'cli',
  qwen: 'cli',
  kimi: 'cli',
  pi: 'cli',
  omp: 'cli',
  opencode: 'cli',
  deepseek: 'harness',
  hermes: 'harness',
  cursor: 'editor',
  vscode: 'editor',
  windsurf: 'editor',
  zed: 'editor',
  'claude-desktop': 'desktop',
  http: 'any',
}

/** A client simple-icons has no mark for draws a lucide icon in the same slot. */
const FALLBACK = { codex: SquareTerminal, pi: Pi, omp: Pi, hermes: Feather } as const
const fallback = (id: string) => FALLBACK[id as keyof typeof FALLBACK] ?? Cable

const groups = computed(() => {
  const { primary, more } = splitHarnesses(props.clients.map((c) => c.id))
  const byId = new Map(props.clients.map((c) => [c.id, c]))
  const pick = (ids: string[]) => ids.map((id) => byId.get(id)).filter((c): c is McpClientGuide => !!c)
  return { primary: pick(primary), more: pick(more) }
})

/** Open the rest by itself when a client there is already picked (a `?client=` link, or a return trip). */
const moreOpen = ref(groups.value.more.some((c) => model.value.includes(c.id)))

function picked(id: string): boolean {
  return model.value.includes(id)
}
function toggle(id: string, on: boolean) {
  model.value = on ? [...model.value.filter((v) => v !== id), id] : model.value.filter((v) => v !== id)
}

function caps(c: McpClientGuide): string {
  const f = harnessFacts(c.id, props.os)
  const notes = [
    f.projectConfig ? t('connect.wizard.client.caps.projectConfig') : null,
    f.skills === 'both' ? t('connect.wizard.client.caps.skills') : null,
    f.skills === 'global' ? t('connect.wizard.client.caps.skillsGlobal') : null,
    f.skills === 'project' ? t('connect.wizard.client.caps.skillsProject') : null,
    f.hooks === 'both' ? t('connect.wizard.client.caps.hooks') : null,
    f.hooks === 'project' ? t('connect.wizard.client.caps.hooksProject') : null,
    f.hooks === 'global' ? t('connect.wizard.client.caps.hooksGlobal') : null,
    f.memoryHooks ? t('connect.wizard.client.caps.memoryHooks') : null,
  ]
  return notes.filter((n): n is string => !!n).join(' · ')
}
</script>

<template>
  <fieldset class="@container min-w-0">
    <legend class="sr-only">{{ legend }}</legend>
    <div class="grid gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
      <label
        v-for="c in groups.primary"
        :key="c.id"
        class="kn-tile group relative isolate flex min-h-36 cursor-pointer flex-col overflow-hidden rounded-xl border bg-card p-5 transition-colors"
        :class="picked(c.id) ? 'border-primary/60 bg-primary/5' : 'hover:border-foreground/20'"
      >
        <input type="checkbox" name="kn-wiz-harness" :value="c.id" :checked="picked(c.id)" class="sr-only" @change="toggle(c.id, ($event.target as HTMLInputElement).checked)" />
        <span class="pr-8 text-base leading-tight font-semibold wrap-anywhere">{{ c.name }}</span>
        <span class="mt-1 text-xs text-muted-foreground">{{ t(`connect.wizard.client.kinds.${KIND[c.id] ?? 'any'}`) }}</span>
        <span class="mt-auto max-w-[80%] pt-4 text-caption leading-relaxed text-muted-foreground">{{ caps(c) }}</span>

        <CircleCheck v-if="picked(c.id)" class="absolute top-4 right-4 size-5 text-primary" aria-hidden="true" />

        <!-- The mark: large, cropped by the corner, behind the text. -->
        <svg
          v-if="clientMark(c.id)"
          viewBox="0 0 24 24"
          class="kn-mark absolute -right-3 -bottom-4 -z-10 size-24"
          :class="picked(c.id) ? 'text-foreground/80' : 'text-foreground/15 group-hover:text-foreground/30'"
          aria-hidden="true"
        >
          <path fill="currentColor" :d="clientMark(c.id)!" />
        </svg>
        <component
          :is="fallback(c.id)"
          v-else
          class="kn-mark absolute -right-3 -bottom-4 -z-10 size-24 stroke-[1.25]"
          :class="picked(c.id) ? 'text-foreground/80' : 'text-foreground/15 group-hover:text-foreground/30'"
          aria-hidden="true"
        />
      </label>
    </div>

    <div v-if="groups.more.length" class="mt-3">
      <button
        type="button"
        class="-mx-1 inline-flex min-h-7 items-center gap-1 rounded-md px-1 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring"
        :aria-expanded="moreOpen"
        aria-controls="kn-wiz-more-clients"
        @click="moreOpen = !moreOpen"
      >
        <ChevronDown class="size-3.5 transition-transform motion-reduce:transition-none" :class="moreOpen ? 'rotate-180' : ''" aria-hidden="true" />
        {{ t('connect.wizard.client.more', { n: groups.more.length }) }}
      </button>
      <div v-show="moreOpen" id="kn-wiz-more-clients" class="mt-2 grid gap-2 @md:grid-cols-2 @2xl:grid-cols-3">
        <label
          v-for="c in groups.more"
          :key="c.id"
          class="flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border bg-card px-3.5 py-3 transition-colors"
          :class="picked(c.id) ? 'border-primary/50 bg-primary/5' : 'hover:bg-accent/40'"
        >
          <input type="checkbox" name="kn-wiz-harness" :value="c.id" :checked="picked(c.id)" class="mt-0.5 size-4 shrink-0 accent-primary" @change="toggle(c.id, ($event.target as HTMLInputElement).checked)" />
          <span class="min-w-0">
            <span class="block text-sm font-medium wrap-anywhere">{{ c.name }}</span>
            <span class="mt-0.5 block text-caption leading-relaxed text-muted-foreground">{{ caps(c) }}</span>
          </span>
        </label>
      </div>
    </div>
  </fieldset>
</template>

<style scoped>
.kn-tile:has(input:focus-visible),
label:has(input:focus-visible) {
  box-shadow: 0 0 0 3px var(--ring);
  border-color: var(--ring);
}
.kn-mark {
  transition:
    color 200ms ease-out,
    transform 260ms cubic-bezier(0.16, 1, 0.3, 1);
}
.kn-tile:hover .kn-mark {
  transform: translate(-4px, -4px) rotate(-4deg);
}
@media (prefers-reduced-motion: reduce) {
  .kn-mark {
    transition: color 120ms linear;
  }
  .kn-tile:hover .kn-mark {
    transform: none;
  }
}
</style>
