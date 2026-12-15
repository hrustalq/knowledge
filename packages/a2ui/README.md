# @knowledge/a2ui

The [A2UI](https://a2ui.org) protocol for AI sessions: an agent describes an
interactive view as JSON — a catalog component tree plus a data model — and the
client draws it with its own components. The model writes declarative data,
never code, and everything it writes is validated against the catalog before a
client sees it.

One package, two doors, because the two halves run in different places:

```jsonc
// package.json exports
"."                 "src/core/index.ts"        // Node-safe: types, catalog, engine, compiler, skill prompt
"./components"      "src/components/index.ts"  // Vue only: the renderer and the catalog's components
```

- **`src/core`** is consumed by the API (and only by it, on the server side of
  the feature) from source, exactly like `@knowledge/contracts`: zero npm
  dependencies, no `.vue` reachable from it, and files import each other by
  package name (`@knowledge/a2ui/surface`), never relatively — Node cannot
  resolve `./x.js` into `x.ts` and an emitting `tsc` rejects `./x.ts`. The
  rules are in `.dependency-cruiser.cjs`.
- **`src/components`** is consumed by Vite only. It draws with `@knowledge/ui`
  and imports its own files relatively.

## What is in the catalog

`src/core/catalog.ts` is the closed vocabulary: the A2UI basic catalog subset
(`Text`, `Column`, `Row`, `List`, `Card`, `Divider`, `Button`, `TextField`,
`CheckBox`, `ChoicePicker`, `Tabs`, `Icon`, `Image`) plus three Knowledge
components — `Graph`, `Activity`, `Search`. The catalog is read from both
sides: the compiler validates against it, and `catalogInstructions()` generates
the model's skill prompt from it, so the two cannot drift.

`Graph`, `Activity` and `Search` are the app's own entities, and a package may
not import an app: the catalog declares them and the **app registers their Vue
components** through `A2uiSurface`'s `components` prop. Everything else the
package draws itself.

## Wiring it into a session

```ts
// API — validate the model's answer before streaming it
import { catalogInstructions, compileAgentTurn, knowledgeCatalog } from '@knowledge/a2ui'

const skill = catalogInstructions(knowledgeCatalog, { surfaceId: thread.id })
const { prose, messages } = compileAgentTurn(answer, { surfaceId: thread.id })
```

```vue
<!-- Web — draw a surface in the transcript -->
<script setup lang="ts">
import { A2uiSurface, type A2uiComponentRegistry } from '@knowledge/a2ui/components'
import { GraphView, ActivityFeed, SearchWidget } from '@/entities'

const domain: A2uiComponentRegistry = { Graph: GraphView, Activity: ActivityFeed, Search: SearchWidget }
</script>

<template>
  <A2uiSurface :messages="turnMessages" :locale="locale" :components="domain" @action="sendAction" />
</template>
```

`@action` carries the A2UI `action` message (`name`, `surfaceId`,
`sourceComponentId`, `timestamp`, resolved `context`) to send back as the next
turn.
