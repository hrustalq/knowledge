<script setup lang="ts">
/**
 * The page as its Markdown, edited by hand (#1462).
 *
 * It renders the same column the prose does — title above, body below — because
 * switching modes must not move the page: the title belongs to the view, not to
 * the rich editor, so it is repeated here rather than hidden with the editor it
 * is a slot of.
 *
 * It holds no Markdown dialect of its own: what it shows is the text a revision
 * stores, and the page parses it back through `@knowledge/editor-schema` when
 * the author switches to the rich view.
 */
import { useI18n } from 'vue-i18n'

const body = defineModel<string>({ required: true })
const title = defineModel<string>('title', { required: true })
withDefaults(defineProps<{ readonly?: boolean }>(), { readonly: false })

const { t } = useI18n()
</script>

<template>
  <div class="kn-source-pane">
    <textarea
      v-model="title"
      class="kn-title-input"
      rows="1"
      :placeholder="t('editor.pageTitle')"
      :aria-label="t('editor.pageTitle')"
      :readonly="readonly"
      spellcheck="false"
    />
    <div class="kn-source-pane-head">
      <label class="kn-source-pane-label" for="kn-source-pane-body">{{ t('editor.source.label') }}</label>
      <span class="kn-source-pane-help">{{ t('editor.source.help') }}</span>
    </div>
    <textarea
      id="kn-source-pane-body"
      v-model="body"
      class="kn-source-pane-body"
      :readonly="readonly"
      spellcheck="false"
      autocapitalize="off"
      autocorrect="off"
    />
  </div>
</template>
