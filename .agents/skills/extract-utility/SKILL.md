---
name: extract-utility
description: "Extract shared TypeScript utilities in this repo. Use when duplicate local helpers or per-file conditional constructions should follow DRY, when repeated logic can become smaller and clearer through KISS, or when adding/changing a packages/utils utility and need its folder, entrypoint, exports, JSDoc, tests, lint, consumer migration and verification steps. Preserve behavior, keep one-off logic local, and leave domain branches explicit."
---

# Extract a shared utility

Use DRY to remove repeated **behavior**, not merely repeated syntax. Use KISS to
make the shared operation small and explicit. A utility earns its place when
multiple consumers need the same contract, or when an existing local helper is
being promoted for reuse.

The finished extraction has one implementation, no obsolete local copies,
unchanged consumer behavior, and green package and repository checks.

## 1. Establish the behavior contract

Read every current implementation and its callers before choosing a name or
signature. Confirm that the callers need the same semantics; similar-looking
conditions are not enough.

Write down the behavior the utility must preserve:

- Inputs, output, and whether the input is mutated or copied.
- `undefined` versus an explicitly supplied `null`, `false`, `0`, or `''`.
- Required versus optional properties in the TypeScript return type.
- Shallow versus deep handling, own keys, ordering, errors, and eager versus
  lazy evaluation when relevant.
- Existing tests and observable behavior at every consumer.

Keep a one-off domain decision local. Do not turn availability priorities,
permission checks, or other named business branches into a generic
ternary-removal or rule-selection framework.

**Done when:** the old and new behavior can be stated in concrete examples,
including edge cases, for every consumer being migrated.

## 2. Choose the smallest useful API

First search `@knowledge/utils` and the nearby domain modules for an existing
helper. Extend one only when its current contract already fits; do not add an
option to make a second operation look like the first.

One utility performs one named operation. Prefer a pure function with no runtime
dependency, configuration object, callback protocol, or speculative variant.
Name it after its result or action so the call site explains itself:
`definedProperties` is clearer than the context-bound `given`.

For sparse conditional construction, the shared pattern is:

```ts
const input = definedProperties({
  required: value,
  optional: when(condition, value ?? undefined),
});
```

`definedProperties` owns omission of `undefined`; `when` owns producing a
conditional value. Domain transformations still belong in named domain helpers.

**Done when:** the signature covers the real callers without options or
abstractions that none of them needs.

## 3. Add the utility and its entrypoint

Each utility gets its own folder, implementation, spec, and package subpath:

```text
packages/utils/
  package.json
  tsconfig.json
  src/
    index.ts
    <utility-name>/
      index.ts
      index.spec.ts
```

For a utility named `defined-properties`:

1. Put the implementation in `src/defined-properties/index.ts`.
2. Add its spec beside it as `index.spec.ts`.
3. Add the export to `package.json`, keeping the existing root and utility
   entries:

   ```json
   {
     "exports": {
       ".": "./src/index.ts",
       "./defined-properties": "./src/defined-properties/index.ts"
     }
   }
   ```

4. Re-export it from `src/index.ts` with a package self-reference. Buildless
   packages must not use relative cross-file imports:

   ```ts
   export {
     definedProperties,
     type DefinedProperties,
   } from '@knowledge/utils/defined-properties';
   ```

Keep the package scripts enforcing `oxlint src/`, `tsc --noEmit -p tsconfig.json`,
and `vitest run`. Add only development tooling already used by the repo. A new
consumer declares `"@knowledge/utils": "workspace:*"`; run `bun install` after
adding the package or changing workspace dependencies.

Document the public contract in JSDoc: what is omitted or preserved, whether the
input changes, type guarantees, and evaluation behavior. Describe observable
semantics rather than restating the implementation.

**Done when:** the root import and the utility's own subpath both resolve from
source without a build or relative cross-file import.

## 4. Test the contract

Put focused Vitest coverage in the utility's own folder and import through the
package entrypoint. Cover the distinctions that make the contract matter:

- Omitted `undefined` and preserved explicit `null` or falsy values.
- Required keys remaining required and optional keys remaining optional, using
  `expectTypeOf` when the type is part of the utility's purpose.
- Shallow handling, mutation, evaluation, or error behavior when applicable.
- One realistic composition with the utility's intended collaborator.

Test behavior, not a copy of the implementation. One or two precise specs are
better than a matrix of cases no consumer can produce.

**Done when:** a regression in the documented contract fails a runnable test.

## 5. Migrate every equivalent caller

Import the specific utility entrypoint at each consumer:

```ts
import { definedProperties } from '@knowledge/utils/defined-properties';
import { when } from '@knowledge/utils/when';
```

Replace all local implementations of the same contract in the same change:
`given`, `definedProperties`, manual filtering, `Object.assign` patches, and
conditional object spreads when they are performing that exact operation.
Delete the old helper rather than leaving a forwarding wrapper.

Preserve explicit domain branches and unrelated code. The target is fewer
implementations and clearer call sites, not the fewest characters or a generic
framework for removing every conditional.

**Done when:** no duplicate implementation remains, every equivalent caller uses
the shared entrypoint, and consumer behavior is unchanged.

## 6. Wire production checks

`Dockerfile.api` smoke-imports buildless package entrypoints so Node's type
stripping fails at image build rather than in production. Add each new utility
subpath beside the existing package imports. Add the root import too when the
package itself is new.

Dockerfile changes require explicit user approval in this repo; request it
before editing that file.

**Done when:** every public buildless entrypoint is represented in the approved
smoke-import check.

## 7. Verify the extraction

Run the package gates and the focused specs for every changed consumer:

```bash
bun run --filter @knowledge/utils lint
bun run --filter @knowledge/utils typecheck
bun run --filter @knowledge/utils test
bunx --no-install --cwd apps/api vitest run test/<consumer>.spec.ts
```

For a conditional-style cleanup, also run `make lint-conditionals-baseline`
after the slice to shrink fixed entries, then `bun run lint:conditionals` to
prove no entry grew. Finish with `make verify` before pushing. CI must also pass
its build and bundle checks; local `make verify` does not replace them.

Report exactly what ran. Do not claim a Docker image was built merely because
its smoke-import list was updated.

**Done when:** package checks, focused consumer tests, conditional-style gates
when applicable, `make verify`, and PR CI are all green.
