# Contributing

`plan.md` is the authoritative architecture document, `CLAUDE.md` is the agent
operating manual (commands, structure, the always-on rules), and
`docs/architecture/conventions.md` carries the full code-level rules and gotchas. This
file covers only **process**: how a change travels from a branch to production.

## Setup

```bash
make setup   # env files -> bun install -> infra -> migrations -> build
make dev     # infra + api :3000 (/docs) + web :5173 + ingestion worker
make help    # everything else
```

## Do not run the dev stack on the production host

The Mac mini that serves `knowledge.hrustalq.dev` also holds a checkout of this
repo, and the production stack there already owns the `knowledge` Docker Compose
project (`~/Homelab/infra/knowledge/docker-compose.prod.yml`). `docker-compose.yml`
declares no project name, so Compose derives one from the directory: a `make dev`
inside a `knowledge/` checkout joins that project and **reconciles production**
instead of starting a second stack. The next successful `make dev` there recreates
MinIO from the dev config (the running container is `3e822fc7…`; the dev file
hashes to `11e3b8f1…`), and the live API loses S3 access — the issue records the
failure as `InvalidAccessKeyId` on document reads. Postgres drifts too
(`7903d9c6…` against `7f36ab31…`), so it is recreated with it. Dev
cannot bind `:5173` either: the production web container owns it. `make setup`
reaches the same point through `infra-up`; `infra-down`, `infra-restart` and
`infra-nuke` stop or delete the datastores production runs on.

`scripts/check-dev-compose.sh` (`make check-dev-safe`) runs before every one of
them — the optional `infra-up-*` profiles included — and refuses with exit 2
*before* any `docker compose` command: once when a container in the project was
created from the production compose file, and once when a running datastore's
config hash differs from this repo's while production app containers (`api`,
`web`, `worker`, `git`) are present. A dev-only host with no production
containers keeps working, including a datastore it has to recreate.
`scripts/check-dev-compose.test.sh` proves both branches from saved `docker ps`
listings, without a daemon.

Run the dev stack on another machine, or give it its own Compose project name
with distinct host ports and volumes — sharing the project name is what
collides, not the images.

## Dependency install notes

Bun 1.4.5 is the package manager — pinned by `packageManager`, and by
`oven-sh/setup-bun` in CI and the `oven/bun` image in every Dockerfile. Node stays
the runtime: nothing here runs `bun test`, `bun build` or `bun` as the server.
`bun.lock` is the only lockfile, and three decisions in the root `package.json`
are deliberate:

- **`overrides`: `@fast-csv/*>@types/node` pinned to `^24`.** exceljs's fast-csv
  declares `@types/node@14` as a runtime dependency; left alone it becomes the
  hoisted `@types/node` that every buildless package typechecks against, and
  `@types/node@14` has no `import.meta.dirname`. Pin it to the version the apps use.
- **`trustedDependencies`** is the allowlist of packages whose install scripts
  run: `@prisma/client`, `@prisma/engines`, `msgpackr-extract`, `prisma`,
  `vue-demi`. Bun blocks every other postinstall, which is why `bun pm untrusted`
  is expected to answer exactly two names:
  - `@scarf/scarf` — its install script is download telemetry, collected from CI
    and image builds (#1111).
  - `onnxruntime-node` (1.31.1, #1557) — the tarball already carries every CPU
    binary this deployment's platforms need; the postinstall only downloads the
    CUDA execution-provider binaries, which neither the image nor the runner
    uses. A GPU build would move it into `trustedDependencies` in the same change.

Both are recorded here rather than as a comment in a lockfile because Bun's lock
is generated: a note added to `bun.lock` would vanish on the next install.

## Branch policy

`main` and `dev` are long-lived. Everything else is short-lived and deleted on
merge.

Work integrates on `dev` and is **promoted** to `main` by pull request; the tag is
then cut from `main`. This repo ran a single trunk until v0.6.0 and this file used
to argue against a second branch — that a `develop` branch "would add a merge hop
and a second thing to keep green without buying anything". What it buys, now that
the hop is being paid for:

1. **`main` is a record of what production has served.** Between releases `main`
   equals the deployed tag, so _what is live_ is answerable by reading a branch
   instead of diffing tags.
2. **Unreleased work no longer sits on the branch the deploy tags from.** Every
   merge to `main` used to be one `git tag` away from shipping. Shipping now takes
   an explicit promotion PR.
3. **Feature branches base on the released state** — every branch starts from a
   commit that has actually run in production.

It is still not Gitflow: there are no `release/*` branches and no parallel
supported versions. One environment, one live version, one extra hop.

| Branch                 | Purpose                                                                     |
| ---------------------- | --------------------------------------------------------------------------- |
| `main`                 | Released state. Each commit is a release or the promotion about to be one.  |
| `dev`                  | Integration. Always green. Where `## [Unreleased]` accumulates.             |
| `<type>/<slug>`        | One change. Branch from `main`, PR into `dev`.                              |
| `chore/release-vX.Y.Z` | Version bump. Branch from `dev`, PR into `dev` — see [Release](#release).   |
| `hotfix/vX.Y.Z`        | Exception only — branch from `main`, PR into `main`. See [Hotfix](#hotfix). |

Branch from `dev` instead of `main` when your work builds on something unreleased
that is already merged there. Otherwise branch from `main`: it is the last state
that ran in production, which is the honest base for a new change.

Branch names use the commit types below: `feat/confluence-incremental-pull`,
`fix/nil-uuid-workspace`, `chore/bump-turbo`, `docs/versioning`. Worktrees created
by tooling (`worktree-*`) are local scratch — rename before pushing.

Both branches are protected by repository rulesets — **"main protection"** and
**"dev protection"** — requiring a pull request, a passing `check`, and blocking
force-push and deletion. Neither has bypass actors: `main` cannot be pushed to by
anyone, including the owner. Required approvals is deliberately **0** — GitHub
forbids approving your own pull request, so requiring 1 would deadlock a solo
repository.

Squash-only is no longer convention but **enforcement**, and it differs per
branch, because `allowed_merge_methods` is evaluated against a PR's base:

- **`dev` permits only `squash`.** The PR title becomes the commit.
- **`main` permits only `merge`.** A promotion must keep `dev`'s commits reachable
  from `main`. Squashing `dev` into `main` would rewrite every SHA, leaving the two
  branches permanently diverged and every later promotion replaying released work.

That is also why nothing needs syncing back after a release: the promotion merge
commit carries `dev`'s tree onto `main` wholesale, and the next promotion PR's
merge base is the previous `dev` head, so the two branches never drift in content.
`dev` will read as "behind `main`" in GitHub's UI by one merge commit per release,
which is cosmetic — those commits contain nothing. A real back-merge is needed
only after a [hotfix](#hotfix).

## Commits

**Every commit** follows [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/),
enforced by `.husky/commit-msg` running commitlint. A commit that does not parse
is rejected locally.

```
<type>(<scope>)<!>: <subject>

<body — why, not what>

<footers>
```

- **type** — `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`,
  `chore`, `style`, `revert`.
- **scope** _(optional)_ — the area touched: `api`, `web`, `contracts`, `workflow`,
  `observability`, `mcp`, `worker`, `infra`, `deps`, or a feature slug such as
  `connectors`, `glossary`, `agents`.
- **subject** — imperative, lowercase, no trailing period, ≤ 100 chars total
  header. `feat(web): add saved filter rail`, not `feat(web): Added SavedFilterRail.`
- **`!`** — a breaking change, paired with a `BREAKING CHANGE:` footer explaining
  what a consumer must do. See [docs/versioning.md](docs/versioning.md#bump-rules)
  for what actually counts as breaking.
- **body** — this codebase documents _why_, not _what_; the diff already says what.
  A `feat` or `fix` without a body explaining the reasoning is an incomplete commit.

```
fix(api): reject nil-style uuids in workspace ids

class-validator's @IsUUID() rejects a nil uuid because the version digit must
be 1-5, so the demo workspace id was silently 400ing every seeded request.
```

## Pull requests

1. Branch from an up-to-date `main`, and **target `dev`**:
   `gh pr create --base dev`. GitHub bases a new PR on the default branch, which
   is deliberately still `main` — pass the flag, or you open a promotion PR by
   accident.
2. `make verify` passes locally (the pre-push hook runs it — `verify`, not `check`,
   because `check` rebuilds `apps/api/dist` and takes a running dev server down
   with it).
3. Add the changelog entry to `## [Unreleased]` **in this PR**, using
   [docs/templates/changelog-entry.md](docs/templates/changelog-entry.md). Skip
   only for changes that are genuinely not notable — refactors, tests, CI, silent
   dependency bumps.
4. The **PR title is the commit message**: merges into `dev` are squash-only, so
   the title must itself be a valid conventional commit header. Commits inside the
   branch are individually linted but collapse away.
5. CI (`make check`, including `build`) must be green.

## Release

Merging integrates. **Tagging deploys** — `.github/workflows/deploy.yml` triggers
on `v*.*.*` and on nothing else.

Two pull requests: the bump lands on `dev`, then `dev` is promoted to `main`. The
promotion PR therefore carries nothing of its own, which is the point — its diff
_is_ the release, and it is the last chance to read that diff whole.

```bash
# 1. dev is green and has what you want to ship
git fetch origin
git log --oneline "$(git describe --tags --abbrev=0)..origin/dev"

# 2. Pick the bump from those commits: feat! -> MINOR (pre-1.0), feat -> MINOR,
#    fix/perf -> PATCH. See docs/versioning.md.

# 3. Move [Unreleased] to the new heading, date it, update the compare links,
#    and bump the version surface listed in docs/versioning.md#known-drift:
#      apps/api/src/config/version.ts   PRODUCT_VERSION = 'X.Y.Z'
#      packages/cli/package.json        "version": "X.Y.Z"   (the one published package)
#
#    The bump travels by pull request like every other change — `dev` requires
#    one plus a passing `check`, so pushing it straight to dev is rejected.
git switch -c chore/release-vX.Y.Z origin/dev
git commit -am "chore(release): vX.Y.Z"
git push -u origin chore/release-vX.Y.Z
gh pr create --base dev --title "chore(release): vX.Y.Z" --fill   # squash when green

# 4. Promote. This PR's diff is the release; the ruleset offers only a merge
#    commit, because squashing dev into main would diverge them permanently.
git fetch origin
gh pr create --base main --head dev --title "chore(release): promote vX.Y.Z" \
  --body "Promotes vX.Y.Z to main. Tag follows."

# Before step 5, complete the one-time access policy import below when
# upgrading an environment-controlled API. The tag workflow cannot pause.

# 5. Tag the commit that LANDED ON MAIN. This is the deploy.
#    deploy.yml refuses a tag that is not an ancestor of origin/main, so a tag cut
#    from dev — or from your local release commit, whose SHA the squash rewrote —
#    fails the ancestry check only after you have pushed it and have to delete it.
git fetch origin --tags
git tag -l 'v*'                                    # confirm it does not exist
git tag -a vX.Y.Z "$(git rev-parse origin/main)" -m "vX.Y.Z"
git push origin vX.Y.Z
```

**First upgrade from the signup environment switch (#2064).** Before
step 5, follow the [pre-tag Compose procedure](docs/architecture/06-auth-acl.md#production-compose-before-tagging)
using the promoted commit. Export effective settings from the running old
API, drain writers, migrate and import once. Confirm a positive policy
revision before pushing the tag. Skip import on subsequent deployments.

Nothing is merged back afterwards: step 4's merge commit already put `dev`'s exact
tree on `main`. Do not merge features into `dev` between steps 4 and 5 — the tag
should be the commit the promotion PR was reviewed as.

Then watch the run: it builds the images in `images.yml`, syncs the Mac mini's
`.env` and Compose config, pulls/tags the images, runs the roles script and
`prisma migrate deploy`, rolls the Compose stack out, and checks loopback health
plus that `/api/docs-json` reports the tag. The same tag also
runs `publish-cli` in `deploy.yml`: it builds `packages/cli` and publishes
`@hrustalq/knowledge-cli@X.Y.Z` to npm through trusted publishing (OIDC, no stored token)
with provenance. A version mismatch stops publication. A failed publish turns
the workflow red but leaves the server rollout independent. After resolving
an npm outage, rerun the failed job and verify the version on npm.

### Publishing `@hrustalq/knowledge-cli` to npm

Trusted publishing cannot create a package: npm keeps the publisher's settings on
the package page, so the package must exist on npm before the trust relationship
can be configured (`npm/cli#8544`). That makes the **first** publish a human step,
done once, before the first tag that should ship a CLI:

```bash
bun run build --filter=@hrustalq/knowledge-cli
# --provenance=false: publishConfig.provenance is true for the CI path, and npm
# refuses automatic provenance outside a supported CI provider ("not supported
# for provider: null"), so the one local publish has to switch it off.
cd packages/cli && npm publish --access public --provenance=false   # npm login + 2FA
```

The scope has to be one your npm account can publish into. A scope you do not
belong to answers `404 Not Found` on the `PUT` (not 403), which reads like a
missing package — check with `npm org ls <scope> --json` first. `@hrustalq` is the
owner's own user scope; an npm org called `knowledge` exists and belongs to
another account, which is why the package is not `@knowledge/cli` (#1796).

Then, on npmjs.com → `@hrustalq/knowledge-cli` → Settings → Trusted publishing, add one
GitHub Actions publisher:

| Field | Value |
| ------------------ | ------------------------------------------------------------------------------------ |
| Owner / repository | `hrustalq` / `knowledge` |
| Workflow filename | `deploy.yml` (exact, case-sensitive, with the extension) |
| Environment | **blank** — `publish-cli` declares no `environment:`, so a name here refuses the OIDC token |
| Allowed actions | `npm publish` |

Do not configure it long before a tag: a newly added trusted publisher expires
unless it completes a successful publish **within 2 days**. After the first
OIDC publish, verify the result — `npm view @hrustalq/knowledge-cli version` and the
provenance attestation on the package page.

### Rollback

Code rolls back by retag. **The database stays at its current revision.**

**Before starting an environment-controlled release such as v0.85.0**,
drain traffic and follow the [access rollback checks](docs/architecture/06-auth-acl.md#rollback-without-broadening-access).
Restore the restricted old-image configuration to the deployment directory's
`.env` with mode 600. Explicitly set `AUTH_SIGNUP_ENABLED=false`,
`AUTH_REQUIRE_VERIFIED_EMAIL=true` and an empty `AUTH_DEFAULT_WORKSPACE_ID`.
The new deployment file omits the signup flag, which defaults to **open**
in the old image. Changing only `TAG` can reopen registration. Keep the old
image offline if it cannot preserve current restrictions, including pending
applicant restrictions. Verify access before restoring traffic.

```bash
ssh macmini
cd ~/Homelab/infra/knowledge
# Use the box's active Docker context; deploy.yml does too.
TAG=vX.Y.Z docker compose -f docker-compose.prod.yml up -d
```

The previously deployed release images remain tagged on the box
(`knowledge-api:vX.Y.Z`, `knowledge-api-git:vX.Y.Z`, `knowledge-web:vX.Y.Z`).

This only works because every migration is required to run against the previous
release's image — the expand/contract rule in
[docs/versioning.md](docs/versioning.md#rollback-and-the-expandcontract-rule). A
release that breaks that rule is one you cannot undo, and it must say so in the
changelog's **Operations** section before it ships.

### Hotfix

A hotfix is the one change that does **not** integrate on `dev`: it branches from
`main` and PRs straight back into `main`, skipping the queue of unreleased work.

```bash
git fetch origin
git switch -c hotfix/v0.6.1 origin/main       # or a tag, if main is mid-promotion
# fix, then:
gh pr create --base main --title "fix(api): ..." --fill
# merge (a merge commit — main permits nothing else), then tag as in Release step 5
```

Keep the branch to **one commit**: `main` does not squash, so every commit on it
survives into history.

Then back-merge, because this is the one case where `main` holds content `dev` has
never seen. Cherry-pick rather than merging `main` into `dev` — the fix is what
`dev` needs, not the release merge commits:

```bash
git switch -c chore/backport-v0.6.1 origin/dev
git cherry-pick <the hotfix commit on main>
gh pr create --base dev --title "fix(api): ... (backport)" --fill
```

Skipping the backport means the next release silently reverts the hotfix.

## Rules

1. **`dev` is always releasable**, because a promotion PR is the only gate between
   it and a tag. `main` is the released state; tagging its head is the deploy, and
   anyone may do so without asking.
2. **Squash into `dev`, merge-commit into `main`.** Both are enforced by ruleset,
   not convention. The PR title becomes history on `dev`.
3. **Every migration is expand/contract** and runnable by the previous release.
4. **A new required env var with no default is a breaking change** — `env.ts`
   validates with zod and fails fast, so a missing variable does not degrade, it
   refuses to boot. Give it a default, or write the **Operations** entry.
5. **Never commit secrets.** Production config lives in the GitHub `production`
   environment; `deploy.yml` renders `~/Homelab/infra/knowledge/.env` from it
   on every deploy, so edit the environment, not the box. Any key
   `.env.production.example` gives a value to is required: add it to the
   environment before the release that introduces it, or the deploy refuses to
   start (`scripts/env-to-github.mjs` fills it from a file).
6. **`deploy.yml` never runs on `pull_request`** — it deploys production from
   GitHub-hosted runners (Tailscale + SSH to the Mac mini) and this repo is public.
   Do not add a trigger a fork can cause.
7. **New routes need `@Access(role, source)`**, or they are authenticated-only with
   no workspace check. Test ACLs with a bootstrapped key, not in `AUTH_MODE=none`.
8. Code-level conventions — ESM `.js` suffixes, buildless package constraints, the
   module splits that keep controllers out of the worker — live in
   `docs/architecture/conventions.md`, summarised in `CLAUDE.md`. Read the manual
   before your first change and the conventions doc for the area you touch.
