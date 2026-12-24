<script lang="ts">
import { createLowlight } from 'lowlight'
import bash from 'highlight.js/lib/languages/bash'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import yaml from 'highlight.js/lib/languages/yaml'
import javascript from 'highlight.js/lib/languages/javascript'

const syntax = createLowlight({ bash, json, markdown, python, yaml, javascript })
type Token = { text: string; classes?: string }
type Node = ReturnType<typeof syntax.highlight>['children'][number]

// Split multiline tokens at the gutter. Even highlighted markup stays inert Vue text.
function highlight(language: string, text: string) {
  const lines: Token[][] = [[]]
  function append(node: Node, classes = '') {
    if (node.type === 'element') {
      const names = node.properties.className
      for (const child of node.children) append(child, Array.isArray(names) ? names.join(' ') : classes)
    } else if (node.type === 'text') {
      const parts = node.value.split('\n')
      for (const [i, part] of parts.entries()) {
        if (i) lines.push([])
        if (part) lines.at(-1)!.push({ text: part, classes })
      }
    }
  }
  for (const child of syntax.highlight(language, text).children) append(child)
  return lines
}
</script>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ path: string; text: string; wrap: boolean }>()
const lines = computed<Token[][]>(() => {
  const extension = props.path.split('.').at(-1)!.toLowerCase()
  if (props.text.length <= 100_000 && syntax.registered(extension)) {
    try {
      return highlight(extension, props.text)
    } catch {
      // A grammar failure must never prevent inspection of the original text.
    }
  }
  return props.text.split('\n').map(text => [{ text }])
})
</script>

<template>
  <pre tabindex="0" :aria-label="path"
    class="overflow-auto py-3 font-mono text-ui leading-6 outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring"
    :class="wrap ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'"
  ><code class="block min-w-full" :class="{ 'w-max': !wrap }"><span
    v-for="(line, i) in lines" :key="i" :data-line="i + 1"
    class="relative block min-h-lh pr-4 pl-14 hover:bg-muted/50 before:absolute before:left-0 before:w-11 before:text-right before:text-muted-foreground before:content-[attr(data-line)] before:select-none"
  ><span v-for="(token, j) in line" :key="j" :class="token.classes">{{ token.text }}</span>{{ i < lines.length - 1 ? '\n' : '' }}</span></code></pre>
</template>

<style scoped>
/* The editor's panel colors need more contrast at source-view text size. */
pre {
  --kn-panel-note: var(--primary);
  --kn-panel-tip: color-mix(in oklab, var(--kn-draw-green) 80%, var(--foreground));
  --kn-panel-warning: color-mix(in oklab, var(--kn-draw-amber) 65%, var(--foreground));
}
</style>
