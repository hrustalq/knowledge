<script setup lang="ts">
/**
 * The references a note stores (#1453, docs/features/88 § Refs): a page, a URL,
 * a file or an artifact, each with the note's own words as its label.
 *
 * The label is the note's, always — never a page title composed from an id. A
 * reference is a link only when the API sent a `url`; a page the owner can no
 * longer open comes back with its label and nothing else, and this list keeps
 * exactly that, rather than guessing a target.
 */
import { useI18n } from 'vue-i18n'
import type { NoteReference } from '@knowledge/contracts'

defineProps<{ references: NoteReference[] }>()

const { t } = useI18n()
</script>

<template>
  <section class="space-y-2" :aria-label="t('notes.detail.tab.references')">
    <p v-if="!references.length" class="text-muted-foreground text-sm">{{ t('notes.detail.references.none') }}</p>
    <ul v-else class="divide-y rounded-lg border bg-card">
      <li
        v-for="reference in references"
        :key="reference.referenceId"
        class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2"
      >
        <span class="text-muted-foreground text-xs">{{ t(`notes.detail.references.kind.${reference.kind}`) }}</span>
        <!-- The note's own words are the label; only a stored url is a link. -->
        <a
          v-if="reference.url"
          :href="reference.url"
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary text-sm font-medium hover:underline"
        >{{ reference.label }}</a>
        <span v-else class="text-sm">{{ reference.label }}</span>
      </li>
    </ul>
  </section>
</template>
