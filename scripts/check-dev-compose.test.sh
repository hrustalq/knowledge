#!/usr/bin/env bash
#
# check-dev-compose.test.sh — fixture tests for scripts/check-dev-compose.sh (#1626).
#
# No Docker daemon and no live stack are touched: each case writes a saved
# `docker ps` listing (the format the guard reads from CHECK_DEV_COMPOSE_PS_FILE)
# and puts a fake `docker` first on PATH. The fake answers only
# `compose … config --hash=<service>` — the one read the guard needs — and logs
# every call, so a case can prove the guard issued no mutating compose command
# and never asked the daemon anything.
#
# Run: scripts/check-dev-compose.test.sh

set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
GUARD="$SCRIPT_DIR/check-dev-compose.sh"
REPO_ROOT=$(cd -- "$SCRIPT_DIR/.." && pwd)
DEV_FILE="$REPO_ROOT/docker-compose.yml"
PROD_FILE=/Users/hrustalq/Homelab/infra/knowledge/docker-compose.prod.yml

# The dev compose hashes the fake answers with, and the drifted values the live
# production containers carry (from the issue). A fixture row's hash decides
# whether that case is "in step with docker-compose.yml" or "drifted".
PG_DEV=7f36ab31662c
MINIO_DEV=11e3b8f1b72f
REDIS_DEV=7483923e04ce
ARCADE_DEV=4976148ea407
PG_LIVE=7903d9c6648b
MINIO_LIVE=3e822fc784bf

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
OUT="$TMP/output.txt"
CALLS="$TMP/calls.txt"
pass=0
fail=0

ok() {
    local description=$1
    shift
    if "$@"; then
        printf 'ok   %s\n' "$description"
        pass=$((pass + 1))
    else
        printf 'FAIL %s\n' "$description"
        fail=$((fail + 1))
    fi
}

# fake_docker writes, in $1, a `docker` that answers config hashes from the
# DEV_*_HASH environment and refuses anything else — a guard that tried to
# start, stop or remove a container would fail this script, not the daemon.
fake_docker() {
    local dir=$1
    mkdir -p "$dir"
    cat >"$dir/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DEV_FAKE_DOCKER_LOG"
case " $* " in
    *" up "*|*" down "*|*" restart "*|*" stop "*|*" rm "*|*" kill "*|*" create "*|*" start "*|*" run "*|*" exec "*)
        printf 'fake docker: mutating command refused: %s\n' "$*" >&2
        exit 3
        ;;
esac
hash_arg=
for arg in "$@"; do
    case "$arg" in
        --hash=*) hash_arg=${arg#--hash=} ;;
    esac
done
if [ "${1:-}" = compose ] && [ -n "$hash_arg" ]; then
    case "$hash_arg" in
        postgres) printf 'postgres %s\n' "$DEV_POSTGRES_HASH" ;;
        minio) printf 'minio %s\n' "$DEV_MINIO_HASH" ;;
        redis) printf 'redis %s\n' "$DEV_REDIS_HASH" ;;
        arcadedb) printf 'arcadedb %s\n' "$DEV_ARCADE_HASH" ;;
        *) printf 'fake docker: unknown service %s\n' "$hash_arg" >&2; exit 1 ;;
    esac
    exit 0
fi
printf 'fake docker: the guard must only read config hashes; called: %s\n' "$*" >&2
exit 3
FAKE
    chmod +x "$dir/docker"
}

# broken_docker simulates a host where the CLI exists but the daemon does not.
broken_docker() {
    local dir=$1
    mkdir -p "$dir"
    cat >"$dir/docker" <<'FAKE'
#!/usr/bin/env bash
printf 'Cannot connect to the Docker daemon at unix:///nonexistent.sock. Is the docker daemon running?\n' >&2
exit 1
FAKE
    chmod +x "$dir/docker"
}

# row prints one `docker ps -a` line in the guard's format.
row() {
    printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5"
}

# run_guard executes the guard against a fixture ($1) and fake bin dir ($2),
# leaving its output in $OUT and exit status in $CODE.
run_guard() {
    local fixture=$1 bin=$2
    : >"$CALLS"
    env \
        DEV_FAKE_DOCKER_LOG="$CALLS" \
        DEV_POSTGRES_HASH="$PG_DEV" \
        DEV_MINIO_HASH="$MINIO_DEV" \
        DEV_REDIS_HASH="$REDIS_DEV" \
        DEV_ARCADE_HASH="$ARCADE_DEV" \
        CHECK_DEV_COMPOSE_PS_FILE="$fixture" \
        DOCKER_HOST="unix://$TMP/absent.sock" \
        PATH="$bin:$PATH" \
        "$GUARD" >"$OUT" 2>&1
    CODE=$?
}

# only_read_calls passes when every docker invocation in this case was a bare
# `compose … config --hash=<service>` — no up/down/restart/stop/rm, and no
# mutating verb hiding beside a --hash argument.
only_read_calls() {
    [ ! -s "$CALLS" ] && return 0
    ! grep -qvE '^compose .* config --hash=[a-z]+$' "$CALLS"
}

say() { printf '%s\n' "$*"; }

FAKE_BIN="$TMP/fake"
BROKEN_BIN="$TMP/broken"
fake_docker "$FAKE_BIN"
broken_docker "$BROKEN_BIN"

# ---------------------------------------------------------------- case 1
say '— production compose file in the project'
FIXTURE="$TMP/prod.tsv"
: >"$FIXTURE"
row knowledge-api-1 api running f3cf40715d71 "$PROD_FILE" >>"$FIXTURE"
row knowledge-postgres-1 postgres running "$PG_LIVE" "$PROD_FILE" >>"$FIXTURE"
row knowledge-minio-init-1 minio-init exited a7aede3258f1 "$PROD_FILE" >>"$FIXTURE"

run_guard "$FIXTURE" "$FAKE_BIN"
ok 'production config file → exit 2' [ "$CODE" -eq 2 ]
ok 'names the container (knowledge-api-1)' grep -q 'knowledge-api-1' "$OUT"
ok 'names the production compose file' grep -q 'docker-compose.prod.yml' "$OUT"
ok 'counts an exited production container too' grep -q 'knowledge-minio-init-1' "$OUT"
ok 'points at another host / a separate project' grep -q 'another host' "$OUT"
ok 'reads config only — no mutating compose call' only_read_calls

# ---------------------------------------------------------------- case 2
say '— clean project, every datastore in step with the dev file'
FIXTURE="$TMP/clean.tsv"
: >"$FIXTURE"
row knowledge-postgres-1 postgres running "$PG_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-minio-1 minio running "$MINIO_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-redis-1 redis running "$REDIS_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-arcadedb-1 arcadedb running "$ARCADE_DEV" "$DEV_FILE" >>"$FIXTURE"

run_guard "$FIXTURE" "$FAKE_BIN"
ok 'clean dev project → exit 0' [ "$CODE" -eq 0 ]
ok 'says it is safe to proceed' grep -q 'safe to proceed' "$OUT"
ok 'reads config only — no mutating compose call' only_read_calls

# ---------------------------------------------------------------- case 2b
say '— production app containers present, every datastore in step'
FIXTURE="$TMP/prod-clean.tsv"
: >"$FIXTURE"
row knowledge-api-1 api running f3cf40715d71 "$DEV_FILE" >>"$FIXTURE"
row knowledge-web-1 web running 7c0e6b694ebe "$DEV_FILE" >>"$FIXTURE"
row knowledge-postgres-1 postgres running "$PG_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-minio-1 minio running "$MINIO_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-redis-1 redis running "$REDIS_DEV" "$DEV_FILE" >>"$FIXTURE"
row knowledge-arcadedb-1 arcadedb running "$ARCADE_DEV" "$DEV_FILE" >>"$FIXTURE"

run_guard "$FIXTURE" "$FAKE_BIN"
ok 'prod app + matching hashes → exit 0' [ "$CODE" -eq 0 ]
ok 'hashed every datastore' [ "$(grep -c -- '--hash=' "$CALLS")" -eq 4 ]
ok 'reads config only — no mutating compose call' only_read_calls

# ---------------------------------------------------------------- case 3
say '— hash drift with production app containers present'
FIXTURE="$TMP/drift-prod.tsv"
: >"$FIXTURE"
row knowledge-api-1 api running f3cf40715d71 "$DEV_FILE" >>"$FIXTURE"
row knowledge-postgres-1 postgres running "$PG_LIVE" "$DEV_FILE" >>"$FIXTURE"
row knowledge-minio-1 minio running "$MINIO_LIVE" "$DEV_FILE" >>"$FIXTURE"
row knowledge-redis-1 redis running "$REDIS_DEV" "$DEV_FILE" >>"$FIXTURE"

run_guard "$FIXTURE" "$FAKE_BIN"
ok 'drift + production app container → exit 2' [ "$CODE" -eq 2 ]
ok 'names the drifted service (postgres)' grep -q 'postgres' "$OUT"
ok 'quotes the running hash' grep -q "$PG_LIVE" "$OUT"
ok 'quotes the dev compose hash' grep -q "$PG_DEV" "$OUT"
ok 'names the MinIO credential trap' grep -q 'S3_ACCESS_KEY' "$OUT"
ok 'reads config only — no mutating compose call' only_read_calls

# ---------------------------------------------------------------- case 4
say '— hash drift on a dev-only project'
FIXTURE="$TMP/drift-dev.tsv"
: >"$FIXTURE"
row knowledge-postgres-1 postgres running "$PG_LIVE" "$DEV_FILE" >>"$FIXTURE"
row knowledge-minio-1 minio running "$MINIO_LIVE" "$DEV_FILE" >>"$FIXTURE"

run_guard "$FIXTURE" "$FAKE_BIN"
ok 'drift without production app containers → exit 0' [ "$CODE" -eq 0 ]
ok 'says it is safe to proceed' grep -q 'safe to proceed' "$OUT"
ok 'never hashed anything (no production app to protect)' [ ! -s "$CALLS" ]

# ---------------------------------------------------------------- case 5
say '— project has no containers'
FIXTURE="$TMP/empty.tsv"
: >"$FIXTURE"
run_guard "$FIXTURE" "$FAKE_BIN"
ok 'no containers → exit 0' [ "$CODE" -eq 0 ]
ok 'never hashed anything' [ ! -s "$CALLS" ]

# ---------------------------------------------------------------- case 6
say '— docker itself is unavailable'
run_guard "" "$BROKEN_BIN"
ok 'docker unavailable → exit 1' [ "$CODE" -eq 1 ]
ok 'quotes the daemon error' grep -q 'Cannot connect to the Docker daemon' "$OUT"

# ---------------------------------------------------------------- summary
say ''
if [ "$fail" -eq 0 ]; then
    printf '✔ %d cases passed\n' "$pass"
    exit 0
fi
printf '✖ %d passed, %d failed\n' "$pass" "$fail"
exit 1
