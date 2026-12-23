# One disposable gVisor sandbox per skill invocation

**Status on December 23, 2026.** The standalone job is implemented. Real
confinement is unverified. Keep dispatch disabled. The API includes the
[broker](19-skill-script-contract.md#broker-and-reservations-1929) with no
configured peer. No agent or MCP execution tools are registered. The
ingestion worker and connector host have no runner integration.

## Build and test without a guest

Use Node 24 and the repository's pinned Bun from a clean checkout. Run from
the repository root with `SKILL_RUNNER_REAL` unset.

```sh
bun install --frozen-lockfile
bunx --no-install --cwd apps/api tsc -p runner/tsconfig.json
(cd apps/api && node_modules/.bin/oxlint -c oxlint.json runner/*.ts test/skill-runner*.ts)
bunx --no-install --cwd apps/api vitest run test/skill-runner.spec.ts \
  test/skill-runner-isolation.spec.ts test/skill-runner-runtime.spec.ts
```

The dedicated compiler target emits `apps/api/runner/dist/runner/main.js`.
It shares the pure package validators and existing dependencies. No Nest
entrypoint imports the runner and the API build excludes it. Run these
compiler and lint commands separately from `make verify`. Vitest includes
the default specs in the normal suite.

## Broker wire format

[SkillRunnerClient](../../apps/api/src/skill-packages/skill-runner-client.ts)
expects a dedicated TLS 1.3 peer authenticated by a server-owned CA and
hostname. Each connection must forward one job, propagate cancellation and
close its output after the reply. The client supplies a separate HMAC for
request authentication. There is no endpoint setting or live TLS adapter
in this release. The broker spec uses an in-memory duplex stream and the
production frame receiver with a fake executor. Real TLS and confinement
still require separate verification.

Use an authenticated, confidential duplex channel with a verified server
identity, for example a pinned SSH host key and a restricted forced command
running the job without a PTY. A separate 32-byte HMAC key authenticates the
request. No generic shell, forwarding, runtime access, caller-supplied command,
environment or arguments are part of that channel. A fresh process accepts
one frame on stdin and writes one reply on stdout. Keep stdin open until the
reply. The transport must propagate disconnects by closing stdin. Any further
input (including one cancel byte), EOF, SIGHUP, SIGINT or SIGTERM cancels work.
Discard a reply after cancellation. Never log the channel contents.

All integers are unsigned big-endian. See [the encoder used by tests](../../apps/api/test/skill-runner-fixture.ts)
and [the receiver](../../apps/api/runner/protocol.ts).

| Bytes | Request |
| --- | --- |
| 4 | Body length, at most 4 + 2 MiB + 16 MiB. The receiver checks it before allocating the body. The whole frame must arrive within 10 seconds. |
| 24 | Invocation ID, consisting of 8 bytes of Unix milliseconds followed by 16 cryptographically random bytes. |
| 32 | HMAC-SHA256 of UTF-8 `knowledge.skill.v1`, one NUL byte, the length and ID exactly as transmitted, then the complete body. |
| Body | Four-byte metadata length, at most 2 MiB of metadata, then each file's exact raw bytes in manifest order, with no separators or padding. |

Metadata is UTF-8 compact ECMAScript `JSON.stringify` output. It contains all
fields of the resolved `SkillScriptRequest`, with each resource represented
as `{"file":descriptor}`. The descriptor's size delimits its bytes. The runner
authenticates before decoding, rejects unknown fields and duplicate keys,
rebuilds the complete tree from those bytes and compares the six descriptor
fields, digest, selected entry and interpreter. Only the checked copies reach
the fresh package directory. All four caller options must already be present.

The receiver accepts timestamps within 30 seconds of its clock and exclusively
creates a marker named by the full hex ID before launch. Keep one persistent
ledger for the key across processes and restarts. Do not share a key across
independent ledgers. Synchronize clocks. Prune only expired markers outside
the acceptance window with margin for clock changes, or retire them with
the key. Monitor inode capacity. Lost replies have unknown execution status.
Deduplicate on the broker and never automatically retry with a new ID.

A reply is a four-byte length followed by compact UTF-8 JSON for
`SkillScriptResult`. Bound it to 192 KiB before decoding. Decode each
`bytes` field from canonical padded base64 to `Uint8Array`, then apply
`parseSkillScriptResult` with the original budget. Treat both streams as
untrusted even on success. Mask and wrap before presenting any model text.
Exit codes 0–255 belong to the guest. Timeout includes partial prefixes.
Compatibility and input refusals use contract denials. A missing supported
image gives `runtime-unavailable`. Missing isolation evidence, bad pins,
runtime control errors or failed cleanup give `isolation-unavailable`.
Authentication, framing, replay and transport failures can end with no
reply and nonzero job status. Report only a generic failure. Never return
raw exceptions, diagnostics or credentials.

## Isolated test host prerequisites

These are manual prerequisites for a separately approved host. This change
installs nothing. Use a dedicated Linux worker with no Knowledge services,
cloud credentials or production data. The host kernel, host administrators,
verified release installation, image supply chain, broker and transport
are trusted. Follow the [gVisor security model](https://gvisor.dev/docs/architecture_guide/security/),
[OCI guide](https://gvisor.dev/docs/user_guide/quick_start/oci/) and
[resource model](https://gvisor.dev/docs/architecture_guide/resources/).
The [Docker guide](https://gvisor.dev/docs/user_guide/quick_start/docker/)
warns against trusting guest dmesg for verification. This job uses direct
runsc OCI commands and never contacts Docker.

- Use a verified runsc release with systrap, EROFS rootfs annotations,
  `--pass-fd`, `--sandbox-creation-cpu-policy=1x` and matching release
  sidecars. Use unified cgroup v2 at `/sys/fs/cgroup` with CPU, memory,
  swap and PID controllers and `cgroup.kill`. The dedicated privileged job
  supervisor needs permission to manage these groups and read Sentry
  executable identity via procfs. Bound concurrent jobs and restrict access
  to the fixed job command. Disable debug and payload logging, core dumps,
  inherited credentials and remote access to the host runtime.
- Install immutable, root-owned files under trusted root-owned directories.
  Stage the compiled job and its runtime imports under the same trust rules.
  Use a private root-owned `/etc/knowledge-runner` with `broker.key`
  (32 random raw bytes, mode 0600), a private `/run/knowledge-runner`
  on tmpfs for per-job staging and a persistent root-only
  `/var/lib/knowledge-runner/seen` supporting atomic exclusive file creation.
  Use mode 0700 for these directories. Keep the key off the command line.
- Provision the following SHA-256 pins as separate root-owned files in
  `/etc/knowledge-runner`, one lowercase 64-digit hex digest per file.
  Obtain approved digests independently of the host files. No default pins,
  mutable tags, image downloads, or automatic trust on first use. Replace
  installations only while drained.

| Pin | Verified object | Fixed guest program |
| --- | --- | --- |
| `runsc.sha256` | `/usr/local/bin/runsc` | |
| `sentry.sha256` | Running Sentry executable from the same release | |
| `python3.sha256` | `/opt/knowledge-runner/python3.erofs` | `/usr/bin/python3` |
| `node.sha256` | `/opt/knowledge-runner/node.erofs` | `/usr/bin/node` |
| `sh.sha256` | `/opt/knowledge-runner/sh.erofs` | `/bin/sh` |

Use minimal reviewed EROFS images for the worker architecture with the fixed
program and required libraries, no installers, package managers, setuid
tools, credentials or sockets. Provide empty mount points for `/package`,
`/tmp`, `/proc`, `/dev` and `/dev/shm`. Operators own the exact release and
image pins. The runner hashes the selected image and launcher every time.
It checks the running Sentry hash and its actual cgroup membership and
limits between `create` and `start`. Any failure prevents start. No fallback.

The [OCI spec builder](../../apps/api/runner/oci.ts) fixes UID/GID 65534,
empty capabilities, no new privileges, private namespaces, no external
network and a read-only root. The sole bind is the private verified package,
read-only and noexec. Argv follows the absolute entry under `/package`.
Only PATH, HOME and LANG are set. Scratch is a 16 MiB noexec tmpfs at
`/tmp`. Shared memory mount is read-only. CPU is 50 ms per 100 ms period,
memory 256 MiB with zero swap, 128 host tasks, 32 guest processes and
128 open descriptors per process. Staging is bounded by the contract and
frame limits. Size the host tmpfs for parallel jobs and runtime overhead.

The [supervisor](../../apps/api/runner/runsc.ts) counts setup against the
wall budget. It closes guest stdin after one write, drains both streams
independently and keeps only each prefix. Teardown kills the private cgroup,
forces deletion and removes the private bundle before replying. Allow time
after the deadline for cleanup. After a host crash or uncatchable supervisor
kill, quarantine the worker until orphaned groups and bundles have been
reaped. No replay marker is a reason to rerun the script.

## Real proof still required

On an approved isolated test worker, review the checkout and dependencies
before running privileged tests. Confirm the host, installed version and
approved pins. From the checkout root in the privileged test environment run

```sh
uname -srm
/usr/local/bin/runsc --version
cat /sys/fs/cgroup/cgroup.controllers
sha256sum /usr/local/bin/runsc /opt/knowledge-runner/*.erofs
cat /etc/knowledge-runner/*.sha256
SKILL_RUNNER_REAL=1 bunx --no-install --cwd apps/api vitest run test/skill-runner-real.spec.ts
```

Record those versions, pins, command and results with the host test report.
The suite uses the authenticated job and the same verification path. It checks
all three interpreters, nested reads, literal arguments, stdin, read-only
package, private scratch, host canary, secret exclusion, network, resource
limits, exit code, stream limits and timeout. It fails on unavailable isolation.

On December 23 the local host was Darwin 27.0.0 arm64 with Docker Desktop
Linux/aarch64 29.2.1. The authorized remote was Darwin 24.3.0 arm64 with
Docker Desktop Linux/aarch64 29.2.0. Both exposed only runc variants. No
authorized isolated Linux worker, runsc version or approved image digests
were available. **No guest ran.** Default test results cannot establish
real confinement.
