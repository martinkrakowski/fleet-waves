# Fleet v2 agent instructions

This project is a generated, CLI-first hexagonal scaffold. Read
`.architecture/manifest.yaml` and `docs/architecture.md` before changing it.

- Keep the business contexts declared in `bounded_contexts` (`.architecture/manifest.yaml`) and their declared acyclic dependency direction.
- Domain code is pure. Application code depends on ports. Every filesystem,
  subprocess, network, database and vendor dependency belongs in infrastructure.
- Refine typed contracts before implementing a station. Generated empty ports and
  stubs do not establish an implemented guarantee.
- Use the existing Fleet scripts behind adapters before replacing their behaviour.
  (Amended 2026-11-03, owner decision on the cutover plan: every behaviour of the
  fleet-repo shell scripts moves into fleet-v2 as rewritten platform code, never as
  shell carried in — "no shell style for scripts in v2, everything should be
  properly rewritten for the platform". The scripts stay frozen, bug fixes only,
  until each behaviour's replacement is proved.)
- Workers are disposable and isolated. Context enters through frozen briefs;
  candidate notes never become instructions or authority automatically.
- Never read, print, copy or commit credentials, tokens, secrets or client content.
- Live dispatch, host administration, real data migration and deployment require
  their existing explicit authority. Scaffolding grants none of those actions.
- Keep installation configuration and runtime artifacts in ignored paths.
- No console logging in package code; CLI I/O belongs at the application boundary.
- Update the manifest when adding owned ports, use cases or adapters. Regenerate
  using Hexagen rather than manually duplicating its symbol scaffolds.
- After changes run `yarn build && yarn typecheck && yarn lint && yarn lint:arch`.
  Run meaningful tests for implemented behaviour and `yarn sync:check` for drift.
- Do not commit or push unless explicitly requested.

## Operator entrypoints

- Build once with `yarn workspace @fleet/cli build`, then run the CLI as
  `node apps/cli/dist/bin.js`. `fleet-v2 --help` lists every command group;
  `fleet-v2 <group> --help` lists its subcommands.
- The global `--state-dir <path>` option (or `FLEET_STATE_DIR`) selects where
  repositories, journals, evidence archives and outboxes persist. A missing or
  malformed flag value is a usage error; when neither the flag nor the variable
  carries a value every store is in-memory and the process is disposable.
- Exit codes are part of the contract: `0` completed, `1` refused, rejected,
  blocked or unknown, `2` usage error.
- `@fleet/api` is a Nitro server started from `apps/api/.output/server/index.mjs`.
  Its runtime bootstrap plugin reads `FLEET_STATE_DIR`; without it the API stays
  unconfigured rather than silently serving empty state.
  It refuses to start (exit 1) unless its listen host (`NITRO_HOST`, else `HOST`) is
  loopback, or `FLEET_API_ALLOW_REMOTE=1` is set explicitly; the `dev` and `preview`
  scripts set `HOST=127.0.0.1`. `/health` answers unauthenticated with no configuration detail.

## Live runner and worktree configuration

These belong to the operator host. Never commit their values, and never widen the
runner environment allowlist to smuggle a setting through.

- `FLEET_WORKTREE_SSH_HOST` — host that owns the runner worktrees.
- `FLEET_RUNNER_AGENT`, `FLEET_RUNNER_MODEL`, `FLEET_RUNNER_VARIANT` — the
  runner seat selection; the model/variant pair is recorded in the frozen brief.
- `OCM_REMOTE_PORT` — the single port passed to the runner subprocess.
- `OCM_HOST` — SSH target used by the bundled `bin/ocm-run` to open the loopback
  tunnel to the OpenCode server when `127.0.0.1:<OCM_REMOTE_PORT + 1>` is not
  already listening. It is distinct from `FLEET_WORKTREE_SSH_HOST`: that variable
  names the host holding git worktrees, never the runner tunnel target.
- `FLEET_OCM_RUN_BIN` — override for the runner binary path. The repository
  bundles `bin/ocm-run` and `ExecutionRunnerAdapter` resolves it automatically;
  the override exists only for unusual installations.
- `FLEET_REVIEW_API_BASE_URL`, `FLEET_REVIEW_API_SCHEMA` — the `api` review transport's
  endpoint and the response format that endpoint is declared to honour
  (`native-json-schema` or `json-object`). The endpoint is the host-side key proxy, which adds the
  provider key on egress, so no credential belongs in the URL and one embedded there is refused.
  Both are required together: an endpoint without a declared enforcement is refused, because the
  half that goes missing is the declaration. A set-but-invalid value is reported in the seat's
  refusal rather than treated as absent.

- `FLEET_SENTINEL_DRIVER_UNIT`, `FLEET_SENTINEL_WORKTREE_CLONE`, `FLEET_SENTINEL_WORKTREE_LIMIT`,
  `FLEET_SENTINEL_WORKTREE_FS` (optional), `FLEET_SENTINEL_GATE_HOST` (optional; `local` or an ssh
  destination) — the operator-host configuration of `fleet-v2 sentinel invariants`. The command is
  read-only, never takes the conductor driver lock, and reports a probe without its configuration as
  `unknown`, never `ok`. The provider credit read goes through the key proxy named by
  `FLEET_REVIEW_API_BASE_URL`.

- `FLEET_SENTINEL_JOBS_FILE` — absolute path of the operator's list of scheduled jobs, read by the INV23 check of
  `fleet-v2 sentinel invariants`. The check reads the units of each listed host and changes nothing there. Unset,
  unreadable or invalid, INV23 is `unknown`. With `--doctor`, each finding raises one attention item. Owner OK 2026-12-22.

- `FLEET_DOCTOR_MODEL`, `FLEET_DOCTOR_IMPLEMENTER_MODELS` (comma separated, required), `FLEET_DOCTOR_PROJECT_ID`,
  `FLEET_DOCTOR_DEBOUNCE_MINUTES`, `FLEET_DOCTOR_NTFY_ENDPOINT` and `FLEET_DOCTOR_NTFY_TOKEN_FILE` (the last
  two together or not at all) — the operator-host configuration of the opt-in Lane Doctor step,
  `fleet-v2 sentinel invariants --doctor`. The doctor is suggest-only: for a failed check it asks a
  read-only model through the key proxy named by `FLEET_REVIEW_API_BASE_URL` and
  `FLEET_REVIEW_API_SCHEMA`, records one finding under `<state dir>/sentinel/findings.jsonl`, raises one
  attention item and sends one bland ntfy notice under the publisher id `fleet-v2-sentinel`. It changes
  nothing else and never changes the command's exit code. The model may not be one of the implementer
  models (an empty list skips the step, since nothing could be checked), a missing setting skips the step with a fixed code, and the token file is read per send and is
  never placed on a command line.

- `FLEET_LAND_RECEIPT_DIR` — absolute real directory (no symlink on any path component, no
  trailing slash) holding the premerge receipt files `receipt-<pr>`, each with an exact `Head:`
  line and an optional `Family:` line, accepted only for a family of the installation's configured
  seats. One directory per repository.
- `FLEET_LAND_RESTRICTED_PATHS_FILE` — absolute path of an operator file outside tracked content,
  one file per repository, one repo-relative path root per line, `#` comments; opened once per call
  without following links, and any doubt refuses.

- `policy.conductor.reaper.worktrees.extraRoots` (installation config, opt-in, no default) — extra
  worktree folders the hourly `conductor worktrees gc` also cleans, as `[{path, repository, forge?}]`.
  An entry is removed with `git worktree remove` only when it is not a conductor run's, is clean, has no
  live process inside, and is either merged or closed and idle 1 h (6 h when a process could not be
  inspected), or pushed and idle 24 h. Paths must be
  absolute and never `/`, the home directory or the pool root.

- `policy.conductor.ciFixRounds` (installation config, 0 to 2, default 1) — extra fix rounds, independent of the review rounds, for a run whose required CI fails only on allowlisted quality checks (every context complete, every non-success one an exact-name or app-slug quality check, completed skipped ones ignored); any other failure parks as before. Owner OK 2026-12-16.

- `policy.conductor.slowSuites` (installation config, `local` or `ci`, default `local`) — `ci` opens a conducted run's pull request as soon as its reviews and fast gate pass, and takes `yarn test`, `yarn test:bin` and `yarn test:e2e` from that pull request's `gate` at the exact head instead of running them on the lane host. The head is accepted, and its premerge result posted, only after that `gate` succeeds. On a documents-only change CI skips those suites, and they are recorded as not applicable, never as passed. Work orders of this platform's own repository only; a started run keeps the mode of its first gate. The live conductor refuses to start with `ci` when `FLEET_GATE_PHASES` is not `1` or `FLEET_TRAIN_TITLE_CODE` is `1`.

- `policy.conductor.waitAttentionHours` (installation config, 1 to 168, default 24) — hours an approved work order may wait without a run before the conductor raises one keyed attention item for it; the order is not released. Hours before the last halt change never count. Separately, an approved order whose prerequisite is missing, or stopped with no newer work order for the same plan, lane and task, is a dead wait and expires even when the cap is full or there is an overlap, after the approved-order TTL counted from the later of the order's update, the prerequisite's stop and the last halt change. Owner OK 2026-12-18.

- `policy.conductor.maxSeatParks` (installation config, integer 1 to 20, default 3) — after this many `review-seat-unavailable` or `second-review-unavailable` parks of one run (counted per reason from the journal), the park carries a `seat-park-cap-*` label and the conductor pass never auto-resumes it; only an operator resume continues it. Owner OK 2026-12-18.

- `policy.conductor.testsOnlyFixRound` (installation config, boolean, default false) — one more correction round, once per run, in place of the park, when the two rounds are spent, the last one changed no product file and every serious finding is about its tests. Product files are frozen in that round: a changed one parks the run before the gate. Remove the key before installing a build that does not know it. Owner OK 2027-01-02.

- `policy.conductor.attestAllowOldQualityFindings` (installation config, boolean, default false) — a premerge sign-off, and its carry to a new head, may pass a head whose only red checks are non-required quality checks, when every check has ended, no finding is on a line the pull request changed and every check of the CI rule passed for that exact head; a missing or partial answer refuses as before. Remove the key before installing a build that does not know it. Owner OK 2027-01-01.

- `policy.conductor.maxDiffLines` (installation config, 100 to 20000, default 1500) and `policy.conductor.maxDiffFiles` (1 to 200, default 30) — the largest diff of one conducted run. A run whose collected diff is above either number parks `diff-too-large` before any review; an operator resume lets that exact head go on. Owner OK 2026-12-29.

- The conductor resumes a parked run by itself at most once per run (a resume from the web interface uses that one up), and only when the cause can pass without a change to the work: `ambiguous` and `review-seat-unavailable` after `policy.daemon.stallAfterMinutes` (default 30), and `seat-plan-exhausted` in a fix round after at least 240 minutes. Every other park waits for an operator. Owner OK 2026-12-29.

- `policy.conductor.reviewFixRounds` (installation config, `{ "tier1": 1|2, "tier2": 1|2 }`, default 2 each) — fix rounds a run may take after a failed gate, review or CI, fixed at its start; seat replacements and infrastructure failures do not count. The brief header line `Fix-rounds: 1|2` overrides it for one work order. Owner OK 2026-12-22.

- `policy.unitSize` (installation config, per tier `{ "maxOwnedFiles": 1..15, "maxChangedLines": 50..5000 }`, default 6 and 450) — the size budget of one work unit. It warns and never refuses on its own; the brief header line `Size-budget: files=<n> lines=<n> because <reason>` or `--split-waiver` overrides it. Owner OK 2026-12-22.

- `seats[].contextTokens` (installation config, optional) — the model's context window, used only by `fleet-v2 work-order size`, which prints the size budget and a recommended unit size per model before dispatch. Advice only. Owner OK 2026-12-22.

- `FLEET_CREDIT_FLOOR_USD` — set on the operator host to a plain dollar amount above 0 and at most 10000 to give the
  live conductor a credit floor. Off by default (absent or empty). Each pass that is not already halted then reads the
  provider balance through the key proxy named by `FLEET_REVIEW_API_BASE_URL`, which must be set for and reachable from
  the driver process. A balance below the floor, an overdrawn one included, halts the conductor at once, as does an
  invalid floor or proxy URL, and only an operator lifts that halt (`conductor halt --lift`). The first two
  unusable readings in a row let their pass run; from the third each such pass admits nothing, until a usable reading
  resets the count. The count is kept in `<state dir>/credit-floor-unusable.json`, so a driver restart does not reset
  it. Owner OK 2026-12-21.

- `FLEET_GATE_PHASES` — set to `1` on the operator host to split a conducted run's gate: fast commands (build, typecheck, lint, architecture lint, sync check, and any unclassified command) run beside review, slow ones (tests, shell tests, e2e, duplication) run at acceptance after both reviews pass, keyed to the exact head. Off by default; off leaves the single gate unchanged, and a run gated in phases while it was on fails closed at acceptance if it has been turned off. Owner OK 2026-12-18.

- `FLEET_CI_FIX_MERGED_TREE` — `1` on the operator host makes the brief of a CI-fix round name the merged tree its checks ran on. Off by default.

- `FLEET_LIST_CONFLICT_UPDATE` — `1` on the operator host lets the conductor bring an accepted unit up to date when it conflicts
  with `main` only in generated lists, and check it again. Off by default.

- `FLEET_GC_GRACE_HOURS` (default 72; a set but empty or invalid value turns the rule off) and `FLEET_GC_BUNDLE_DIR` (an
  absolute directory, default `<pool root>/../worktree-bundles`) — the operator-host configuration of the conductor
  worktree gc's grace-period reap. A clean worktree of a terminal run whose HEAD was never published, with no open pull
  request on its branch, is removed only after that grace: its HEAD is first saved to a git bundle in the bundle
  directory and the bundle is verified, and only then is `git worktree remove` run. A bundle directory that equals, lies
  inside or contains the clone, a worktree root, the pool root or a registered worktree (symlinks resolved) is refused.

- `FLEET_API_URL` — the server-side base URL for `@fleet/api`. The web client
  prefers it, falls back to `NEXT_PUBLIC_FLEET_API_URL`, and falls back again to
  the fixture set when neither is configured.

- `FLEET_API_SERVICE_ANSWERS` — API process only. Set to `1` to let the service credential record a signed-in
  person's answer to an owner question, as `user:<opaque account id>`. Off by default.

- `FLEET_RUNNER_TRUSTED_PROXIES` — API process only. Comma-separated peer addresses of
  TLS-terminating proxies trusted for `/runner` requests, each spelled exactly as Node reports a
  peer address (no CIDR, hostnames, spaces or zone ids; a mapped IPv4 peer is `::ffff:a.b.c.d`).
  Absent or empty trusts no proxy; a malformed value stops the API from starting. Never passed
  to a runner.

- `FLEET_RUNNER_DIGEST_FILE` — API process only. Absolute path to the runner digest file, used
  exactly as written (never trimmed or resolved). Absent leaves the `/runner` routes unmounted
  (a fixed 404); setting it mounts the lease pull and frames routes. An unreadable or malformed
  file stops the API from starting. Never passed to a runner.

- `FLEET_RUNNER_CLIENT_DIGEST_FILE` — API process only. Absolute path to the digests of the lasting runner client
  tokens, one `<token name> <operate|read> <sha256 hex>` per line, at most two lines per name, under the file rules of
  `FLEET_RUNNER_DIGEST_FILE`. An `operate` token reaches only the runner job submit and cancel routes, a `read` token
  only the job status and `GET /v1/runners`. Read on every use. Absent means no such token exists; an unreadable or
  malformed file, or one that lists the API's own token, stops the API from starting. Never passed to a runner.
  Owner OK 2026-12-22.

- `FLEET_CLAIM_CHECK_ROOT` — API process only. Absolute path of an existing directory other than `/`, normally a
  source tree of the repository the knowledge claims are about (it need not be a git checkout); it bounds the
  knowledge claim check (`POST /v1/knowledge/checks`). The check only looks whether the request's `targetPath`, an absolute path below this
  directory, exists: it reads no file content, runs nothing, and follows no link below the directory. A target outside
  it, with a `..` part or behind a link answers `unverified`. The variable is read at start, the directory on every
  check. Absent, or not such a directory, every check answers `unverified` and the API still starts. The CLI's own
  claim check does not use it. Owner OK 2026-12-27.

- `FLEET_SHADOW_PULL_RUNNERS`, `FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE`, `FLEET_SHADOW_PULL_READ_TOKEN_FILE` — conductor host
  only. The absolute path of the runner registry, and of the two files (mode 0600, no link in the path) that hold the
  `operate` and `read` tokens. Without the first one, or without an entry for a host, every lane of that host starts over
  ssh. Never passed to a runner. Owner OK 2026-12-22.

- `dispatchMode` (runner registry, per host: `ssh`, `shadow` or `pull`; absent means `ssh`) — how the lanes of that host
  start. `shadow` starts over ssh and sends the runner a copy that starts nothing; `pull` starts through the runner. Read at
  every start. A registry that cannot be read means `ssh`. Remove the field before an older conductor build is installed.
  Owner OK 2026-12-22.

- `FLEET_PULL_SHADOW` — host agent only. Set to `1`, the agent answers shadow jobs and starts no lane, also when its config
  has a `laneLauncher`. Any other value is off. Owner OK 2026-12-22.

- `laneLauncher` (host agent config, no default) — lets the agent start lanes: `runnerScript`, `runnerScriptSha256`,
  `remotePort`, `allowedModels` and optionally `authFile`. Absent, the agent starts none. An unusable one makes the whole
  config malformed, and a script that does not match its hash refuses every start. Owner OK 2026-12-22.

- `AGY_BIN` — set in the lane host's own environment (never added to the runner
  environment allow-list) to override the agy binary used by `bin/agy-run`, the agy
  sibling of `bin/ocm-run`. agy lanes dispatch only through that script: the prompt is
  fixed to the brief inside the worktree, `--model` is mandatory, and
  `--dangerously-skip-permissions` is refused. `scripts/agy-run-hash.txt` pins the
  script. `yarn test:bin` runs every shell test under `tests/`.
- `AGY_ROUND_SSH`, `AGY_ROUND_ROOT`, `AGY_ROUND_GUARD_SSH`, `AGY_ROUND_GUARD_CMD` and
  `AGY_ROUND_SETTLE` are the environment (all but the last required) of `bin/agy-round`, the
  orchestrator's one-command-per-step driver for an agy fix round.

- `bin/gate-slot <command> [args...]` runs one acceptance command inside a host-wide check
  slot (`FLEET_V2_GATE_SLOTS`, default 8; the same lock files as the orchestrator's gate), so
  conducted runs share the host's gate budget. Worker caps stay in the command's own flags;
  `FLEET_V2_GATE_TMPDIR` sets the command's `TMPDIR`. `FLEET_V2_GATE_WAIT_MAX_SECONDS` (default 600)
  bounds the wait for a slot: past it the script prints `gate-slot: no slot within the wait limit` and
  exits 75. Treat 75 as "host full" only with that exact last stderr line (a command may exit 75
  itself), and cap retries. `scripts/gate-slot-hash.txt` pins the script. It needs `flock`.

Before committing what any lane produced, run `scripts/lane-diff-check.sh <worktree> --base <sha>`
(protected paths including ignored ones — github workflows, agent/editor instruction and tool files,
yarn/npm/package manifests and lockfiles, git attributes/modules, lane plumbing, install trees;
plus git config filter drivers, credential-shaped strings, files outside the brief); it prints
file, line and pattern name only, never a matched value. Pass `--base` as the full commit sha
recorded at dispatch: only then is a credential-shaped line the base file already had excused
(`baseline-excused`); a ref name or no base excuses nothing and prints one warning. Run a trusted
copy of the script installed outside any worktree, never the worktree's own copy. Helper keys in the
clone's git config and non-sample files in its hooks directory are findings, so lane-host clones keep
no installed hooks.

- `FLEET_RUN_JOURNAL_TAIL_APPEND` — set to `1` on the operator host to make run journal appends write one
  durable line to `run-journal.json.tail` instead of rewriting the whole snapshot. Off by default and shipped
  off: reading and compacting a tail are always on, so enabling it is a separate step one release later. Before
  installing an older build, `fleet-v2 state compact-run-journal` (the release swap and rollback commands run it
  and refuse on failure) folds the tail back into the single-file layout the older build reads.
- `FLEET_ASSESSMENT_DELTA` — set to `1` on the operator host to make assessment saves append one durable line to
  `assessments.json.delta` instead of rewriting the whole snapshot. Off by default and shipped off: reading and
  compacting a delta are always on, and a save with the switch off folds any pending delta back. Before
  installing an older build, `fleet-v2 state compact-assessments` (the release swap and rollback commands run it
  and refuse on failure) restores the single-file layout the older build reads.

## Web UI action rules

- Every action button in `@fleet/web` that would change something must open
  `@fleet/ui`'s `AlertBox` and wait for an explicit confirm. No action fires on
  click alone.
- The confirmation body states what the action does, what it does not do, and
  whether a live route exists yet. It is never a bare "Are you sure?".
- Navigation and view controls (theme toggle, drawer toggle, filters, row
  selection) are not domain actions and stay immediate.
- A view that still mutates client state must say so on screen; client state is
  not a record.
