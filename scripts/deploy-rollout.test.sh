#!/usr/bin/env bash
# Exercise the actual runner step over a pipe, including its SSH exit-status check.
# In CI, --compose also recreates four disposable containers across two tags.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export RUNNER_TEMP=$tmp DEPLOY_DIR=$tmp DEPLOY_HOST=fixture DEPLOY_USER=test
export TAG="test-$$-new" OLD="test-$$-old" COMPOSE_PROJECT_NAME="rollout-$$"
mkdir "$tmp/deploy"
touch "$tmp/deploy/postgres-roles.sh"
printf '%s=x\n' POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB DATABASE_URL DATABASE_OWNER_URL > "$tmp/.env"
sed -n '/- name: Pull, migrate and roll out/,/^      # The public endpoint/{
  /run: |/,$p
}' .github/workflows/deploy.yml | sed '1d;$d;s/^          //' > "$tmp/step"
cd "$tmp"

export REAL_COMPOSE=
if [[ ${1:-} == --compose ]]; then
  REAL_COMPOSE=1
  cat > docker-compose.prod.yml <<'YAML'
services:
  api: { image: "knowledge-api:${TAG}", command: sleep 300 }
  worker: { image: "knowledge-api:${TAG}", command: sleep 300 }
  git: { image: "knowledge-api-git:${TAG}", command: sleep 300 }
  web: { image: "knowledge-web:${TAG}", command: sleep 300 }
YAML
  cleanup() {
    command docker compose -f docker-compose.prod.yml down || true
    for image in knowledge-api knowledge-api-git knowledge-web; do
      command docker image rm "$image:$OLD" "$image:$TAG" || true
    done
    rm -rf "$tmp"
  }
  trap cleanup EXIT
  for tag in "$OLD" "$TAG"; do
    source=busybox:1
    if [[ $tag == "$TAG" ]]; then source=alpine:3; fi
    docker pull "$source"
    for image in knowledge-api knowledge-api-git knowledge-web; do
      docker tag "$source" "$image:$tag"
    done
  done
  TAG=$OLD docker compose -f docker-compose.prod.yml up -d
fi

ssh() {
  if [[ $scenario == truncated ]]; then cat >/dev/null; return 0; fi
  bash -s
}
curl() { echo "${!#}" >> events; [[ $scenario != unhealthy ]]; }
sleep() { :; }
docker() {
  case "$*" in
    pull*|tag*|image*|*' up -d --wait '*|*' exec '*|*' logs '*|*' ps') return 0 ;;
    *' run '*)
      echo migrate >> events
      cat >/dev/null # consume anything inherited from sh -s
      [[ $scenario != failed ]]
      return ;;
    *' up -d --remove-orphans')
      echo rollout >> events
      [[ $REAL_COMPOSE && $scenario == success ]] || return 0 ;;
    *' config --services') if [[ ! $REAL_COMPOSE ]]; then printf '%s\n' api worker git web; return; fi ;;
    *' ps -q '*)
      echo "${!#}" >> events
      if [[ ! $REAL_COMPOSE ]]; then echo "${!#}"; return; fi ;;
    inspect*)
      if [[ ! $REAL_COMPOSE ]]; then
        case "${!#}" in
          api|worker)
            if [[ $scenario == stale ]]; then echo "true knowledge-api:$OLD"
            else echo "true knowledge-api:$TAG"; fi ;;
          git) echo "true knowledge-api-git:$TAG" ;;
          web) echo "true knowledge-web:$TAG" ;;
        esac
        return
      fi ;;
    *) return 1 ;;
  esac
  command docker "$@"
}
export -f ssh docker curl sleep
export scenario
for scenario in failed truncated unhealthy stale success; do
  > events
  if bash step > output 2>&1; then
    cat output
    [[ $scenario == success ]]
  elif [[ $scenario == success ]]; then
    cat output
    exit 1
  fi
  case $scenario in
    failed) [[ $(cat events) == migrate ]] ;;
    truncated) [[ ! -s events ]] ;;
    stale) grep -q 'expected running' output ;;
    unhealthy) grep -qx 'http://127.0.0.1:3000/healthz' events ;;
    success)
      diff -u - events <<'EXPECTED'
migrate
rollout
http://127.0.0.1:3000/healthz
http://127.0.0.1:5173/
api
worker
git
web
EXPECTED
      ;;
  esac
  echo "ok $scenario"
done
