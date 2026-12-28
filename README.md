# Fleet

An open-source assembly line for agentic work, with [Waves](https://github.com/martinkrakowski/waves) as its observation and decision service.

Website: [fleetwaves.cloud](https://fleetwaves.cloud/)

Approved work becomes a frozen brief, a disposable lane, a commit, verification, an independent review, fixes, and an authorised merge. The process persists. Workers are disposable. Memory travels into the next brief only when an orchestrator selects it.

Fleet is a CLI-first modular system in the business contexts declared in `bounded_contexts`, built on a hexagonal architecture generated and checked by [Hexagen](https://github.com/hexagen-monaco/hexagen-monaco) from `.architecture/manifest.yaml`. Domain code is pure. Application code depends on ports. Filesystem, subprocess, network and vendor code live in infrastructure adapters.

## Status (2026-10-27)

The contexts, the CLI, the HTTP API, the MCP server and the web app build, typecheck, lint, pass the architecture lint and the test suite, and match the manifest. The end-to-end workflow runs across separate CLI processes on one state directory, from profile registration to an authorised merge.

"Not wired" below means the port and an adapter exist, but no composition root (`apps/cli`, `apps/api`) binds the adapter yet, so the boundary refuses or reports its own absence.

| Boundary | State |
|---|---|
| Lane dispatch, status, stop | Live through the bundled `bin/ocm-run`, with an argument array and an environment allow-list. A busy worktree (exit 75) is a refusal. Status comes from the lane server, never from the local watcher. A start that is refused or blocked keeps its capacity reservation, and an attempt with no recorded session is reconciled or stopped by its worktree directory. Before every dispatch the frozen brief's SHA-256 digest is recomputed, and a brief or manifest changed since `brief prepare` is refused. `conductor run --pass-concurrency <n>` advances up to `n` live runs concurrently in one pass (default 1, the serial pass), capped at 4 and at `--max-active-runs`. |
| agy (Antigravity CLI) lanes | `bin/agy-run` runs a headless agy lane with a fixed prompt that reads the brief; `bin/agy-round` drives one fix round in a container clone. The `AgyRunnerAdapter` exists but is not wired: dispatch always uses `ocm-run`. |
| Worktree inspection, brief placement, artifact collection | Live, locally or over SSH to the attempt's recorded host. Every caller-supplied worktree path is checked against the worktree root. A brief is placed only under a path proven gitignored. Artifacts are collected only against a completion receipt bound to the attempt. |
| Lane diff gate | `scripts/lane-diff-check.sh` reviews a lane's diff before its output is committed: protected paths (agent, editor, package-manager and git files, `scripts/lane-diff-check.protected`), git filter drivers, symlink escapes, credential-shaped strings and files outside the brief. It prints file, line and pattern name, never a matched value. The operator runs it; the TypeScript port mirrors its rules and is not wired. |
| Verification checks | Runs only the procedures the installation allow-lists, mapped to executables, never a command string. With no installation every check reports `unknown`. |
| Pull request create and merge | Live in the CLI through `gh` from fixed paths, only after acceptance of the exact candidate head; merges are pinned to that head. Not wired in the API. |
| Project profiles | `fleet-v2 projects list\|show\|add\|adopt\|edit\|retire\|probe` and `/v1/projects`. **A new work order needs an active profile** (CLI and API). Edits and retires are compare-and-swap on the revision read; on a v2 installation host and procedure names are checked against it. The probe is read-only and prints the command that would fix a failure. See [docs/runbooks/onboard-a-project.md](docs/runbooks/onboard-a-project.md). |
| Durable state | File-backed under `--state-dir` / `FLEET_STATE_DIR`: JSON under a file lock, atomic writes, and a revision check that refuses a stale attempt write. Without a state directory every store is in-memory and the process is disposable. A store file that cannot be read is kept byte for byte under `<state dir>/quarantine` and every command on that store refuses until it is fixed; `fleet-v2 state check` reports each store read-only and `fleet-v2 state restore` replaces an unreadable one from a quarantine copy after confirmation (CLI only); `fleet-v2 doctor` reports the same check as its `state` scope. See [docs/runbooks/recover-a-state-file.md](docs/runbooks/recover-a-state-file.md). Every successful repository save (attempts, work orders, capacity, project profiles, owner questions) also announces itself through a change-signal port, after the store lock is released; a failing emitter never fails the save. No consumer of those signals is wired yet; they are the source for the planned live-updates stream. |
| Usage | `attempt usage` reads a finished attempt's tokens and cost from the lane server's database on the recorded host and saves them on the attempt. Not exposed by the API. |
| Telemetry | `telemetry export` sends conducted runs and hand-run attempts to the configured collector only when policy, salt, endpoint and token file are set; `--dry-run [--canary]` shows what would leave and checks it; `telemetry status` reports the configuration code, salt fingerprints and counts. |
| Evidence and acceptance | Review receipts, verification receipts and finding dispositions are validated before they are stored. Every reported finding starts unresolved and blocks acceptance until a disposition is recorded. Acceptance counts each reviewer's latest independent, read-only receipt for the exact head: a failing review blocks even when another reviewer passed, and only that reviewer's later pass or a new head clears it. Agreement never strengthens a result; `assess` returns a `reviewTally` (pass, fail, unknown, disagreement) beside the verdict. An independent review runs on the installation's reviewer seat (its reviewer or high-risk-reviewer chain, matched by exact model) through `ocm-run` on the opencode server of the attempt's recorded host, read-only and bound to the exact head, with a 30-minute limit; with no reviewer seat, review requests report `unavailable`. The reviewer's model must differ from the implementer's, including its model family. An attempt that ran on an agy host cannot be reviewed by an opencode seat. |
| Hexagen-generated projects | A project generated by Hexagen carries its own architecture checks. Register `hexagen arch validate` and `hexagen sync --check` as verification procedures (exit 0 passes, anything else does not) and name them in the project's gate procedures; see [docs/runbooks/hexagen-verification-procedures.md](docs/runbooks/hexagen-verification-procedures.md). Hexagen pin bumps use the pull-request template in `.github/PULL_REQUEST_TEMPLATE/hexagen-pin-bump.md`. A dedicated conformance port and release fan-out are planned. |
| Forge evidence (CI state, unresolved threads) | Read through `gh` when the installation configures a GitHub forge; otherwise `unknown` or `not-configured`. |
| Waves observations, decisions, relays, attention | Observations and relays go to local outbox directories; signed decisions are read from local answer files; attention reads report absence. The HTTP adapter to a live Waves service is not wired. |
| Knowledge shelf | Keepers append to a local shelf file under the state directory. The git shelf provider is not wired. |
| HTTP API | Nitro. Refuses to start on a non-loopback host unless `FLEET_API_ALLOW_REMOTE=1`. `/health` answers without auth. Every `/v1` route needs a bearer token from `FLEET_API_TOKEN_FILE` and an allowed Origin, and stays `501` until a state directory and token are configured. |
| MCP server | `apps/mcp`, stdio. Every tool calls the API's `/v1` routes; without `FLEET_API_URL` and `FLEET_API_TOKEN_FILE` it answers "not configured". |
| Web app | Pages read the HTTP API when it is configured and say on the page when they show sample data instead; Knowledge always shows sample data. Lanes shows recorded attempt state, not runner observations, and refreshes every 30 s. Every mutating action opens a confirmation first. |
| Container image and staging | `build-image.yml` builds the image on pull requests and scans it; on `main` it pushes by digest, scans again, writes an SBOM and signs it. It never deploys: staging runs a digest pinned in the operator's platform repository. See [`deploy/staging/README.md`](deploy/staging/README.md). |
| Continuous integration | `gate.yml` runs the gate below plus the model-family fixture check and the shell tests. `gitleaks.yml` scans for secrets. |

Every boundary above that is not yet wired refuses or reports its own absence rather than inventing an answer. That is by design: an unconfigured port is never an implicit pass.

## What belongs here

| Package | Owns |
|---|---|
| `packages/work-execution` | Work orders, attempts, frozen briefs, capacity, dispatch, reconciliation and the forge action |
| `packages/evidence-and-acceptance` | Verification, independent review, and acceptance bound to an exact commit |
| `packages/brief-knowledge` | Candidate notes, checked lessons, lexical retrieval with a budget, and brief context selection |
| `packages/operator-coordination` | Project profiles and capabilities, scoped decisions, relays, observations, and the Waves anti-corruption boundary |
| `packages/ui` | Presentation primitives shared by the web app |
| `packages/installation` | Loading and validating the operator's installation file |
| `packages/onboarding` | `init`, `doctor`, `hosts` and `seats`: setting up and checking an installation |
| `packages/tooling` | Detecting the agent CLIs a host offers (opencode, agy, Claude Code, Grok) |
| `packages/shared` | Small pure helpers shared across contexts (host names, secret patterns, decision types) |

`apps/cli` is the operator entry point and a composition root. `apps/api` (Nitro, its own composition root), `apps/mcp` (an MCP server over the API) and `apps/web` (Next.js) are the operator surfaces. They call application ports and own no domain rules.

Dependency direction, trust rules and the migration order are in [docs/architecture.md](docs/architecture.md). How the tree was generated is in [docs/scaffold-verification.md](docs/scaffold-verification.md). Runbooks are under [docs/runbooks](docs/runbooks): a first run, onboarding a project, reconciling an attempt, checking runner readiness, recovering a state file, orchestrator sessions and web requests, answering owner questions, and Hexagen verification procedures.

## Quick start

```sh
corepack enable
yarn install --immutable
yarn build
```

`yarn build` is the one build entrypoint. `yarn build --filter=<pkg>...` builds one workspace and everything it depends on (the trailing `...` is turbo's dependency selector). `yarn workspace <pkg> build` runs only that package's own `build` script (`tsc` for the libraries and the CLI, `nitro build` for the API, `next build` for the web app) and does not build the workspaces it depends on, so their `dist/` can be stale; it is not used.

Run the CLI:

```sh
node apps/cli/dist/bin.js --help
# register a project before its first work order (see docs/runbooks/onboard-a-project.md)
node apps/cli/dist/bin.js --state-dir ./.fleet/state projects add --project-id demo \
  --display-name Demo --repository https://example.com/demo.git \
  --dispatcher-host <host> --policy-revision 1 --max-lanes 2
```

Every command takes its typed request as one JSON object with `--json`, or as `--kebab-case` flags. The typed result prints to stdout as one JSON document. Exit codes are part of the contract: `0` completed, `1` refused, rejected, blocked or unknown, `2` usage error.

Run the API and the web app, in separate terminals:

```sh
FLEET_STATE_DIR=./.fleet/state yarn workspace @fleet/api dev        # http://localhost:3001
FLEET_API_URL=http://localhost:3001 yarn workspace @fleet/web dev    # http://localhost:3000
```

The API's `dev` and `preview` scripts listen on `127.0.0.1`. Without `FLEET_STATE_DIR` and `FLEET_API_TOKEN_FILE` it answers `501` for every use case instead of serving empty state. To listen on another address (inside a container, say), set `HOST` and `FLEET_API_ALLOW_REMOTE=1`; without the flag it refuses to start.

`node apps/cli/dist/bin.js --help` lists every command group: projects, work orders, briefs, capacity, attempts, the forge, evidence, knowledge, decisions, coordination, questions, `state` (check and restore), and the installation commands `init`, `doctor`, `hosts` and `seats`.

## Configuration

These values belong to the operator's installation, never to this repository.

| Variable | Meaning |
|---|---|
| `FLEET_STATE_DIR` | Directory for repositories, journals, evidence archives, receipts and outboxes. The CLI's `--state-dir` flag overrides it. |
| `FLEET_INSTALLATION_FILE` | Path to the installation configuration file (default `installation/fleet.json` under the working directory). |
| `FLEET_WORKTREE_SSH_HOST` | Host that owns the lane worktrees. Worktree inspection and artifact collection run there over SSH. |
| `FLEET_RUNNER_AGENT`, `FLEET_RUNNER_MODEL`, `FLEET_RUNNER_VARIANT` | The runner seat. The model and variant are recorded in the frozen brief manifest. |
| `FLEET_RUNNER_TRUSTED_PROXIES` | API process only. Comma-separated peer addresses of TLS-terminating proxies trusted for `/runner` requests, each spelled exactly as Node reports a peer address (no CIDR, no hostnames, no spaces, no zone ids; a mapped IPv4 peer is `::ffff:a.b.c.d`). Absent or empty trusts no proxy. A malformed value stops the API from starting. Never passed to a runner. |
| `FLEET_RUNNER_DIGEST_FILE` | API process only. Absolute path to the runner digest file (mode 0600, owned by the API user); used exactly as written, never trimmed or resolved. Absent leaves the `/runner` routes unmounted (a fixed 404). Setting it mounts the lease pull and frames routes. An unreadable or malformed file, or one that lists the API's own token, stops the API from starting. Never passed to a runner. |
| `FLEET_RUNNER_CLIENT_DIGEST_FILE` | API process only. Absolute path to the digests of the lasting runner client tokens, under the same file rules as `FLEET_RUNNER_DIGEST_FILE`. One line per token, `<token name> <operate or read> <sha256 hex>`, with up to two lines per name for rotation. An `operate` token reaches only the runner job submit and cancel routes, a `read` token only the job status and `GET /v1/runners`. Read on every use, so removing a line takes effect at once. Absent means no such token exists. An unreadable or malformed file, or one that lists the API's own token, stops the API from starting. Never passed to a runner. |
| `FLEET_RUNNER_DURABLE_OUTCOMES` | API process and conductor. The conductor also reads it, with a state directory, for the late results of starts. Off by default; on only for exactly `1`, read at start. Keeps the last grant of each job, its cancels, the results of jobs and the late results of starts in a private file under the state directory for 24 hours; no token is kept. The start is refused without a digest file, an absolute state directory or a usable memory, when the state directory belongs to another user or is writable for its group or others, and while another API process uses the same state directory with the switch on. That process holds a lock on `runner-state/owner.db`, which ends with the process and never needs cleaning up; do not remove the file while an API runs. Never passed to a runner. |
| `OCM_REMOTE_PORT` | The single port passed to the runner subprocess. |
| `FLEET_HOSTD_RESULT_OUTBOX` | Host agent only. Off by default; on only for exactly `1`, read at start, and only with a `laneLauncher` configured or shadow mode on. The pull agent keeps the result of every lane start in a private outbox directory under the state directory (`outbox/`) and posts it to `POST /runner/v1/results` in the background until the server confirms it; entries older than 24 hours are dropped, and above 256 stored or 64 set-aside entries the oldest go. `start-result-conflict` reports a result the server refused as contradicting what it knows (409: the entry is set aside on disk, never silently deleted), `start-result-dropped` a kept result dropped to hold those bounds, a result whose write failed, a second result of a job that already has one here (the first stays), or an unconfirmed result removed because the server refused the request itself for good (400 or 413), and `start-result-outbox-unusable` that the outbox directory could not be prepared, so results are not kept or delivered while jobs still run. Starts are never held back by an undelivered result. Never passed to a runner. |
| `FLEET_FORGE_PUSH_ORIGIN`, `FLEET_PR_TITLE`, `FLEET_PR_BODY`, `FLEET_PR_DELETE_BRANCH` | Forge settings used by `gh` after acceptance. |
| `FLEET_API_URL`, `NEXT_PUBLIC_FLEET_API_URL` | Base URL of the HTTP API for the MCP server and the web app's client (`api-client.ts`). Without it the web pages show sample data. |
| `FLEET_API_TOKEN_FILE` | File holding the API's bearer token, read by the API, the MCP server and the web client. |
| `FLEET_API_SERVICE_TOKEN_FILE` | API process only. File (same rules as `FLEET_API_TOKEN_FILE`, another value) holding the credential of a service that signs people in and calls `/v1` for them. Each of its requests names the caller in `x-fleet-actor` and gives `read` in `x-fleet-scopes`, and can change nothing unless `FLEET_API_SERVICE_ANSWERS=1`. The answer repeats `x-fleet-actor`. Absent or empty means that there is no such service. A faulty file stops the API from starting, and so does the setting itself in setup mode. |
| `FLEET_API_SERVICE_ANSWERS` | API process only. Off by default; on only when exactly `1`, with a service credential set; read at start. A request of the service may then give the scope `message` instead of `read`, with an account id (`acc_` and 32 lowercase hex digits) in `x-fleet-actor`. It allows one write, `POST /v1/questions/:id/answers` on a two-way question, and the answer is recorded with actor `user:<account id>`. |
| `FLEET_CLAIM_CHECK_ROOT` | API process only. Absolute path of an existing directory other than `/`, normally a source tree of the repository the knowledge claims are about (it need not be a git checkout). `POST /v1/knowledge/checks` then looks whether the request's `targetPath`, an absolute path below this directory, exists: `supported` when it does, `contradicted` when it does not. No file content is read, nothing is run and no link below the directory is followed; a target outside it, with a `..` part or behind a link answers `unverified`. The variable is read at start, the directory on every check. Absent, or not such a directory, every check answers `unverified` and the API still starts. The CLI's own claim check does not use it. |
| `FLEET_SHADOW_PULL_RUNNERS`, `FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE`, `FLEET_SHADOW_PULL_READ_TOKEN_FILE` | Conductor host only. The registry of pull runners, which switches the shadow pull on, and the canonical absolute paths of the two files (mode 0600) holding its `operate` and `read` tokens. `fleet-v2 runners list` and `doctor` send the same `read` token. |
| `FLEET_API_ALLOWED_ORIGINS` | Origins the API accepts. |
| `FLEET_API_ALLOW_REMOTE` | `1` lets the API listen on a non-loopback host. |
| Owner key | The key that verifies signed decisions is pinned as `owner.publicKey` in the installation file (see the cutover runbook). `FLEET_OWNER_PUBLIC_KEY` is never an authority: when it is set it must equal the pinned key or the composition refuses. |
| `FLEET_LAND_RECEIPT_DIR` | Absolute path of a real directory (no symlink on any path component, no trailing slash) holding the premerge receipt files `receipt-<pr>`, read once by `conductor land adopt`. One directory per repository: the file name carries no repository scope, so the command answers unavailable when the installation names more than one repository. A receipt may carry one optional line `Family: <family>` (lowercase letters, nothing else on the line); it counts only when the family is one the installation's configured seats yield through the model-family rule (a Claude-family reviewer's receipts therefore need a Claude seat configured). Absent, repeated, malformed or unknown, the family is unset and a Tier 2 landing is refused. |
| `FLEET_LAND_RESTRICTED_PATHS_FILE` | Absolute path of a real text file (no symlink on any path component, no trailing slash), kept outside tracked content, listing one literal path root per line (`#` lines and blank lines ignored), read on every call by `conductor land adopt`. A missing, unreadable, empty or malformed file refuses the adoption; it is never read as "nothing restricted". One file per repository, like the receipt directory. |
| `OCM_HOST` | SSH target `bin/ocm-run` uses for its tunnel to the lane server. |
| `FLEET_OCM_RUN_BIN`, `FLEET_USAGE_NODE_BIN` | Overrides for the runner binary and for the node binary that reads usage on the runner host. |
| `AGY_BIN` | The agy binary `bin/agy-run` runs, set on the lane host. |
| `AGY_ROUND_SSH`, `AGY_ROUND_ROOT`, `AGY_ROUND_GUARD_SSH`, `AGY_ROUND_GUARD_CMD` | Where `bin/agy-round` finds the lane container, its clones, and the hash check. No defaults. |
| `FLEET_TELEMETRY_ENDPOINT` | The collector's https OTLP traces URL; host environment only, never in the runner environment. |
| `FLEET_TELEMETRY_TOKEN_FILE` | Path to the bearer token file; read per send; never printed. |

Put installation data (hosts, paths, project registries, model seats, variants, fallbacks, capacities, service URLs) under the ignored `installation/` directory. Runtime artifacts belong under `.fleet/`. Lane briefs and notes stay in ignored paths inside the lane's own worktree.

## The gate

```sh
yarn build
yarn typecheck
yarn lint
yarn lint:arch
yarn test
yarn sync:check
yarn test:bin
```

`yarn sync:check` proves the tree still matches the manifest. Change the manifest before adding a context, port, use case or adapter, then regenerate with `yarn sync`. Root files are protected; pass `--force-root` only when their templates should be rewritten.

## Trust boundaries

- Every path a caller supplies for a worktree, a brief or an artifact is resolved against the worktree root and refused if it escapes.
- A lane's output is reviewed by the lane diff gate before it is committed, and the bundled runner scripts are pinned by SHA-256 in `scripts/*-hash.txt`.
- Lanes run in scoped worktrees or sandboxes. They never receive provider credentials, and they cannot push, open pull requests, merge, or reach Waves or the knowledge shelf.
- The provider boundary is a host-side key proxy outside this product. Tool deny-lists and prompt text do not substitute for runtime isolation.
- A signed Waves decision proves a scoped answer; the controller still checks applicability, revision, action scope and prior consumption. Silence is not approval. A Waves outage must not corrupt an attempt.
- Notes are bounded candidate claims collected after the lane server says the lane ended. Keepers need checked scope and provenance. Policy proposals are never memory entries.
- Privileged host steps, spending, production deployment and policy changes remain explicit operator decisions. The product performs none of them.

## Roadmap

Plans live in [docs/planning](docs/planning); a plan records its decisions and stays the source of truth for its lanes. The current order of work is in [docs/planning/2026-10-26_execution-order.md](docs/planning/2026-10-26_execution-order.md). In short:

- **Evidence you can trust:** a check that ran nothing is `unknown`, never `pass` ([vacuous passes and review dissent](docs/planning/2026-10-26_vacuous-pass-and-review-dissent-plan.md)); lane-written text in review prompts is marked untrusted ([untrusted review input](docs/planning/2026-10-26_untrusted-review-input-plan.md)); placeholder evidence is refused and artifacts are sealed before teardown ([Agensh adoption](docs/planning/2026-10-25_agensh-adoption-plan.md)).
- **Live updates:** an in-memory change feed with stream cursors, then a `/v1/changes` stream and a Lanes page that refreshes on signals ([live updates and state resilience](docs/planning/2026-10-24_live-updates-and-state-resilience-plan.md)).
- **Hexagen as one pipeline without coupling:** Hexagen owns its consumer contract; Fleet reads a project's generator identity, checks the pinned binaries' contract, and fans a Hexagen release out as one update work order per project ([Hexagen integration](docs/planning/2026-10-25_hexagen-integration-plan.md)). A longer-range proposal for shared structure and process is in [structure and process](docs/planning/2026-10-25_structure-and-process-proposal.md); it is not accepted yet.

## Relationship to Waves and to the Fleet workshop

Waves stays an independently usable product: projects publish versioned observations, and signed decisions bind a particular proposal and revision. Fleet consumes those contracts through an adapter and never merges Waves' source.

This repository is the distribution of a process that first ran as shell scripts in a private workshop. Those scripts move behind typed ports one workflow at a time, after the port exists and the behaviour is proved against the current command. Until the operator declares a workflow moved, the script remains the live path for it. The bundled `bin/ocm-run` derives from the workshop copy and differs on purpose: it has `--help`, rewrites `--model=` to `-m`, and sets no default `OCM_HOST`. `scripts/ocm-run-hash.txt` pins the bundled copy, as `scripts/agy-run-hash.txt` pins `bin/agy-run`.

## Contributing

Every pull request description ends with three sections after "What" and "Proof": **Hard to undo**, **Assumptions**, and **Challenge this**. "None" is an answer and carries a one-line reason. Run the full gate before opening a pull request. Do not commit credentials, tokens, client content or installation values.

## License

[![Product: FSL-1.1-ALv2](https://img.shields.io/badge/product-FSL--1.1--ALv2-blue)](LICENSE)
[![Integration surface: Apache-2.0](https://img.shields.io/badge/integration-Apache--2.0-green)](LICENSES/Apache-2.0.txt)

Two tiers, new versions only: the product is [FSL-1.1-ALv2](LICENSE) (each version converts to Apache-2.0 after two years), and the integration surface is [Apache-2.0](LICENSES/Apache-2.0.txt). Versions published before 2026-12-03 stay MIT. Copyright (c) 2026 Martin Krakowski. See [LICENSING.md](LICENSING.md) for the package map.
