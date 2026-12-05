<script setup lang="ts">
/**
 * One relation of a page, drawn as a chip with its provenance card (#1599) —
 * the document page's answer to the assistant's `SourceChip`.
 *
 * ## Only a `doc:` key is a link
 *
 * `RelationWithProvenance` names its target as a graph node key, never a
 * document id: a page is `doc:<uuid>`, everything else is its own entity key
 * (`component:billing`, `concept:retries`). So a chip navigates exactly when the
 * key carries a `doc:` prefix — `to.type` is the extractor's label and can say
 * `document` about a key that is not one; the key decides. Inventing a
 * `/documents/<name>` link from an entity key would open a 404, and the card is
 * then the whole affordance. The two shapes are styled apart for the same
 * reason: a link tints to the product's primary colour on hover, an entity chip
 * only lifts its background, so nothing reads as clickable that is not.
 *
 * ## The card is the provenance surface
 *
 * Every relation was written by someone — a `frontmatter` declaration, an
 * inferred extractor's guess — and the chip has no room to say who or how sure.
 * Hover where hovering exists, focus from the keyboard, tap on a touch screen:
 * the card carries the target's full name (the chip truncates it), the
 * extractor and its confidence, the snippet the relation was inferred from, and
 * — on a navigating chip — the way to the page for a reader with no hover, who
 * never gets the tap-to-navigate a pointer has.
 */
import { computed, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useHydratedMediaQuery } from '@knowledge/ui/use-hydrated'
import { Braces, Circle, Component as ComponentIcon, FileText, Lightbulb } from 'lucide-vue-next'
import type { RelationWithProvenance } from '@knowledge/contracts'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@knowledge/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@knowledge/ui/popover'

const props = defineProps<{
  relation: RelationWithProvenance
}>()

const { t } = useI18n()

/**
 * The page this relation points at, when the wire carries one: a document graph
 * node is `doc:<uuid>` and nothing else is. An entity key stays `null` — the
 * chip is a span and the card is the whole affordance.
 */
const pageId = computed(() => {
  const key = props.relation.to.key
  return key.startsWith('doc:') ? key.slice('doc:'.length) : null
})
const href = computed(() => (pageId.value ? `/documents/${pageId.value}` : null))

/**
 * The target's kind, as an icon: a page, a component, an interface, a concept.
 * A `doc:` key or a `document` type is a page; anything else unrecognised gets a
 * neutral mark rather than a guessed one — the chip's job is to say *a different
 * kind of thing*, not to overclaim what it is.
 */
const icon = computed(() => {
  if (pageId.value || props.relation.to.type === 'document' || props.relation.to.type === 'doc') return FileText
  if (props.relation.to.type === 'component') return ComponentIcon
  if (props.relation.to.type === 'interface') return Braces
  if (props.relation.to.type === 'concept') return Lightbulb
  return Circle
})

const open = ref(false)
const canHover = useHydratedMediaQuery('(hover: hover)')

/**
 * On touch the chip is the popover's trigger and a link at once, so one tap
 * would open the card and leave the page in the same moment (#1066). There the
 * tap only toggles the card; the card's own "open page" link navigates. Capture
 * phase, because RouterLink's own click handler runs before a bubbling one.
 */
function onTap(event: MouseEvent) {
  if (!canHover.value) event.preventDefault()
}
</script>

<template>
  <component
    :is="canHover ? HoverCard : Popover"
    v-bind="{ open, 'onUpdate:open': (v: boolean) => (open = v), openDelay: 260, closeDelay: 120 }"
  >
    <component :is="canHover ? HoverCardTrigger : PopoverTrigger" as-child>
      <component
        :is="href ? RouterLink : 'span'"
        v-bind="href ? { to: href } : { tabindex: '0' }"
        class="kn-relation inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border bg-background px-2 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        :class="href ? 'kn-relation-link hover:border-primary hover:bg-primary/5 hover:text-primary' : 'kn-relation-entity cursor-default hover:bg-accent'"
        :data-kind="href ? 'page' : 'entity'"
        :data-relation-type="relation.type"
        @click.capture="onTap"
      >
        <component :is="icon" class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span class="min-w-0 truncate font-medium">{{ relation.to.name }}</span>
        <span class="shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">{{ relation.type }}</span>
      </component>
    </component>

    <component :is="canHover ? HoverCardContent : PopoverContent" class="w-72 p-3 text-sm" :side-offset="8">
      <!-- The name in full: the chip truncates it, and a card that truncated it
           too would leave a long name unreadable everywhere. -->
      <p class="break-words font-medium leading-snug">{{ relation.to.name }}</p>

      <p class="mt-1 text-xs text-muted-foreground">
        {{ t('documents.provenance', { extractor: relation.provenance.extractor, confidence: relation.provenance.confidence }) }}
      </p>

      <template v-if="relation.provenance.snippet">
        <p class="mt-2.5 text-xs text-muted-foreground">{{ t('documents.relationSnippet') }}</p>
        <p class="mt-0.5 line-clamp-4 text-xs">{{ relation.provenance.snippet }}</p>
      </template>

      <!-- A touch reader never gets the tap-to-navigate a pointer has: the chip
           opens this card, so the card carries the way through. -->
      <RouterLink
        v-if="href"
        :to="href"
        class="mt-2.5 inline-flex items-center gap-1 text-xs text-primary hover:underline"
      >
        {{ t('documents.relationOpensPage') }}
      </RouterLink>
    </component>
  </component>
</template>
