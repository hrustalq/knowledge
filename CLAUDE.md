# CLAUDE.md

Operating manual for agents working in this repository. Dynamic Knowledge Platform: a graph + semantic documentation store with a REST API, a GitLab-style revision DAG and an MCP interface for agents. This file is the always-on subset: read it before a change. The full code-level rules and gotchas are [`docs/architecture/conventions.md`](docs/architecture/conventions.md), one row per feature is [`docs/architecture/feature-map.md`](docs/architecture/feature-map.md), and the narrative is [`docs/`](docs/README.md).

## Stack

Versions are read from the `package.json` files — never invent one, and never bump one without asking.

- **Toolchain** — Bun 1.4.5 as the package manager (pinned by `packageManager`; Node stays the runtime, and `bun test`/`bun build` are never used), Node ≥ 22 (`engines`; CI runs 24), Turborepo 2.
- **API** — NestJS 12, Prisma 6 + PostgreSQL, BullMQ 6 on Redis, MinIO (versioned bucket `knowledge`), ArcadeDB (graph + vectors; no official JS driver, `ArcadeClient` speaks HTTP).
- **Web and admin** — Vue 3.5, Vite 8 with SSR, Tailwind 4, TipTap 3, Pinia 4. **Tests** — vitest 4 (unit, API e2e), Playwright 1.65 (web).
- **Packages** — `@knowledge/contracts`, `@knowledge/ui` and `@knowledge/api-client` are buildless, consumed from source (see *Gotchas*).
- **Two TypeScript aliases** — `typescript` is `@typescript/typescript6`, and `tsc` comes from `typescript7` (7.0, compiler only). Both are load-bearing; never "tidy" them into one range.

## Project structure

- `apps/api` — six entrypoints: `src/main.ts` (HTTP), `worker.main.ts`, `mcp.main.ts`, `learner.main.ts`, `git.main.ts`, `src/scripts/generate-openapi.main.ts`. **The worker is a second entrypoint of this app, not a separate app**: `IngestionWorkerModule` is imported only by it, and importing it into `AppModule` makes the API consume jobs.
- `apps/web` is the member app (SSR); `apps/admin` is the platform console at `/admin`, same host and session. Also `packages/{contracts,ui,api-client}`, `docs/`, `scripts/`, `plan.md`.
- Containment is **Workspace > Project > Document**. The workspace is the tenant/ACL boundary and owns identity, money, credentials and ceilings; a project overrides how one team writes, reviews, verifies and ships.
- **Three stores, never mixed.** PostgreSQL is transactional truth (`apps/api/prisma/schema.prisma`); MinIO holds raw bytes (clients upload via presigned PUT — the API never streams file bodies); ArcadeDB holds graph + vectors, and every graph query goes through `GraphService`, the single injection point for the mandatory workspace predicate.
- Write path: `POST /v1/documents` → `:id/uploads` (presigned PUT) → `.../finalize` (hash, dedupe, revision + `ingestion_jobs` outbox row in one transaction) → BullMQ → worker pipeline → `indexed`; lifecycle `draft → finalized → indexing → indexed | failed`.

## Commands

The root `Makefile` is the entry point — `make help` lists every target.

```bash
make help               # every target, with its description
make setup              # first-time: env files -> bun install -> infra -> migrations -> build
make dev                # infra + api :3000 (Swagger /docs) + web :5173 + admin (open :5173/admin) + worker
make kill               # kill this repo's dev processes; kill-all also stops infra
make dev-worker         # only the BullMQ ingestion worker (already part of `make dev`)
make dev-mcp            # MCP server on stdio (knowledge_* tools); the API also serves them at POST /v1/mcp
make dev-learner        # the learner (#305); idles unless LEARNER_ENABLED=true
make dev-git            # the git remote (#636) on :3002; 404s unless GIT_REMOTE_ENABLED=true

make lint-conditionals-baseline # shrink fixed conditional-style entries; never adds violations
make verify             # PRE-PUSH GATE: db-generate + lint + typecheck + deps + test (no build)
make check              # CI GATE: lint + typecheck + deps + test + build + web bundle budget
make deps               # dependency-cruiser: process boundaries, layering, cycles, buildless rules
make deps-baseline      # re-record known violations (shrink-only: drops fixed ones, never adds)
make smoke              # health-check every service
make backtest           # retrieval/pipeline backtest. ARGS="--generate --limit 120" | "--report"
make tune               # propose search knobs + capture thresholds; writes no setting. ARGS="--workspace <id>"
make collab-load        # shared-draft load test (AUTH_MODE=none, COLLAB_ENABLED=true). ARGS="--docs 50 --peers 5"

make infra-up|down|logs        # docker compose: postgres, minio (+bucket init), redis, arcadedb
make infra-up-opensearch       # + optional OpenSearch BM25 node (FULLTEXT_PROVIDER=opensearch)
make infra-up-searxng          # + optional SearXNG node (WEB_SEARCH_URL + WEB_ACCESS_MODE)
make check-dev-safe            # refuse infra/dev targets when 'knowledge' is the production Compose project (#1626)
make db-migrate-new name=<x>   # create + apply a named Prisma migration
make db-migrate-deploy         # apply committed migrations only (prod-style)
make db-reset                  # DESTRUCTIVE: drop DB, replay migrations
make env-check                 # compare .env files against .env.example
make auth-bootstrap email=<e>  # create user + API key + workspace membership (AUTH_MODE=api-key)

make api-schema         # emit apps/api/openapi.json from the Nest app (no server/infra; env file required)
make api-client         # api-schema + docs-reference + openapi-typescript -> packages/api-client/src/schema.d.ts
make docs-reference     # regenerate the docs reference JSON from the OpenAPI document
```

Per workspace: `bun run --filter @knowledge/api dev`, `bun run --filter @knowledge/web typecheck`.

## Testing

- `make verify` is the gate before every push, and `.husky/pre-push` runs it: `db-generate`, `lint`, `typecheck`, `deps`, `test`. `make check` is the same list plus `build` (which runs `prisma generate` itself) and the web bundle budget. **Never run `make check` with a dev server up**: its `build` rewrites `apps/api/dist` under the running `nest start --watch` and takes :3000 and :5173 down.
- Unit specs are `apps/api/test/*.spec.ts`, run by vitest. The API's typecheck (`tsconfig.build.json`) excludes `test/`, so a spec is proven by its run, not by the typecheck.
- `*.e2e-spec.ts` runs under `vitest.config.e2e.ts` against live infrastructure, is **not** in `make verify`, and is run with `bun run --filter @knowledge/api test:e2e`.
- Web component behaviour is Playwright in `apps/web/e2e/`, never a vitest `.vue` spec.
- To narrow, name the files: `bunx --no-install --cwd apps/api vitest run test/<file>.spec.ts` (a `-- <name>` filter still runs the whole suite), and `bun run --filter @knowledge/web test:e2e <spec>` (after `--` the positional filter is discarded; `--list` proves what will run).
- A docs-only change prints `FULL TURBO` from `make verify` and exits 0 — docs are not an input to lint, typecheck or test, so that is the correct verdict, not a skipped gate.

## Code style & non-negotiables

Each holds on every change; the detail is in [`conventions.md`](docs/architecture/conventions.md).

- Modules split as `*CoreModule` (services, both processes) / `*QueueModule` (producer, both) / `*Module` (controllers, API-only) / `*WorkerModule` (processors, worker-only). **A controller-bearing module never loads in the worker.**
- **The worker stages, the API publishes.** Anything that creates a page, opens a merge request or attributes an act to a person happens API-side, where a principal exists.
- **Every new MCP tool is filed in exactly one `MCP_TOOLSETS` toolset**, every handler opens with its `guard.*` call, and a write tool joins `WRITE_TOOLS` (an agent-memory write joins `CAPTURE_TOOLS` instead).
- **Every revision writer passes a `WriteAuthority`**: `{ person: principal }` for a person's edit, the greppable `internalWrite(reason)` for a merge, a connector sync or a proposal.
- **Every page read takes an `AccessScope`**; the PG post-filter (`visibilityWhere`) is authoritative. The visibility rule has three spellings in `permissions/access-scope.ts` — change all three or none.
- New routes carry `@Access(role, source)` and `@Returns('<contracts type>')`; literal segments go **before** `@Get(':id')`; custom 4xx use the flat-extras pattern and never nest `details` by hand.
- **No FK on `workspace_id`, `user_id` or assignee columns** — that is what lets the `AUTH_MODE=none` dev principal, which has no `users` row, own data.
- **No stored aggregate tables**; a classifier is derived, never stored, with an inverse so filtering stays in SQL.
- Provider resolution is `resolveFor(workspaceId, purpose, ...modelPins)`; **env is a ceiling, not a default**; permission is checked **on execution, not on offer**; a rule that cannot be enforced is not written in the prompt.
- Document content, fetched bytes and plugin output are always wrapped untrusted. One SSRF filter (`common/safe-url.ts`), one secret store (`ai/secret-box.ts`).
- **There is no cron**: scheduled work is a `Ticker` due check with `exclusive`, never `@nestjs/schedule` and never a BullMQ repeatable.
- A closed catalogue lives in `packages/contracts`; a vocabulary must not promise a value nothing emits.
- **An API key only narrows**; a non-GET route without `@Access` refuses read-only keys unless marked `@ReadKeyOk()`.
- Generated artifacts (`openapi.json`, `contract-schemas.json`, `schema.d.ts`, `reference.generated.json`, `contract-responses.generated.ts`) are regenerated with `make api-client` / `make docs-reference`, never hand-edited.
- Web: `app → widgets → modules → entities → stores → shared → core`; a module never imports another module; a control asks the API via `usePermission`, never a role literal; never `editor.isActive()` in a template; every string lands in **both** `en.json` and `ru.json`; Intl goes through `shared/utils/format.ts`.

## Git workflow

- Branch `<type>/<N>-<slug>` off `dev`, open the PR into `dev`, squash-merge. **Never commit to `dev` or `main`.**
- Commit subject `<type>(<scope>): <subject>`; the PR title becomes the squash commit, so it has to read well.
- A notable change carries a `CHANGELOG.md` entry in the same PR; a docs-only, test-only or dependency-bump PR carries none.
- Release: the bump is its own PR into `dev` (`chore/release-vX.Y.Z`), then a `dev` → `main` promotion PR merged with `--merge` (never squash), then the `vX.Y.Z` tag — the tag is the deploy. Runbook: `CONTRIBUTING.md` + `docs/versioning.md`.
- Every PR gets the independent two-axis review (spec and work) before it is opened: [`.agents/skills/ship-feature/SKILL.md`](.agents/skills/ship-feature/SKILL.md).

## Boundaries

- **Always** — run `make verify` before a push; name the issue in the PR (`Closes #N`); regenerate a committed artifact with its `make` target; keep the repo's comments and docs true in the same change.
- **Ask first** — a Prisma migration (the shared dev DB refuses `migrate dev`); a new dependency; CI/CD, `Dockerfile` or compose changes; anything irreversible (tag, deploy, drop, bulk delete); editing `CLAUDE.md` or `AGENTS.md`, which are protected instruction files a headless session cannot write and a human applies.
- **Never** — commit secrets or `.env` files; edit `node_modules/` or vendored code; push or merge into `dev`/`main` by hand; delete a failing test instead of fixing it; merge on a red or pending check; hand-edit a generated file.

## Gotchas that bite silently

The full list is [`conventions.md`](docs/architecture/conventions.md#gotchas); these ten fail with no typecheck error.

- `apps/api` is ESM (`NodeNext`): relative imports need the `.js` suffix even from `.ts`, and there is no `__dirname` — use `import.meta.dirname`.
- An `@Optional()` dependency Nest cannot resolve is injected as `undefined` silently, and an `import type` of its class emits `Object`; `test/optional-deps.spec.ts` fails on an unresolved class-typed one.
- `openapi-typescript` turns a `default:` in a Swagger decorator into a **required** field (describe it instead), and a nullable DTO field needs an explicit `type:` or the client type becomes `Record<string, never>`.
- `@IsUUID()` rejects nil-style UUIDs, and the demo workspace id is one of them.
- A buildless package consumed from source may not use relative cross-file imports or TS-only runtime syntax (enums, parameter properties); it fails **only at runtime**, which is why `Dockerfile.api` imports every entry.
- `bunx` installs a package it cannot find locally, so a bare `bunx prisma` from the root pulled Prisma 8 — always `bunx --no-install` for the repo's own CLIs. shadcn-vue's `add` can hang on an interactive prompt in a non-TTY run: run `bunx shadcn-vue add <component>` from `packages/ui`, and fix its bogus `cn` import.
- `AUTH_MODE=none` makes every request the dev principal (the zero UUID): test ACLs and merge gates with a bootstrapped key, and remember `make auth-bootstrap` creates a **platform admin**.
- Relation edges are never deleted on reindex or by a person — expire or retract them — and every edge type is validated against `RELATION_EDGE_TYPES`, because the name is SQL-interpolated.
- A new `AUDIT_ACTIONS` value needs en/ru labels **and** a literal `action: '<value>'` in `src`; a ternary does not count.
- The two TypeScript aliases must not be "tidied": `tsc` falls back to TypeScript 6 and the typecheck loses its speedup.

## Where the details live

| Document | Answers |
| --- | --- |
| [`plan.md`](plan.md) | What we set out to build — design intent, phased plan. Not retro-edited. |
| [`docs/architecture/README.md`](docs/architecture/README.md) | How it is built, one doc per logic layer (01–15). |
| [`docs/architecture/conventions.md`](docs/architecture/conventions.md) | The full rules and gotchas. |
| [`docs/architecture/feature-map.md`](docs/architecture/feature-map.md) | One dense row per feature (01–89). |
| [`docs/features/`](docs/README.md) | The product record, one doc per feature. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Branch, commit and release process. |
| [`docs/versioning.md`](docs/versioning.md) | What the version number promises. |
| [`.agents/skills/ship-feature/SKILL.md`](.agents/skills/ship-feature/SKILL.md) | The ship process, end to end. |
| `make help` | Every target. |
