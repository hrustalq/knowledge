// @ts-check
/**
 * Architecture rules for @knowledge/web: the layers and modules of
 * docs/architecture/11-web-modules.md (#566).
 *
 * Existing violations are grandfathered in
 * `.dependency-cruiser-known-violations.json` (see `bun run depcruise:baseline`).
 * The baseline is shrink-only: a fixed violation drops out of it and can never
 * come back, and a *new* violation of an already-baselined rule still fails.
 *
 * Paths are relative to this directory — run via `bun run --filter @knowledge/web
 * depcruise`, which sets the cwd.
 */

module.exports = {
  forbidden: [
    // ---------------------------------------------------------------- layers (#566, docs/architecture/11)
    //
    //   app → widgets → modules → entities → stores → shared → core     (assets/ from anywhere)
    //
    // Left may import right, never the reverse — except that a widget never imports
    // a module either. Within a layer: a module never imports another module; an
    // entity imports another only through its index.ts, without cycles. The entry
    // files at the src/ root sit above app/.
    {
      name: 'modules-import-no-app',
      comment:
        'app/ composes the modules (the shell, the router), and widgets are blocks app/ mounts. ' +
        'A module reaching back into either makes the shell a dependency of every feature it ' +
        'hosts. What a module needs from a widget belongs further down (an entity, shared/).',
      severity: 'error',
      from: { path: '^src/modules/' },
      to: { path: '^src/(app|widgets)/' },
    },
    {
      name: 'no-module-to-module',
      comment:
        'A module is a feature with routes, and only app/ composes features. What two modules ' +
        'both need is an entity (it has a domain: a document, a person, a template) or a widget ' +
        '(it has none); what one module must tell another is an event, a registered callback, ' +
        'or app/ wiring them together (the router nesting one module\'s route in another\'s).',
      severity: 'error',
      from: { path: '^src/modules/([^/]+)/' },
      to: { path: '^src/modules/', pathNot: '^src/modules/$1/' },
    },
    {
      name: 'entities-import-no-module',
      comment:
        'An entity is a domain\'s building blocks for the modules above it. One that imports a ' +
        'module (or the shell) is that module\'s internals, misfiled.',
      severity: 'error',
      from: { path: '^src/entities/' },
      to: { path: '^src/(app|widgets|modules)/' },
    },
    {
      name: 'widgets-import-no-module',
      comment:
        'A widget is a block app/ mounts, above the modules, and it never imports one: it is ' +
        'built from its own parts, entities and shared/, and module content reaches it through ' +
        'slots and props.',
      severity: 'error',
      from: { path: '^src/widgets/' },
      to: { path: '^src/(app|modules)/' },
    },
    {
      name: 'stores-import-only-shared',
      comment:
        'stores/ holds only cross-cutting state. A cross-cutting store that calls a feature store ' +
        '(projects rescoping templates, events refreshing notifications) inverts: the feature ' +
        'registers with it instead.',
      severity: 'error',
      from: { path: '^src/stores/' },
      to: { path: '^src/(app|widgets|modules|entities)/' },
    },
    {
      name: 'shared-is-business-agnostic',
      comment:
        'shared/ (the generated client, i18n, generic composables and utils) knows no feature. ' +
        'A shared helper that imports a store or a module has a domain now. The UI kit and the ' +
        'page chrome are not here: they are @knowledge/ui (packages/ui), which has its own rules.',
      severity: 'error',
      from: { path: '^src/shared/' },
      to: { path: '^src/(app|modules|entities|widgets|stores)/' },
    },
    {
      name: 'core-is-pure',
      comment:
        'core/ is plain TypeScript: no Vue, no Pinia, nothing from src/ outside core/ — so it ' +
        'runs under SSR, in a spec and in the service worker alike. DOM globals are refused by ' +
        'eslint (eslint.config.js). Logic the API needs too belongs in @knowledge/contracts.',
      severity: 'error',
      // A spec may load what it checks against (user-agent.spec.ts reads the i18n catalogues).
      from: { path: '^src/core/', pathNot: '\\.spec\\.ts$' },
      // Any package with `vue` in its name, scoped or not (vue-i18n, @tiptap/vue-3), and Pinia.
      // Spelled as flat alternatives: safe-regex refuses a quantifier inside an optional group.
      to: {
        path: '^src/|node_modules/[^/]*vue|node_modules/@[^/]*/[^/]*vue|node_modules/pinia/',
        pathNot: '^src/core/',
      },
    },
    {
      name: 'entity-via-index-only',
      comment:
        "An entity's index.ts is its only public surface. Importing another entity's file " +
        'directly couples you to its internals, which its own change can then not move.',
      severity: 'error',
      from: { path: '^src/entities/([^/]+)/' },
      to: { path: '^src/entities/', pathNot: '^src/entities/($1/|[^/]+/index\\.ts$)' },
    },
    {
      name: 'entity-via-index-only-outside',
      comment: 'entity-via-index-only, for every importer outside entities/ (modules, app, entries).',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/entities/' },
      to: { path: '^src/entities/', pathNot: '^src/entities/[^/]+/index\\.ts$' },
    },
    {
      name: 'widget-via-index-only',
      comment: "A widget's index.ts is its only public surface, as an entity's is.",
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/widgets/' },
      to: { path: '^src/widgets/', pathNot: '^src/widgets/[^/]+/index\\.ts$' },
    },
    {
      name: 'app-via-module-index',
      comment:
        "app/ and the entry files reach a module through its index.ts (what the shell mounts) " +
        'or its routes.ts (what the router mounts). The router takes routes from routes.ts, not ' +
        'from index.ts: it imports every module, so an index would put whatever it re-exports ' +
        'in the entry chunk.',
      severity: 'error',
      from: { path: '^src/(app/|[^/]+$)' },
      to: { path: '^src/modules/', pathNot: '^src/modules/[^/]+/(index|routes)\\.ts$' },
    },
    {
      name: 'no-entity-cycles',
      comment:
        'Entity-level cycles: a imports b and b imports a, each through the other\'s index.ts — ' +
        'no file cycle need exist, which is why no-circular misses it. Move the shared piece ' +
        'down (a widget, shared/, core/) or merge the two entities.',
      severity: 'error',
      scope: 'folder',
      from: { path: '^src/entities/[^/]+$' },
      to: { circular: true, path: '^src/entities/[^/]+$' },
    },

    // ---------------------------------------------------------------- cycles & hygiene
    {
      name: 'no-circular',
      comment:
        'Runtime cycles only — cycles made purely of `import type` erase at compile time and ' +
        'are ignored. In a Vue SFC a real cycle shows up as an undefined component at render ' +
        'time, which is a far worse error message than this one.',
      severity: 'error',
      // @knowledge/ui is followed from here but checked by its own config.
      from: { pathNot: '^\\.\\./\\.\\./packages/ui/' },
      to: { circular: true, via: { dependencyTypesNot: ['type-only'] } },
    },
    {
      name: 'no-orphans',
      comment:
        'A module nothing imports is either dead or a forgotten wiring step. Entrypoints, ' +
        'declaration files, styles, static assets and the help articles (globbed, not imported) are legitimately unreferenced.',
      severity: 'error',
      from: {
        orphan: true,
        pathNot:
          '\\.d\\.ts$|\\.spec\\.ts$|^src/(main|entry-client|entry-server)\\.ts$|\\.css$|^src/assets/|^src/modules/help/docs/content/',
      },
      to: {},
    },
    {
      name: 'not-to-unresolvable',
      comment: 'A broken import specifier — the `@/*` alias and workspace packages both resolve here.',
      severity: 'error',
      from: {},
      // `virtual:*` is a Vite plugin's module, resolved only inside a build (shared/utils/pwa.ts).
      // `@knowledge/ui/tokens.css?raw` (export-render.ts): the resolver does not strip Vite's
      // query from a package specifier; the build fails if the file is not there.
      to: { couldNotResolve: true, pathNot: '^virtual:|^@knowledge/ui/[a-z.]+\\.css\\?raw$' },
    },
    {
      name: 'no-deprecated-core',
      comment: 'Deprecated Node core modules — relevant here because of the SSR entrypoint.',
      severity: 'error',
      from: {},
      to: { dependencyTypes: ['core'], path: '^(punycode|domain|sys|_linklist|constants)$' },
    },

    // ---------------------------------------------------------------- workspace isolation
    {
      name: 'web-imports-no-api',
      comment:
        'The browser bundle must never reach into apps/api — that is how a Prisma client or a ' +
        'server secret ends up shipped to a user. Types cross through @knowledge/contracts, and ' +
        'the REST surface through @knowledge/api-client.',
      severity: 'error',
      from: { path: '^src' },
      to: { path: '^\\.\\./api/' },
    },
    {
      name: 'web-imports-no-admin',
      comment:
        'The admin console (#1236) is its own app so that nothing of it ships in a member\'s ' +
        'bundle. What the two share is a package: @knowledge/ui, @knowledge/api-client, contracts.',
      severity: 'error',
      from: { path: '^src' },
      to: { path: '^\\.\\./admin/' },
    },
    {
      name: 'web-imports-no-server-only',
      comment:
        'Prisma and the S3 client are server-side dependencies; importing one from the web ' +
        'workspace means it is about to be bundled for the browser.',
      severity: 'error',
      from: { path: '^src' },
      to: { path: '^(@prisma/client|prisma|@aws-sdk/)' },
    },
  ],

  options: {
    doNotFollow: { path: 'node_modules' },
    // tsconfig.app.json carries the `@/*` paths and the `src/**/*.vue` include.
    tsConfig: { fileName: 'tsconfig.app.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      // `.vue` so SFCs resolve, `.d.ts` so the generated `./schema` import does.
      extensions: ['.ts', '.tsx', '.d.ts', '.js', '.vue', '.json'],
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
    },
    reporterOptions: {
      archi: {
        collapsePattern: '^(src/modules/[^/]+|src/[^/]+|\\.\\./\\.\\./packages/[^/]+)',
      },
    },
  },
};
