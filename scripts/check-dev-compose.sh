#!/usr/bin/env bash
#
# check-dev-compose.sh — refuse to run the dev Compose stack on a host that serves
# the production stack (#1626).
#
# `docker-compose.yml` declares no project name, so Compose derives one from the
# directory it runs in. On the Mac mini the production stack already owns the
# `knowledge` project (~/Homelab/infra/knowledge/docker-compose.prod.yml), so a
# `docker compose up -d` from a `knowledge/` checkout *reconciles production*
# instead of starting a second stack: the datastores get recreated from the dev
# config, MinIO's root user changes and the live API loses S3 access. `make
# setup`, `make dev`, `infra-down`, `infra-restart` and `infra-nuke` all end in
# such a command; `make kill-all` reaches `infra-down`.
#
# This script only reads. It runs before every infra-mutating make target and
# exits 2 with an explanation instead of letting Compose touch the project.
#
# Exit codes:
#   0  the project holds no production stack — dev may proceed
#   1  Docker itself is unavailable (dev cannot run on this host anyway)
#   2  refusing: a container comes from the production compose file, or a running
#      datastore's config hash differs from this repo's docker-compose.yml while
#      production app containers are present (the MinIO credential trap)
#
# CHECK_DEV_COMPOSE_PS_FILE=<path> reads a saved listing instead of asking the
# daemon, so both branches are testable without touching a live stack. The file
# holds one container per line, tab-separated, exactly the output of:
#
#   docker ps -a --filter label=com.docker.compose.project=knowledge \
#     --format '{{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}\t{{.Label "com.docker.compose.config-hash"}}\t{{.Label "com.docker.compose.project.config_files"}}'
#
#   name  service  state  config-hash  config_files
#
# Fixture tests: scripts/check-dev-compose.test.sh.

set -euo pipefail

PROJECT=knowledge
PROD_COMPOSE_BASENAME=docker-compose.prod.yml
# App containers that only the production file creates. Their presence means the
# project is production's, even when the datastores themselves were started from
# the dev file (which is how the credential drift happened in the first place).
PROD_APP_SERVICES=' api web worker git '
# Services whose container holds data the running API signs or reads with.
DATASTORE_SERVICES=' postgres minio redis arcadedb '

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/.." && pwd)
dev_compose="$repo_root/docker-compose.yml"

# The columns read_listing() produces and every loop below parses.
ps_format='{{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}\t{{.Label "com.docker.compose.config-hash"}}\t{{.Label "com.docker.compose.project.config_files"}}'

# read_listing prints the fixture when CHECK_DEV_COMPOSE_PS_FILE is set, and the
# daemon's listing otherwise. A daemon failure is exit 1, never an empty listing:
# an empty answer would read as "no production containers" and let dev through.
read_listing() {
    if [ -n "${CHECK_DEV_COMPOSE_PS_FILE:-}" ]; then
        if [ ! -r "$CHECK_DEV_COMPOSE_PS_FILE" ]; then
            printf '✖ CHECK_DEV_COMPOSE_PS_FILE=%s is not readable.\n' "$CHECK_DEV_COMPOSE_PS_FILE" >&2
            return 1
        fi
        cat -- "$CHECK_DEV_COMPOSE_PS_FILE"
        return 0
    fi

    local err
    err=$(mktemp)
    if ! docker ps -a --filter "label=com.docker.compose.project=$PROJECT" \
        --format "$ps_format" 2>"$err"; then
        {
            printf '✖ Refusing: docker is unavailable, and the dev stack cannot run without it.\n\n'
            if [ -s "$err" ]; then
                sed 's/^/  /' "$err"
            else
                printf '  docker ps exited non-zero.\n'
            fi
        } >&2
        rm -f "$err"
        return 1
    fi
    rm -f "$err"
}

# is_prod_file answers whether a container's config_files label (comma-separated
# paths when overrides are in play) names the production compose file.
is_prod_file() {
    local path
    local IFS=,
    for path in $1; do
        case "${path##*/}" in
            "$PROD_COMPOSE_BASENAME") return 0 ;;
        esac
    done
    return 1
}

# dev_hash prints the config hash this repo's docker-compose.yml would give the
# service, in the same form the container label carries. It reads config only;
# nothing is created or started. Returns non-zero when Compose cannot answer.
dev_hash() {
    local service=$1 out
    if ! out=$(cd "$repo_root" && docker compose -f "$dev_compose" config --hash="$service" 2>/dev/null); then
        return 1
    fi
    # Compose 2.24+ prints "<service> <hash>"; a bare hash is still accepted.
    printf '%s\n' "$out" | tail -n 1 | awk '{print $NF}'
}

refuse_production_project() {
    local first=$1
    {
        printf '✖ Refusing to touch the dev Compose stack: this host already runs production in the\n'
        printf "  '%s' Compose project.\n\n" "$PROJECT"
        printf '  Containers created from %s:\n' "$PROD_COMPOSE_BASENAME"
        printf '    %s\n' "$first"
        shift
        if [ "$#" -gt 0 ]; then
            printf '    %s\n' "$@"
        fi
        cat <<'EOF'

The dev docker-compose.yml joins that project by name, so the next
`docker compose up -d` here reconciles production instead of starting a second
stack: the datastores are recreated from the dev config, MinIO's root user
changes and the live API stops being able to sign S3 requests. `make dev` also
cannot bind :5173 — the production web container owns it.

Run the dev stack on another host, or give it a separate Compose project name
with its own host ports and volumes.
EOF
    } >&2
    exit 2
}

refuse_hash_drift() {
    local first=$1
    {
        printf '✖ Refusing to touch the dev Compose stack: a running datastore was created from a\n'
        printf "  different config than this repo's docker-compose.yml, and the '%s' project holds\n" "$PROJECT"
        printf '  production app containers.\n\n'
        printf '    %s\n' "$first"
        shift
        if [ "$#" -gt 0 ]; then
            printf '    %s\n' "$@"
        fi
        cat <<'EOF'

Recreating a datastore to match the dev config would swap the credentials the live
API reads: MinIO gets the dev root user, knowledge-api-1's S3_ACCESS_KEY stops
matching and document reads start failing with InvalidAccessKeyId. A drifted
Postgres is recreated the same way — a production restart with no migration
behind it.

Run the dev stack on another host, or give it a separate Compose project name
with its own host ports and volumes.
EOF
    } >&2
    exit 2
}

listing=$(read_listing) || exit 1

prod_rows=()
prod_app_present=0

while IFS=$'\t' read -r name service state hash files; do
    [ -n "${name:-}" ] || continue

    if is_prod_file "${files:-}"; then
        prod_rows+=("$name — ${files}")
    fi

    case "$PROD_APP_SERVICES" in
        *" ${service:-} "*) prod_app_present=1 ;;
    esac
done <<< "$listing"

if [ "${#prod_rows[@]}" -gt 0 ]; then
    refuse_production_project "${prod_rows[@]}"
fi

# A dev-only host is allowed to recreate its own datastores — the trap is drift
# plus production app containers reading those datastores, so the hash check only
# runs when one is present (and costs nothing on a plain dev machine).
if [ "$prod_app_present" -eq 1 ]; then
    drift_rows=()
    while IFS=$'\t' read -r name service state hash files; do
        [ -n "${name:-}" ] || continue
        if is_prod_file "${files:-}"; then
            continue
        fi
        case "$DATASTORE_SERVICES" in
            *" ${service:-} "*) ;;
            *) continue ;;
        esac
        # Only a *running* datastore can be recreated with its live data in
        # place; an exited one carries nothing the API is using right now.
        [ "${state:-}" = "running" ] || continue
        if dev=$(dev_hash "$service"); then
            if [ "${hash:-}" != "$dev" ]; then
                drift_rows+=("$service — running $hash, dev compose $dev")
            fi
        else
            printf '⚠ could not compute the dev config hash for %s; skipping the drift check for it.\n' "$service" >&2
        fi
    done <<< "$listing"

    if [ "${#drift_rows[@]}" -gt 0 ]; then
        refuse_hash_drift "${drift_rows[@]}"
    fi
fi

printf "✔ dev compose guard: the '%s' Compose project holds no production stack — safe to proceed.\n" "$PROJECT"
