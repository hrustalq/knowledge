# Dynamic Knowledge Platform — developer commands
# Usage: make help
SHELL := /bin/bash
.DEFAULT_GOAL := help

API := bun run --filter @knowledge/api
WEB := bun run --filter @knowledge/web
ADMIN := bun run --filter @knowledge/admin
# Runs a binary from apps/api's own node_modules (the local Prisma CLI), with
# that package as the working directory. `--no-install` keeps a missing CLI a
# failure instead of a download of whatever version npm currently serves.
API_EXEC := bunx --no-install --cwd apps/api
COMPOSE := docker compose
# The dev stack is the base file plus the dev overlay: since #1705 the base
# publishes no datastore host ports, and docker-compose.dev.yml carries them
# for dev. Every infra target names the same pair, or a `down` would leave the
# overlay's mappings unmanaged.
DEV_COMPOSE := $(COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml
ENV_FILES := .env apps/api/.env
# The Bun version CI and the Dockerfiles pin; printed by `bun-check`.
BUN_PIN := $(shell sed -n 's/.*"packageManager": *"\([^"]*\)".*/\1/p' package.json)

# ---------------------------------------------------------------- meta

.PHONY: help
help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_/-]+:.*##' $(MAKEFILE_LIST) | \
	    awk 'BEGIN {FS = ":.*##"} {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

# ---------------------------------------------------------------- preflight

# Both preflights are cheap and run before anything that could damage this host
# (the Mac mini also serves production — see check-dev-safe) or fail obscurely
# (Bun missing).
.PHONY: bun-check
bun-check: ## Check Bun is installed and print the version package.json pins
	@if command -v bun >/dev/null 2>&1; then \
	    echo "✔ bun $$(bun --version) — package.json pins $(BUN_PIN)"; \
	else \
	    echo "✖ bun not found on PATH — install it with 'brew install bun' ($(BUN_PIN) is what this repo pins)"; \
	    exit 1; \
	fi

# Docker Compose derives the project name from the checkout's directory, so on
# this host `make dev` would reconcile the production stack in the `knowledge`
# project (#1626). The guard reads `docker ps` and refuses with exit 2 before any
# mutating compose command runs.
.PHONY: check-dev-safe
check-dev-safe: ## Refuse dev/infra targets when `knowledge` is the production Compose project (#1626)
	@scripts/check-dev-compose.sh

.PHONY: setup
setup: check-dev-safe bun-check env-init ## First-time setup: env files, deps, infra, migrations, build
	bun install
	$(MAKE) infra-up
	$(MAKE) db-migrate
	bun run build
	@echo "✔ Setup complete. Run 'make dev' — starts infra + api + web + worker."

# ---------------------------------------------------------------- dev

# Dev talks to intranet services (Confluence/Jira connectors) whose TLS chain is signed by a
# corporate CA that lives in the OS keychain and not in Node's bundled root store, which shows
# up as UNABLE_TO_VERIFY_LEAF_SIGNATURE. --use-system-ca adds the system trust store on top of
# the bundled roots — unlike NODE_TLS_REJECT_UNAUTHORIZED=0 it still verifies the chain.
# Node < 22.15 aborts on an unknown NODE_OPTIONS flag, so probe once and add nothing if absent.
DEV_NODE_OPTIONS := $(NODE_OPTIONS) $(shell node -e 'process.exit(process.allowedNodeEnvironmentFlags.has("--use-system-ca") ? 0 : 1)' 2>/dev/null && echo --use-system-ca)
# The system store does not help when a server sends only its leaf certificate and leaves the
# intermediate to AIA fetching (confluence.rolf.ru does exactly that): nothing is missing from
# the roots, the chain to them is just unbuildable. certs/extra-ca.pem carries those issuers.
CA_BUNDLE := $(wildcard certs/extra-ca.pem)
DEV_ENV := NODE_OPTIONS="$(strip $(DEV_NODE_OPTIONS))" $(if $(CA_BUNDLE),NODE_EXTRA_CA_CERTS="$(CURDIR)/$(CA_BUNDLE)")

.PHONY: dev
dev: check-dev-safe bun-check infra-up ## Start EVERYTHING for dev: infra containers + api (:3000) + web (:5173) + admin (:5174, open :5173/admin) + worker, watch mode
	$(DEV_ENV) bunx --no-install turbo run dev dev:worker

.PHONY: dev-api
dev-api: ## Run only the NestJS API in watch mode
	$(DEV_ENV) $(API) dev

.PHONY: dev-web
dev-web: ## Run only the SSR frontend in dev mode
	$(DEV_ENV) $(WEB) dev

.PHONY: dev-admin
dev-admin: ## Run only the admin console (#1236) on :5174; open it as :5173/admin (needs dev-web for /login)
	$(DEV_ENV) $(ADMIN) dev

.PHONY: dev-worker
dev-worker: ## Run only the ingestion worker in watch mode (already part of 'make dev')
	$(DEV_ENV) $(API) dev:worker

.PHONY: dev-learner
dev-learner: ## Run the learner (#305) in watch mode; idles unless LEARNER_ENABLED=true (needs infra up)
	$(DEV_ENV) $(API) dev:learner

.PHONY: dev-git
dev-git: ## Run the git remote (#636) on :3002 in watch mode; 404s unless GIT_REMOTE_ENABLED=true (needs infra up + git)
	$(DEV_ENV) $(API) dev:git

.PHONY: dev-mcp
dev-mcp: ## Run the MCP server (stdio) in watch mode (needs infra up)
	$(DEV_ENV) $(API) dev:mcp

.PHONY: ca-add
ca-add: ## Add a host's missing TLS intermediate to certs/extra-ca.pem: make ca-add host=confluence.rolf.ru
	@[ -n "$(host)" ] || { echo "Usage: make ca-add host=<hostname>"; exit 1; }
	@node scripts/ca-add.mjs $(host)

.PHONY: kill
# The `(\.js)?` groups are load-bearing: nest is invoked as `nest.js start` and
# its --entryFile children run as `dist/worker.main` with no suffix, so the
# stricter patterns matched only turbo and left every watcher and worker alive.
# Survivors kept serving stale code and silently re-indexed under an old recipe.
kill: ## Kill all dev processes of this repo (api, web, admin, worker, mcp, turbo, prisma studio)
	@killed=0; \
	for pid in $$(pgrep -f 'nest(\.js)? start|turbo|dist/main(\.js)?|dist/worker\.main(\.js)?|dist/mcp\.main(\.js)?|node server|vite/bin/vite|prisma studio' 2>/dev/null); do \
	    [ "$$pid" = "$$$$" ] && continue; \
	    cwd=$$(lsof -a -p $$pid -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'); \
	    case "$$cwd" in \
	        $(CURDIR)*) cmd=$$(ps -p $$pid -o command= | cut -c1-60); \
	            kill $$pid 2>/dev/null && killed=$$((killed+1)) && echo "· killed $$pid  $$cmd";; \
	    esac; \
	done; \
	echo "✔ killed $$killed process(es)"; \
	for port in 3000 5173 5174; do \
	    pid=$$(lsof -tiTCP:$$port -sTCP:LISTEN 2>/dev/null | head -1); \
	    [ -n "$$pid" ] && echo "⚠ port $$port still in use by PID $$pid (not started from this repo — not killed)"; \
	done; true

.PHONY: kill-all
kill-all: check-dev-safe kill infra-down ## Kill dev processes AND stop infra containers

.PHONY: build
build: ## Build all apps and packages
	bun run build

.PHONY: lint
lint: ## Lint all workspaces and reject new complex conditionals
	bun run lint

.PHONY: lint-conditionals-baseline
lint-conditionals-baseline: ## Drop fixed conditional-style baseline entries (never adds or grows)
	bun run lint:conditionals:baseline

.PHONY: typecheck
typecheck: ## Typecheck all workspaces
	bun run typecheck

.PHONY: test
test: ## Run the vitest unit suites (e2e needs infra: $(API) test:e2e)
	bun run test

.PHONY: deps
deps: ## Validate the dependency graph (process boundaries, layering, cycles)
	bun run depcruise

.PHONY: deps-baseline
deps-baseline: ## Re-record apps/web's known violations (shrink-only: never grows)
	$(WEB) depcruise:baseline

.PHONY: deps-graph
deps-graph: ## Render dependency graphs to apps/*/dependency-graph.svg (needs graphviz)
	$(API) depcruise:graph
	$(WEB) depcruise:graph

.PHONY: verify
verify: bun-check db-generate lint typecheck deps test ## Pre-push gate: everything in `check` except build and its bundle budget (.husky/pre-push)

.PHONY: bundle-budget
bundle-budget: ## Fail if a web entry's initial, uncompressed JS exceeds its budget (the reader per view: share, site)
	$(WEB) check:bundle

.PHONY: check
check: bun-check lint typecheck deps test build bundle-budget ## Lint + typecheck + dependency rules + tests + build + bundle budget (CI gate)

.PHONY: backtest
backtest: ## Retrieval, pipeline and conversation backtests. ARGS="--conversation retention-resume.json" | "--generate --limit 120" | "--report" | "--export-feedback --workspace <id> --out fb.ndjson" | "--feedback fb.ndjson --k 10" | "--captures --workspace <id>" | "--learner"
	@# Runs the built output rather than the source: Node's type stripping emits
	@# no decorator metadata, and Nest's DI needs it to construct SearchService.
	$(API) build
	cd apps/api && node dist/scripts/backtest.main.js $(ARGS)

.PHONY: tune
tune: ## Propose search knobs (rrfK, trust weights) and capture thresholds from the backtest datasets; writes no setting (#305). ARGS="--workspace <id>" | "--feedback fb.ndjson"
	$(API) build
	cd apps/api && node dist/scripts/backtest.main.js --tune $(ARGS)

.PHONY: collab-load
collab-load: ## Shared-draft load test against running APIs (#80). ARGS="--docs 50 --peers 5 --seconds 60 --api http://localhost:3000,http://localhost:3001"
	cd apps/api && node test/collab-load.ts $(ARGS)

.PHONY: graph-live-backfill
graph-live-backfill: ## One-time (#83, #81): stamp each page's live revision and valid time in ArcadeDB/OpenSearch. ARGS="--workspace <id>" | "--dry-run"
	$(API) build
	cd apps/api && node dist/scripts/graph-live-backfill.main.js $(ARGS)

.PHONY: page-links-backfill
page-links-backfill: ## One-time (#673): record the links on every page's indexed head, for backlinks. ARGS="--workspace <id>" | "--dry-run"
	$(API) build
	cd apps/api && node dist/scripts/page-links-backfill.main.js $(ARGS)

.PHONY: code-edges-rebuild
code-edges-rebuild: ## One-time (#1708): sweep pre-5.2 code edges and rebuild every connector's set. ARGS="--workspace <id>" | "--dry-run"
	$(API) build
	cd apps/api && node dist/scripts/code-edges-rebuild.main.js $(ARGS)

.PHONY: clean
clean: ## Remove build artifacts and turbo cache
	rm -rf .turbo apps/api/dist apps/web/dist apps/admin/dist
	@echo "✔ Cleaned (node_modules kept; use 'make clean-all' to drop them)"

.PHONY: clean-all
clean-all: clean ## Also remove node_modules everywhere
	rm -rf node_modules apps/*/node_modules packages/*/node_modules

# ---------------------------------------------------------------- api client generation

.PHONY: api-schema
api-schema: ## Generate the OpenAPI schema from the NestJS app -> apps/api/openapi.json (no server needed)
	$(API) generate:contract-schemas
	$(API) build
	node --env-file=apps/api/.env apps/api/dist/scripts/generate-openapi.main.js --out apps/api/openapi.json

.PHONY: api-client
api-client: api-schema docs-reference ## Regenerate the typed client both web apps share: schema -> openapi-typescript -> packages/api-client/src/schema.d.ts
	bun run --filter @knowledge/api-client generate
	$(WEB) typecheck
	$(ADMIN) typecheck
	@echo "✔ typed client regenerated — commit apps/api/openapi.json + packages/api-client/src/schema.d.ts + reference.generated.json"

.PHONY: docs-reference
docs-reference: ## Regenerate the docs page's endpoint + MCP tables from openapi.json, the controllers and mcp.service.ts
	$(WEB) generate:docs

# ---------------------------------------------------------------- infra (docker)

.PHONY: infra-up
infra-up: check-dev-safe ## Start postgres, minio (+bucket init), redis, arcadedb
	$(DEV_COMPOSE) up -d
	$(DEV_COMPOSE) ps

.PHONY: infra-up-opensearch
infra-up-opensearch: check-dev-safe ## Start infra INCLUDING the optional OpenSearch BM25 node (set FULLTEXT_PROVIDER=opensearch)
	$(DEV_COMPOSE) --profile opensearch up -d
	$(DEV_COMPOSE) --profile opensearch ps

.PHONY: infra-up-mailpit
infra-up-mailpit: check-dev-safe ## Start infra INCLUDING the optional Mailpit catcher (:1025 SMTP, :8025 inbox; set MAIL_TRANSPORT=smtp)
	$(DEV_COMPOSE) --profile mailpit up -d
	$(DEV_COMPOSE) --profile mailpit ps

.PHONY: infra-up-keycloak
infra-up-keycloak: check-dev-safe ## Start infra INCLUDING the optional Keycloak OpenID provider (:8180; set AUTH_SSO_ENABLED + AUTH_MODE=api-key)
	$(DEV_COMPOSE) --profile keycloak up -d
	$(DEV_COMPOSE) --profile keycloak ps

.PHONY: infra-up-gotenberg
infra-up-gotenberg: check-dev-safe ## Start infra INCLUDING the optional Gotenberg PDF converter (:3100; set GOTENBERG_URL=http://localhost:3100)
	$(DEV_COMPOSE) --profile gotenberg up -d
	$(DEV_COMPOSE) --profile gotenberg ps

.PHONY: infra-up-searxng
infra-up-searxng: check-dev-safe ## Start infra INCLUDING the optional SearXNG web-search node (set WEB_SEARCH_URL + WEB_ACCESS_MODE)
	$(DEV_COMPOSE) --profile searxng up -d
	$(DEV_COMPOSE) --profile searxng ps

.PHONY: infra-down
infra-down: check-dev-safe ## Stop infra containers (volumes kept)
	$(DEV_COMPOSE) down

.PHONY: infra-restart
infra-restart: check-dev-safe ## Restart infra containers
	$(DEV_COMPOSE) restart

.PHONY: infra-ps
infra-ps: ## Show infra container status
	$(DEV_COMPOSE) ps

.PHONY: infra-logs
infra-logs: ## Tail infra logs (S=service to filter, e.g. make infra-logs S=arcadedb)
	$(DEV_COMPOSE) logs -f $(S)

.PHONY: infra-nuke
infra-nuke: check-dev-safe ## DESTRUCTIVE: stop infra and delete ALL data volumes (pg, minio, arcade)
	@read -p "This deletes ALL local data (Postgres, MinIO, ArcadeDB). Type 'yes' to continue: " a && [ "$$a" = "yes" ]
	$(DEV_COMPOSE) down -v

# ---------------------------------------------------------------- database (postgres / prisma)

.PHONY: db-migrate
db-migrate: ## Apply pending migrations to the local DB (creates one if schema drifted)
	$(API_EXEC) prisma migrate dev

.PHONY: db-migrate-new
db-migrate-new: ## Prepare a named migration: make db-migrate-new name=add_tags
	@[ -n "$(name)" ] || (echo "Usage: make db-migrate-new name=<migration_name>"; exit 1)
	$(API_EXEC) prisma migrate dev --name $(name)

.PHONY: db-migrate-deploy
db-migrate-deploy: ## Apply committed migrations only (no generation) — prod-style
	$(API_EXEC) prisma migrate deploy

.PHONY: db-migrate-status
db-migrate-status: ## Show migration status vs local DB
	$(API_EXEC) prisma migrate status

.PHONY: db-generate
db-generate: ## Regenerate the Prisma client from schema.prisma
	$(API_EXEC) prisma generate

.PHONY: db-reset
db-reset: ## DESTRUCTIVE: drop & recreate DB, replay all migrations
	$(API_EXEC) prisma migrate reset --force

.PHONY: db-studio
db-studio: ## Open Prisma Studio on the local DB
	$(API_EXEC) prisma studio

.PHONY: mail-test
mail-test: ## Send one message through MAIL_TRANSPORT and report the result: make mail-test to=you@x.dev
	@[ -n "$(to)" ] || (echo "Usage: make mail-test to=<email>"; exit 1)
	$(API) build >/dev/null
	node --env-file=apps/api/.env apps/api/dist/scripts/send-test-mail.main.js --to $(to)

.PHONY: auth-bootstrap
auth-bootstrap: ## Phase 5: create user + API key + workspace membership: make auth-bootstrap email=you@x.dev [workspace_id=<uuid>] [role=admin] [operator=true]
	@[ -n "$(email)" ] || (echo "Usage: make auth-bootstrap email=<email> [workspace_id=] [role=] [operator=]"; exit 1)
	$(API) build >/dev/null
	node --env-file=apps/api/.env apps/api/dist/scripts/bootstrap-auth.main.js --email $(email) \
	    $(if $(workspace_id),--workspace-id $(workspace_id),) $(if $(role),--role $(role),) $(if $(operator),--operator $(operator),)

.PHONY: db-psql
db-psql: ## Open a psql shell in the postgres container
	$(COMPOSE) exec postgres psql -U knowledge knowledge

.PHONY: redis-cli
redis-cli: ## Open redis-cli in the redis container
	$(COMPOSE) exec redis redis-cli

# ---------------------------------------------------------------- graph (arcadedb)

.PHONY: arcade-check
arcade-check: ## Verify ArcadeDB is up and list schema types
	@curl -sf -u root:playwithdata -X POST http://localhost:2480/api/v1/query/knowledge \
	    -H 'Content-Type: application/json' \
	    -d '{"language":"sql","command":"SELECT name FROM schema:types"}' | head -c 2000; echo

.PHONY: arcade-studio
arcade-studio: ## Open ArcadeDB Studio in the browser (root/playwithdata)
	open http://localhost:2480

.PHONY: minio-console
minio-console: ## Open the MinIO console in the browser (minioadmin/minioadmin)
	open http://localhost:9001

# ---------------------------------------------------------------- env vars

.PHONY: env-init
env-init: ## Create .env files from .env.example where missing (never overwrites)
	@for f in $(ENV_FILES); do \
	    if [ -f $$f ]; then echo "· $$f exists — skipped"; \
	    else cp .env.example $$f && echo "✔ created $$f"; fi; \
	done

.PHONY: env-generate
env-generate: ## Regenerate .env files from .env.example (backs up existing to *.bak)
	@for f in $(ENV_FILES); do \
	    [ -f $$f ] && cp $$f $$f.bak && echo "· backed up $$f -> $$f.bak"; \
	    cp .env.example $$f && echo "✔ wrote $$f"; \
	done

.PHONY: env-check
env-check: ## Check .env files: missing/extra keys vs .env.example, empty required values
	@status=0; \
	example_keys=$$(grep -E '^[A-Z0-9_]+=' .env.example | cut -d= -f1 | sort); \
	for f in $(ENV_FILES); do \
	    if [ ! -f $$f ]; then echo "✖ $$f missing (run 'make env-init')"; status=1; continue; fi; \
	    file_keys=$$(grep -E '^[A-Z0-9_]+=' $$f | cut -d= -f1 | sort); \
	    missing=$$(comm -23 <(echo "$$example_keys") <(echo "$$file_keys")); \
	    extra=$$(comm -13 <(echo "$$example_keys") <(echo "$$file_keys")); \
	    [ -n "$$missing" ] && { echo "✖ $$f missing keys:"; echo "$$missing" | sed 's/^/    /'; status=1; }; \
	    [ -n "$$extra" ] && { echo "· $$f extra keys (ok):"; echo "$$extra" | sed 's/^/    /'; }; \
	    empty=$$(grep -E '^(DATABASE_URL|REDIS_URL|S3_ENDPOINT|S3_ACCESS_KEY|S3_SECRET_KEY|S3_BUCKET|ARCADE_URL|ARCADE_DB|ARCADE_USER|ARCADE_PASSWORD)=$$' $$f | cut -d= -f1); \
	    [ -n "$$empty" ] && { echo "✖ $$f required keys with empty values:"; echo "$$empty" | sed 's/^/    /'; status=1; }; \
	    [ $$status -eq 0 ] && echo "✔ $$f OK"; \
	done; exit $$status

.PHONY: env-validate
env-validate: ## Validate apps/api/.env against the API's zod schema (fail-fast boot check)
	@cd apps/api && node --env-file=.env -e "import('./dist/config/env.js').then(m => { m.validateEnv(process.env); console.log('✔ apps/api/.env passes zod validation'); }).catch(e => { console.error(e.message); process.exit(1); })"

# ---------------------------------------------------------------- smoke / e2e

.PHONY: smoke
smoke: ## Quick health check: api /docs, web /, admin, arcadedb, minio, postgres, redis, searxng, mailpit
	@curl -sfo /dev/null http://localhost:3000/docs   && echo "✔ api      :3000/docs"   || echo "✖ api      :3000 (make dev-api)"
	@curl -sfo /dev/null http://localhost:5173/       && echo "✔ web      :5173"        || echo "✖ web      :5173 (make dev-web)"
	@curl -sfo /dev/null http://localhost:5174/admin/ && echo "✔ admin    :5174/admin"  || echo "✖ admin    :5174 (make dev-admin)"
	@curl -sfo /dev/null http://localhost:2480/api/v1/ready && echo "✔ arcadedb :2480" || echo "✖ arcadedb :2480 (make infra-up)"
	@curl -sfo /dev/null http://localhost:9000/minio/health/ready && echo "✔ minio    :9000" || echo "✖ minio    :9000 (make infra-up)"
	@$(COMPOSE) exec -T postgres pg_isready -U knowledge >/dev/null 2>&1 && echo "✔ postgres :5432" || echo "✖ postgres :5432 (make infra-up)"
	@$(COMPOSE) exec -T redis redis-cli ping >/dev/null 2>&1 && echo "✔ redis    :6379" || echo "✖ redis    :6379 (make infra-up)"
	@# Queries the JSON API, not just the port: SearXNG ships with json off, and an
	@# instance answering HTML to every API call looks exactly like a broken integration.
	@curl -sf "http://localhost:8888/search?q=ping&format=json" >/dev/null 2>&1 && echo "✔ searxng  :8888 (json)" || echo "- searxng  :8888 optional (make infra-up-searxng)"
	@curl -sfo /dev/null http://localhost:8025/livez 2>&1 && echo "✔ mailpit  :8025" || echo "- mailpit  :8025 optional (make infra-up-mailpit)"
	@curl -sfo /dev/null http://localhost:3100/health 2>&1 && echo "✔ gotenberg :3100" || echo "- gotenberg :3100 optional (make infra-up-gotenberg)"
	@curl -sfo /dev/null http://localhost:8180/realms/knowledge/.well-known/openid-configuration 2>&1 && echo "✔ keycloak :8180" || echo "- keycloak :8180 optional (make infra-up-keycloak)"
