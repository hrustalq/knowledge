import { ESLint } from 'eslint'
import { expect, it } from 'vitest'

const eslint = new ESLint()
const rule = 'knowledge/no-editor-is-active-in-template'

it.each([
  [`<template><button :aria-pressed="editor.isActive('bold')" /></template>`, [rule]],
  [`<template><button :aria-pressed="props.editor?.isActive('bold')" /></template>`, [rule]],
  ['<template><button :aria-pressed="format.bold" /></template>', []],
  [`<script setup lang="ts">const active = props.editor.isActive('bold')</script>`, []],
  [`<template><button :aria-pressed="router.isActive('home')" /></template>`, []],
])('checks editor reads in %s', async (source, expected) => {
  const [result] = await eslint.lintText(source, { filePath: 'src/Example.vue' })
  expect(result.messages.map((message) => message.ruleId)).toEqual(expected)
})
