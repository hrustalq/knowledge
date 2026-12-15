// @ts-check
/**
 * Rules for @knowledge/a2ui: the A2UI protocol core and its renderer.
 *
 * Checked here rather than by the root config for the same reason as
 * @knowledge/ui (#941): these are Vue files, and only a workspace that installs
 * `vue` can parse them. Run via `bun run --filter @knowledge/a2ui depcruise`
 * (part of `make deps`).
 *
 * The package has two halves and one door each:
 *   src/core   — consumed by Node (the API) from source, so it must be as
 *                plain as @knowledge/contracts: no npm dependency, and no
 *                relative import (Node cannot resolve `./x.js` into `x.ts`,
 *                while an emitting tsc rejects `./x.ts`).
 *   src/components — consumed by Vite only, relative imports welcome.
 */
module.exports = {
  forbidden: [
    {
      name: 'core-has-no-npm-deps',
      comment:
        'Zero runtime dependencies is what lets an emitting Nest build and a Vite bundle both ' +
        'consume the core from source. The engine is plain types plus pure functions; Intl is ' +
        'called with an explicit locale instead of pulling a formatting library.',
      severity: 'error',
      from: { path: '^src/core' },
      to: { dependencyTypes: ['npm', 'npm-dev', 'npm-optional', 'npm-peer'], dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'core-imports-no-components',
      comment:
        'The core is the Node-safe half: one `.vue` or Vue import reachable from it and the API ' +
        'can no longer load the package. Components may import the core; never the reverse.',
      severity: 'error',
      from: { path: '^src/core' },
      to: { path: '^src/components|^src/messages' },
    },
    {
      name: 'a2ui-imports-no-app',
      comment:
        'A package is consumed by the apps, never the reverse. Knowledge-domain components ' +
        '(graph, activity, search) stay in the app and reach the renderer through its registry.',
      severity: 'error',
      from: {},
      to: { path: '(^|/)apps/' },
    },
    {
      name: 'components-import-no-other-workspace-package',
      comment:
        'The renderer draws with @knowledge/ui and its own core, nothing else. @knowledge/ui ' +
        'itself imports no package, so the direction stays acyclic by construction.',
      severity: 'error',
      from: { path: '^src/components' },
      to: { path: '(^|/)packages/(?!a2ui/|ui/)' },
    },
    {
      name: 'no-circular',
      comment: 'Runtime cycles only: a cycle between SFCs is an undefined component at render time.',
      severity: 'error',
      from: {},
      to: { circular: true, via: { dependencyTypesNot: ['type-only'] } },
    },
    {
      name: 'not-to-unresolvable',
      comment: 'A broken import specifier — most likely a missing `exports` entry.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
  ],

  options: {
    // @knowledge/ui is cruised by its own config (it carries the shadcn
    // button/badge/select cycle exception); tracing into it here would report
    // that cycle a second time.
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)ui/src/' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: ['.ts', '.d.ts', '.js', '.vue', '.json'],
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
    },
  },
}
