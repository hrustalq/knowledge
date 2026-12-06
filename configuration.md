# Configuration

How to take a clone of Knowledge to a running dev stack, and where production's
configuration lives. The commands come from the root `Makefile` (`make help` lists
every target); the environment keys come from `.env.example` and
`.env.production.example`. This guide names the blocks you must understand and
links the files for everything else — it does not reproduce them.

## Prerequisites

- **Bun 1.4.5** — the package manager only, pinned by `packageManager` in
  `package.json` and checked by `make bun-check`. Nothing here runs `bun test`,
  `bun build` or Bun as the server.
- **Node >= 22** — the runtime (`engines`; CI runs Node 24).
- **Docker Compose** — PostgreSQL, MinIO, Redis and ArcadeDB run as containers.
- **`make`** — every entry point goes through the root `Makefile`.
- **`git`** — for the repository itself, and for the optional git remote and
  repo connectors.

## Quick start

```bash
make setup   # check-dev-safe -> bun-check -> env-init -> bun install -> infra-up -> db-migrate -> build
make dev     # infra + api :3000 + web :5173 + admin :5174 + ingestion worker
```

- Web: <http://localhost:5173>
- API docs (Swagger): <http://localhost:3000/docs>
- Admin console: <http://localhost:5173/admin> (the web app proxies `/admin` to the admin app on `:5174`)

`make dev` refuses to start on a host where the `knowledge` Compose project is
production; see [Troubleshooting](#troubleshooting).

## Environment

There are two env files: `.env` at the repository root and `apps/api/.env`. Both
are copies of `.env.example`, made once and then edited by you.

| Target | What it does |
| --- | --- |
| `make env-init` | Creates `.env` and `apps/api/.env` from `.env.example` where missing; never overwrites. |
| `make env-generate` | Replaces both from `.env.example`, keeping a `.bak` of each existing file. |
| `make env-check` | Compares both against `.env.example` (missing/extra keys) and reports required keys left empty. |
| `make env-validate` | Runs `apps/api/.env` through the API's zod schema; needs a build, since it imports `dist/config/env.js`. |

The application validates its environment at boot and fails fast, so a missing
required key is a process that refuses to start, not a degraded feature.

### Datastores

| Block | Keys | Local default |
| --- | --- | --- |
| PostgreSQL | `DATABASE_URL` | `postgresql://knowledge:...@localhost:5432/knowledge` |
| Redis / BullMQ | `REDIS_URL` | `redis://localhost:6379` |
| Object storage | `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` | MinIO on `:9000`, bucket `knowledge` |
| Graph and vectors | `ARCADE_URL`, `ARCADE_DB`, `ARCADE_USER`, `ARCADE_PASSWORD` | ArcadeDB on `:2480`, database `knowledge` |

The defaults in `.env.example` match `docker-compose.yml`; changing one without
the other is how a stack boots against the wrong store.

### Embeddings

`EMBEDDINGS_PROVIDER` selects the embedder; the shipped default is `stub`.
`EMBEDDINGS_DIM` must equal the model's output width or every indexing job fails
with `Vector dimension does not match index dimension` — ArcadeDB builds the chunk
vector index for exactly that dimension. The `stub` provider is a hashed bag of
words: it exists so the pipeline runs with zero external dependencies, and it is
**not a retrieval model**. Any real corpus wants a real embedder.

`EMBEDDINGS_BASE_URL` must include the `/v1` suffix (the provider appends
`/embeddings`); `EMBEDDINGS_MODEL` and `EMBEDDINGS_API_KEY` complete the block.
Changing provider, model or dimension changes the embedding signature, and the
worker's stale sweeper reindexes every branch head on that drift.

### Relation extraction

`EXTRACTOR_PROVIDER=none` disables the LLM relation step. The worker still runs it
to clear stale edges, but creates none — frontmatter `relations:` and `tags:` are
then the only source of graph edges. `EXTRACTOR_BASE_URL`, `EXTRACTOR_MODEL`,
`EXTRACTOR_API_KEY`, `EXTRACTOR_MIN_CONFIDENCE` and `EXTRACTOR_MAX_CHUNKS` tune an
OpenAI-compatible extractor.

### Auth

`AUTH_MODE=none` is the dev mode: every request becomes the dev principal, which
has full access and exists without a `users` row. `AUTH_MODE=api-key` requires a
`Bearer` key and the login/session flows. Production refuses `none` under
`NODE_ENV=production` unless `AUTH_ALLOW_NONE_IN_PRODUCTION=true` overrides it.

### AI providers

`ASSISTANT_PROVIDER=none` turns the assistant off. `deepseek`, `gen-api` and
`openai-compatible` each use the OpenAI SDK; the named ones pre-fill a base URL and
a default model, so they need `ASSISTANT_API_KEY` alone. `openai-compatible` needs
`ASSISTANT_BASE_URL` (including `/v1`) and `ASSISTANT_MODEL`. Per-workspace AI
settings override these, and storing a provider credential requires
`SETTINGS_ENCRYPTION_KEY`.

Everything else — verification, analytics, connectors, chat bots, memory, mail,
agents — is a documented block in `.env.example`. Read the comment beside the key
you change.

## Infrastructure

```bash
make infra-up          # postgres, minio (+ bucket init), redis, arcadedb
make infra-ps          # container status
make infra-logs        # tail logs; make infra-logs S=arcadedb filters one service
make infra-down        # stop containers, keep volumes
make infra-restart     # restart containers
make infra-nuke        # DESTRUCTIVE: stop and delete every data volume
```

Optional services are Compose profiles, each behind its own target:

| Target | Switches on | Set |
| --- | --- | --- |
| `make infra-up-opensearch` | BM25 keyword search alongside vectors | `FULLTEXT_PROVIDER=opensearch` |
| `make infra-up-searxng` | The assistant's `web_search` backend | `WEB_SEARCH_URL`, `WEB_ACCESS_MODE` |
| `make infra-up-keycloak` | A local OpenID provider for enterprise SSO | `AUTH_SSO_ENABLED=true` and `AUTH_MODE=api-key` |
| `make infra-up-mailpit` | A local SMTP catcher (`:1025`) with an inbox on `:8025` | `MAIL_TRANSPORT=smtp`, `MAIL_SMTP_URL=smtp://localhost:1025` |
| `make infra-up-gotenberg` | PDF export (`:3100`) | `GOTENBERG_URL=http://localhost:3100` |

`make infra-down` and the optional targets keep the same safety check as `make dev`
(see [Troubleshooting](#troubleshooting)).

## Database

```bash
make db-migrate                 # prisma migrate dev: apply pending migrations
make db-migrate-new name=add_x  # create and apply a named migration
make db-migrate-deploy          # apply committed migrations only, prod-style
make db-migrate-status          # migrations vs the local database
make db-generate                # regenerate the Prisma client
make db-reset                   # DESTRUCTIVE: drop the database and replay migrations
make db-psql                    # psql shell in the postgres container
make db-studio                  # Prisma Studio on the local database
```

`make db-reset` deletes every row in the local database before replaying
migrations. `make db-migrate` is for local development; production applies
committed migrations with the deploy (see [Production](#production)).

## First user

```bash
make auth-bootstrap email=you@example.com
```

This creates (or refreshes) the account, an API key and a workspace membership.
The plaintext key is printed once and only its hash is stored. The bootstrapped
account is the **platform admin** by default; `role=viewer|editor|admin` sets the
workspace membership, and `workspace_id=<uuid>` targets another workspace.

Under `AUTH_MODE=none` you need no user at all: every request is the dev principal
(the zero UUID), ACLs are effectively bypassed, and the web app works against the
demo workspace. Use a bootstrapped key when you need to test ACLs or the merge
gates.

## Running

`make dev` starts the infrastructure, the NestJS API on `:3000`, the SSR web app on
`:5173`, the admin app on `:5174` (open it as `:5173/admin`) and the ingestion
worker in watch mode. Each entrypoint can run alone:

| Target | What it runs |
| --- | --- |
| `make dev-api` | NestJS API only, watch mode (`:3000`) |
| `make dev-web` | SSR web app only (`:5173`) |
| `make dev-admin` | Admin app only (`:5174`; needs `dev-web` for `/login`) |
| `make dev-worker` | Ingestion worker only (already part of `make dev`) |
| `make dev-mcp` | MCP server over stdio; the API also serves MCP at `POST /v1/mcp` |
| `make dev-learner` | The learner process; idles unless `LEARNER_ENABLED=true` |
| `make dev-git` | The git remote on `:3002`; 404s unless `GIT_REMOTE_ENABLED=true` |

`make kill` stops this repository's dev processes and reports any listener on
`:3000`, `:5173` or `:5174` that it did not start. `make kill-all` does the same
and stops the infrastructure containers.

## Verification

```bash
make verify   # pre-push: db-generate, lint, typecheck, dependency rules, unit tests
make check    # CI: lint, typecheck, dependency rules, unit tests, build, bundle budget
make smoke    # health-check the API, web, admin and every datastore
```

`make verify` is what the pre-push hook runs. `make check` adds the build and the
web bundle budget — never run it with a dev server up, because its build rewrites
`apps/api/dist` under the running watcher and takes `:3000` and `:5173` down.

The API's live-infra suite is separate and not part of `make verify`:

```bash
bun run --filter @knowledge/api test:e2e    # needs infrastructure running
bun run --filter @knowledge/web test:e2e    # Playwright
```

A docs-only change makes `make verify` print `FULL TURBO` and exit 0: docs are not
an input to lint, typecheck or test, so that is the correct verdict rather than a
skipped gate.

## Production

The deploy is tag-driven: pushing a `v*.*.*` tag runs
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which builds the
images and rolls the release out. The values live in the GitHub `production`
environment, never in the repository; `.env.production.example` is the template
that environment must satisfy. `docker-compose.prod.yml` defines the same service
set for a Compose host.

`AUTH_MODE=api-key` is mandatory in production, and `SETTINGS_ENCRYPTION_KEY`
must be set before any provider or connector credential can be stored. Adding a
required key with no default is a breaking change: the API refuses to boot.

The promotion and rollback runbook is in [CONTRIBUTING.md](CONTRIBUTING.md#release)
(§ Release) and [CONTRIBUTING.md](CONTRIBUTING.md#rollback) (§ Rollback) — do not
restate it here. The rule that makes a rollback possible (every migration runs
against the previous release's image) is [docs/versioning.md](docs/versioning.md#rollback-and-the-expandcontract-rule).

## Troubleshooting

**`make dev` refuses to run on the production host.** `scripts/check-dev-compose.sh`
(`make check-dev-safe`, issue #1626) runs before `setup`, `dev`, `kill-all` and
every mutating `infra-*` target. It refuses with exit 2 when the `knowledge`
Compose project was created from production's compose file, or when a running
datastore's config differs from this checkout while production app containers are
present. Compose derives the
project name from the directory, so a checkout named `knowledge/` joins production
instead of starting a second stack. Run the dev stack on another machine, or give
it its own Compose project name with distinct ports and volumes.

**Every indexing job fails with `Vector dimension does not match index dimension`.**
`EMBEDDINGS_DIM` does not match the embedder's output width. Set it to the model's
real dimension (`1024` for `bge-m3`), then restart the worker.

**A port is already in use.** The dev stack wants `:3000` (API), `:5173` (web),
`:5174` (admin) and `:3002` (git remote), plus the datastore ports. `make kill`
stops the processes this repository started; a listener it reports but does not
kill belongs to something else, so stop that process or change the port.

**The stack behaves like production.** Check `scripts/check-dev-compose.sh` output
and `docker compose ps` before restarting anything; `make infra-nuke` deletes the
volumes it names, which on a shared host is the destructive answer rather than the
fix.
