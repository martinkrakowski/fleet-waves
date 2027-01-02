# Runbook: cutover

*Date: 2026-11-18 · Status: operator runbook for this checkout. `cutover switch` and `cutover retire` are mounted. `countUnrecordedLanes` is wired (CO30c), so a real `switched` record is reachable when every gate passes.*

This runbook covers the cutover commands that exist in this checkout. `cutover switch` and `cutover retire` are mounted in `apps/cli/src/commands/cutover.ts`. Switch reads `<stateDir>/cutover-shadow.json` and, with `countUnrecordedLanes` wired (CO30c), completes a `switched` record when all gates pass. Retire writes a retired record only after a stored `switched` record and the 14-day window. Nothing here removes an adapter.

## Shadow

The shadow record requires 1 all-pass shadow day (`CUTOVER_SHADOW_CONSECUTIVE_DAYS`, owner decision 2026-11-17) and at least 20 merged PRs on that day (`CUTOVER_SHADOW_MIN_MERGES`).

S5' (premerge carry replay): per the 2026-11-18 owner decision, S5' compares only the carry decisions fleet-v2 can resolve. The `premergeCarry` resolver is pinned to `'unknown'` in `apps/cli/src/composition.ts` until the post-cutover `PatchIdentityPort` resolver is wired, so while that pin stands S5' compares nothing and is a constant pass with `compared: 0` on any day with a complete, paired shell log. Decisions the resolver leaves `unknown` never fail the day: they are listed in the non-digested diagnostics (`unresolvedCount` and the bounded, sorted `unresolvedIds`, capped at `SHADOW_CARRY_MAX_UNRESOLVED_IDS`) printed by `cutover shadow record-day`. Any resolvable lax carry (or stricter no-carry) still fails the day. Ledger facts: (a) `compared` counts resolved decisions only, so it is resolver-dependent — deterministic `0` while pinned to `'unknown'`, and a real resolver answering differently on a rerun changes the digest, so `verdict-conflict` refuses that day; earlier S5' digests recorded before 2026-11-18 are not comparable; (b) a lax carry is missed whenever its decision is unresolved, including on a transient resolver throw — by design; (c) while pinned to `'unknown'`, S5' compares nothing and is a constant pass on any day with a complete, paired shell log (owner-accepted, 2026-11-18).

Commands that exist today:

- `fleet-v2 cutover status` is read-only. With no cutover record it exits 0 with `outcome` `completed`, `state` `shadow`, `revision` 0, and `record` null. `withinRollbackWindow` is null when the record is missing or `switchedAtIso` is null.
- `fleet-v2 cutover shadow report --repository <owner>/<repo> --legacy-state-dir <path>` counts the shell side's queue, parked and in-progress lines, and keys fleet entries by their own recorded base branch rather than assuming `main`. It still compares enqueue sets only, writes nothing, and is still not an S1–S12 verdict. A complete comparison with divergent enqueue sets returns `outcome` `completed` with `equal` false and exits 0, so the exit code alone never signals a divergence — check `equal` and `complete`. Exit 1 means the report is not a pass: `outcome` `unknown` (`shell-state-incomplete`, including a missing `inprogress` in the port's answer), or `refused` (`shell-queue-absent`, `shell-queue-unreadable`, `secret-shaped`), or `complete` false.
- `fleet-v2 cutover shadow record-day --repository <owner>/<repo> --legacy-state-dir <path> [--day YYYY-MM-DD]` (SH8a) records one UTC day into `<stateDir>/cutover-shadow.json`. Those days are what `cutover switch` reads. `record-day` derives each day's `releaseSha` from the installed `current` verified release under the release root parsed from the configured `daemon.cliPath` (SH20), returning `null` — and `release-unpinned` for S2/S10/S11 — when that path is unconfigured, not a served release path, or the installed release is missing, unverified, or unreadable. When the lane-run store holds more than 1,500 runs (`SHADOW_FACTS_WARN_RUNS`, owner decision 2026-11-18; the 2,000-run cap `SHADOW_FACTS_MAX_RUNS` is deferred), `record-day` prints an early warning to `stderr` without changing the outcome, the exit code, or writing anything.
- `fleet-v2 cutover shadow attest --fact <id> --note <text> --expected-revision <n> --operation-id <id> --authority <label> [--evidence <text>] [--deadline-iso <iso>]` (AT1) records one owner-attested one-time fact into `<stateDir>/cutover-shadow-attestations.json` by compare-and-set at `--expected-revision` (0 when nothing is stored yet), keyed `cutover/attest@<operationId>` in `cutover-journal.json` with the intent durable before the write and one final result after. The three facts and what they mean:
  - `s2-forge-error-backoff` — the owner attests that S2's forge error-backoff behaviour was observed (the forge error path backs off and does not hammer the forge).
  - `s2-canary-parks` — the owner attests that S2's canary park behaviour was observed (a canary lane parks for its park reason instead of failing the day).
  - `s3-wake-after-outage` — the owner attests that S3's wake-after-outage behaviour was observed (the daemon wakes and resumes cleanly after an outage).
  - `--authority` is only a non-empty label hashed into the record's digest — it is not an owner-only gate (`switch`, `rollback` and `retire` take none); the owner runs this command. A missing or blank label is refused `authority-required` (exit 1).
  - `note`, `evidence` and `authority` are hashed into the canonical digest and never stored in `cutover-shadow-attestations.json` or `cutover-journal.json`.
  - Facts are sticky with no revoke: the first attestation of a fact is kept, a later one for the same fact is a no-op, and nothing removes one. A fact must be attested on or before the shadow day it should count for (`observedDay <= evaluationDay`); `observedDay` and the timestamp come from the daemon clock — there is no `--now-iso`, so a fact cannot be backdated.
  - A replay with the same `--operation-id` and payload returns the stored record without writing; a replay with a different payload (including a different `--expected-revision`) is refused `operation-id-conflict`, and a replay after a refused result is refused `journal-refused` — a retry needs a new `--operation-id`. A stale `--expected-revision` is refused `revision-conflict` (exit 1) and writes nothing. `attested` and `unchanged` exit 0; every other outcome exits 1; malformed flags exit 2. Without a durable `--state-dir` it refuses `state-dir-required` (exit 1).
- `fleet-v2 merge import --repository <owner>/<repo> --legacy-state-dir <path> [--apply --grant <id> --project <id>]` is a dry-run unless `--apply` is paired with both `--grant <id>` and `--project <id>`. `--apply` verifies the standing `merge:import-shadow` grant through the authorization port BEFORE any legacy read, queue read, queue write or journal write, journals each non-empty apply into the separate `<stateDir>/shadow-intake-journal.json` (an intent before the queue writes, one final `applied` result after; never into `cutover-journal.json`), and refuses with exit 1 on any grant refusal (`grant-missing`, `grant-expired`, `grant-revoked`, `grant-wrong-scope`, `grant-wrong-repository`, `grant-wrong-project`, `grant-digest-mismatch`, `grant-not-approved`, `grant-id-mismatch`), `authorization-unavailable`, `journal-unavailable` or `journal-refused`. `--authority` is removed: it is a CLI usage error (exit 2), with or without `--apply`, and `--apply` without `--grant`/`--project` is also a usage error (exit 2). `grantId` is a non-secret handle and may be printed.
- `fleet-v2 merge decide --repository <owner>/<repo> --pull-request <n> --head <40 hex> [--base main|chain/<name>] [--timeout <duration>]` journals (into `run-journal.json`) the shadow merge decision the merge pass would reach for that one pair, without any queue write or forge write. Only `journalled` and `already-journalled` exit 0; every refusal, `not-ready` and `budget-exhausted` outcome exits 1, and malformed flags exit 2.
- `fleet-v2 state check` and `fleet-v2 daemon status` are read-only.
- `fleet-v2 conductor status` is the status read.

### Standing `merge:import-shadow` grants (GR1a2)

The unattended timer's standing grant is recorded, resolved and revoked through `coordination`:

- Create one with `fleet-v2 coordination request-decision --kind action-decision --action-scope merge:import-shadow --project-id <id> --proposal-digest <digest> --policy-revision <rev> --repository <owner>/<repo> --expires-at-iso <iso>`. The CLI derives the request id — `shadow-import-<sha256 of { scope, owner, repo, expiresAtIso }>` — from those coordinates, so a hand-typed `--request-id` that does not match is refused (exit 2) instead of recorded. The grant is head-free: no `--expected-head-sha` is taken. The grant's moment is the composition root's clock alone; a request-supplied `nowIso` is ignored.
- Resolve one with `coordination resolve-auth --project-id <id> --action-scope merge:import-shadow --authorization-grant-id <grantId> --repository <owner>/<repo>`. The resolve re-checks the digest of the stored coordinates and the expiry against the server clock on every call, and never names a commit.
- Revoke one with `fleet-v2 coordination revoke-grant --grant-id <grantId>`. The result is typed (`revoked` with the `grantId`, or `refused` with a reason such as `grant-missing`, `grant-wrong-scope` or `grant-already-revoked`); the grant id is a non-secret handle and may be printed, while secret-shaped values never are.

To issue a fresh grant after a revocation, record different coordinates — for example a different `--expires-at-iso` — because identical coordinates hash to the already-recorded request id.

### Release grants (RR1)

A release grant (`release:install`, `release:swap`, `release:rollback`) is bound to the release root it names:

- Create one with `fleet-v2 coordination request-decision --kind action-decision --action-scope release:install|release:swap --project-id <id> --expected-head-sha <sha> --proposal-digest <digest> --policy-revision <rev> --release-root <path>`. `--release-root` is required for every `release:*` scope and refused for all other scopes. It is normalized via `realpath` (symlinks resolved; a path that does not resolve to an existing directory is a usage error, exit 2, never echoing the path) and bound into the request id: `release-grant-<sha256 of { scope, projectId, expectedHeadSha, releaseRoot, nonce }>` (the CLI generates the per-request nonce; a repeat request with the same coordinates is a new record, not a replay). A hand-typed `--request-id` that does not match the derived one is refused (exit 2) instead of recorded. The owner's Ed25519 decision signature covers `{ requestId, projectId, actionScope, expectedHeadSha, decisionRevision, grantId, state }` and not `releaseRoot` itself — the root is covered because the signed `requestId` is its digest.
- Resolve one with `coordination resolve-auth --project-id <id> --action-scope release:<action> --expected-head-sha <sha> --release-root <path>` (or through `fleet-v2 release install|swap|rollback`, which forwards the realpath-resolved root). The resolve re-checks the digest of the stored coordinates on every call: a record whose id does not carry the `release-grant-` prefix (a pre-RR1 unsigned root) fails closed, and a mismatched or tampered root is refused `release-grant-digest-mismatch`. A grant bound to one root never authorizes an operation on another (`release-grant-root-mismatch`).

  The release root named in the grant (`--release-root`) is the same path the operation runs on: `fleet-v2 release install --root <path>` and `fleet-v2 release swap --root <path>` each take `--root <path>`, and that path is realpath-normalized the same way before use, so it must match the grant's `--release-root` (their digests must be equal). A `--root` that normalizes to a different directory — a different checkout, a moved tree, or a symlink resolving elsewhere — does not satisfy the grant and is refused before any mutation.
- The consumption re-checks the same digest before the idempotent replay return, so a moved root is refused even when a receipt already exists.

Status does not evaluate S1–S12. A completed status is not a shadow pass. Do not start `conductor run --live` from this runbook.

### Arming the scheduled record-day (OD7a2)

In scheduled mode (`--scheduled`, the flag the rendered `fleet-v2-shadow-record-day.timer` passes), `cutover shadow record-day` fails closed and writes NOTHING before any of these hold: the standing `merge:import-shadow` grant does not provably cover the whole UTC day, the day's first `job` tick lands after `00:15Z` (or only non-`job` events precede it), the day has fewer than 720 in-day ticks, or S12 cannot decide. A held guard prints one line `record-day skipped <reason>` (`partial-day`, `too-few-ticks`, `late-last-tick`, `coverage-gap`, `grant-unavailable`, `grant-not-covering-day`) and exits 0; an unreadable daemon-events projection or an `unknown` S12 — including `daemon-events-corrupt`, a dropped (corrupt) `events.jsonl` line bracketed inside the day's parsed records — exits 1. Do not pause the daemon during an evidence day: a pause longer than the gap limit makes the day unrecordable. `late-last-tick` means the day's last in-daemon tick landed more than 15 minutes before `24:00Z`; `coverage-gap` means two neighbouring in-day ticks (or a day boundary and a tick) are more than 15 minutes apart — paused ticks emit `jobs: []`, so a long pause shows up as one of these two skips rather than as a recorded `fail`. This is what keeps the arming day from recording a sticky `too-few-ticks` failure or mixing pre-arming shell merges into S1.

The complete arming sequence, in order:

1. **Stop the conductor before the release swap**: inspect active runs with `fleet-v2 conductor status`, halt with `fleet-v2 conductor halt`, and stop any active run with `fleet-v2 conductor stop <runId>` (it is refused while a driver lease is live; see `stop-a-run.md`).
2. **Install and swap the release** (the install only adds a new build folder and may run while the driver is live; the swap is refused then, `driver-lease-live`):
   - `fleet-v2 release install --root <path> --sha <40 hex> --source <path> --apply --project <id>`
   - `fleet-v2 release swap --root <path> --sha <40 hex> --apply --project <id>`
3. **Pre-sign, request, and resolve the standing `merge:import-shadow` grant**:
   - Pre-sign (the owner signs the standing grant's answer file from its coordinates, BEFORE `request-decision` records the awaiting request): `fleet-v2 coordination sign-decision --pre-sign --action-scope merge:import-shadow --repository <owner/repo> --project <id> --expires-at <iso> --key <path> --yes`.
   - Request: `fleet-v2 coordination request-decision --kind action-decision --action-scope merge:import-shadow --project-id <id> --proposal-digest <digest> --policy-revision <rev> --repository <owner>/<repo> --expires-at-iso <iso>` (prints `<requestId>` = `shadow-import-<sha256>`; it MUST use the IDENTICAL `--expires-at-iso` ISO string the pre-sign step used, because the request id is the digest of those coordinates).
   - Resolve: `fleet-v2 coordination resolve-auth --project-id <id> --action-scope merge:import-shadow --authorization-grant-id <grantId> --repository <owner>/<repo>` (must resolve `authorized` **before** enabling `fleet-v2-daemon.timer`). The `<grantId>` used here — and later passed to `merge import --apply --grant <grantId> --project <id>` — is the `grantId` printed by the pre-sign step's output; it is derived deterministically from the coordinates and is a non-secret handle.

   To revoke a pre-signed grant before `request-decision` has recorded its awaiting request, delete its answer file (`<stateDir>/decisions/<requestId>.json`); the recorded awaiting request is then never approved.
4. **Install and enable the systemd user units and linger (only AFTER the grant resolves approved)**:
   - `fleet-v2 hosts daemon install --scheduler systemd --apply`
   - `loginctl enable-linger`
   - `systemctl --user enable --now fleet-v2-daemon.timer fleet-v2-shadow-intake.timer fleet-v2-shadow-record-day.timer`
5. **First recordable day rule**: the first recordable shadow day is the **first full UTC day after arming** whose entire `[00:00Z, 24:00Z)` window is covered by the approved, unrevoked, unexpired `merge:import-shadow` grant. On the arming day itself, either the grant was approved after `00:00Z`, the first `job` tick falls after `00:15Z`, or `totalTicks < 720`, so `cutover shadow record-day --scheduled` prints `record-day skipped <reason>`, writes nothing, and exits 0, preventing a sticky `S12` failure or mixed pre-arming `S1` merges.

When turning shadow off, disable `fleet-v2-shadow-record-day.timer` alongside `fleet-v2-shadow-intake.timer` (the rendered pair is removed by `hosts daemon uninstall --scheduler systemd --apply`).

## Switch preconditions

`cutover switch` is mounted. It requires `--expected-revision`, `--operation-id`, and `--relaunch-plan-digest` (64 lowercase hex), with optional `--now-iso` and `--deadline-iso`. A bare `fleet-v2 cutover switch` exits 2 as a usage error. It does not print `move-not-implemented`.

`cutover switch` reads `<stateDir>/cutover-shadow.json` via `composeCutoverShadowEvidence`: the newest UTC day — 1 all-pass day with at least 20 merges and a non-null `releaseSha` (owner decision 2026-11-17) — all S1–S12 recorded as `pass`. `cutover shadow record-day` (SH8a) produces the day this reads. The composer's staleness check uses the daemon clock (`daemon.now()`). It never takes the operator's `--now-iso`. `--now-iso` is the clock the criterion reader uses for its future-day check.

`cutover switch` cannot pass evidence while the recorded day is unpinned. Since SH20, `record-day` binds the recorded day to the installed `current` verified release sha (or `null` when unpinned, which still composes to `release-changed` / `shadow-evidence-absent`): a day recorded with no verified `current` release installed keeps the recorded window at `release-changed`, and the switch refuses `shadow-evidence-absent`.

A window that passes the evidence gate then runs the last closed gate, `countUnrecordedLanes` (CO30c), wired in `apps/cli/src/composition.ts` over the read-only relaunch inventory and the read-only project-profile listing. Gate order: shadow evidence, lanes, daemon status, daemon pause, train pause. The gate:

- refuses `unrecorded-lanes` when any listed worktree of an active profile's clone is unrecorded — idle leftovers included (an unrecorded worktree is lane work nothing explains until `relaunch apply` has adopted it). Remove leftover worktrees from the clone's `worktreeRoot` (with `git worktree remove`) before running `cutover switch`.
- refuses `unknown` / `unrecorded-lanes-unknown` when the listed worktrees outnumber the lanes the inventory accounted for beyond each clone's own main worktree: a worktree listed outside the clone's declared `worktreeRoot` is silently dropped by the inventory, so the switch is never performed on an inventory that cannot vouch for what it did not see.
- refuses `conductor-driver-live` while the driver lease is live: a driver is still active on the installation, so the switch does not proceed under it. (The `conductor-halted` flag is different: it is read from the halt marker, which means the conductor is halted — a pause state, not an active driver — so it does not refuse this gate; an unreadable halt marker is already `unknown`.) An unreadable or unknown driver-lease state refuses as `unknown` / `unrecorded-lanes-unknown`.
- answers `unknown` / `unrecorded-lanes-unknown` when lane coverage cannot be read: zero active project profiles (a missing `project-profiles.json` reads as empty and never passes 0/0), an unreadable `project-profiles.json`, `lane-runs.json`, `attempts.json`, `conductor-halt.json` or `conductor-driver-lease.json`, a clone whose host is absent from the installation (`unknown-worktree-read`), a failed worktree listing (`unknown-worktree-read`), or a failed runner read or unavailable runner (`unknown-runner-state`).
- never refuses on `unproven-lane-records`: an unproven record is listed in `relaunch inventory` output and counted there, but it does not block the switch.

The gate reads only read-only store instances, so a corrupt store file is answered `unreadable` and never quarantined. A switch that one of these gates refuses, or answers `unknown`, writes nothing itself; what an earlier try has written stays. Once every gate has passed, the switch appends its intent, writes the stop mark of the shell train, waits for its answer, saves the `switched` record and appends its result. `shell-not-stopped` comes after the intent and the mark: the journal then holds the intent, and the shell train stays stopped. Repeat the same command, or give up with `cutover release-shell`.

### Operator sequence and shadow-park handling

The switch runs while the daemon is paused, and the flip happens after it:

1. `fleet-v2 daemon pause`
2. `fleet-v2 cutover switch --expected-revision <n> --operation-id <id> --relaunch-plan-digest <64 hex>`. The first call normally answers `shell-not-stopped`; repeat the same command after a minute until it answers `completed`. Never go on to step 3 before that.
3. Set `shadow: false, unattended: true` in the installation policy (the flip).
4. `fleet-v2 daemon resume`

Two orderings are never acceptable:

- Never flip before the switch: repositories already marked live when the switch runs are not shadow parks, so their parked entries are not released by the switch and are stranded parked.
- Never resume before the flip: a resumed shadow daemon re-parks released entries silently, and a stored `switched` record cannot switch again (`not-shadow`), so the parks would never be released by a switch.

Rollback is the reverse: 1. `fleet-v2 daemon pause`; 2. `fleet-v2 cutover rollback --expected-revision <n> --operation-id <id>`, repeated until it answers `completed`, because only then the shell train merges again; 3. set `unattended: false, shadow: true` (back to shadow); 4. `fleet-v2 daemon resume`. Each other answer is explained under `Who merges, and the way out`.

During `cutover switch` itself, the shadow parks are handled as follows:

- The switch reads the merge policy (`daemon.mergePolicy`) and journals every ordinary `parked` entry of a shadow repository (keys `cutover/shadow-park-<digest>@<revision>`) into the separate `<stateDir>/shadow-park-journal.json` store (schema v3; `cutover-journal.json` stays schema v2), then releases each back to `queued`, clearing `notBeforeIso` and preserving the `attempt` history — so an entry already at `maxAttempts` still drops on its first live evaluation, not by the release itself.
- Live-policy repositories (`shadow: false`) are left untouched.
- Shadow-persisted `ready` entries and `would-drop` / `would-supersede` decisions are left to the first live pass; the switch neither replays nor releases them.
- `vetoHoldParks` — shadow-repository `parked` entries with `reason: 'veto-hold'` — are counted and reported alongside `releasedParks` but never released by the switch.
- `shadow-park-journal.json` uses schema v3 while `cutover-journal.json` stays v2: an older release that accepts only v1/v2 journals cannot read `shadow-park-journal.json` after a rollback, which is an accepted consequence of the separate store.

Fail closed, and never treat an unknown or partial ledger as a pass:

- No durable state directory, or no `cutover-shadow.json`: `shadow-evidence-absent` (exit 1), naming every criterion S1–S12.
- Fewer than 1 day, a stale newest day (more than one UTC day before the daemon clock), or a null `releaseSha`: `shadow-evidence-absent` (exit 1), naming every criterion.
- A newest day after `--now-iso`, fewer than 20 merges on the required shadow day, or any S1–S12 recorded `fail` or missing: `shadow-criteria-failed` (exit 1), naming the failed criteria (every criterion when the window shape or the merge floor fails).
- Unreadable, malformed, null, or corrupt `cutover-shadow.json`, including a verdict other than `pass` or `fail`, or duplicate or non-array days: `unknown` / `shadow-evidence-unreadable` (exit 1). This is not absence.
- A newer `schemaVersion`: `unknown` / `shadow-evidence-unknown-version` (exit 1). This is not absence.
- A deadline already past: `unknown` / `deadline-exceeded` (exit 1).

Three residuals, owner-accepted 2026-11-17 and NOT fixed by this unit (CO30c). Do not work around them here:

- Release vs installed at switch time: release binding is weakened — with 1 all-pass day (owner decision 2026-11-17) it means only that the newest day's `releaseSha` is non-null, and `release-changed` now means unpinned (narrowed by SH20: each day's `releaseSha` is derived from the installed `current` verified release at `record-day` time). Nothing compares that recorded sha to the installed `current` release again at `cutover switch` time, so a release installed after the last day is not re-checked.
- Digest re-verify/version: verdict digests are not re-verified, and there is no evaluator or digest-format version, so an older-format or hand-edited day is not detected. Only shape, freshness, and the gates stand behind a passing window.
- One-sided freshness: real behaviour (fix dated 2026-11-17): `isStale` rejects only days older than the daemon clock, and the future-day check uses the operator's `--now-iso`. There is no reverse freshness signal (nothing proves the ledger was read against the state a relaunch plan was built from); the switch relies on shape, the gates, and those two checks only.

For clarity: "pinned" throughout this runbook means the installed `current` verified release under the release root parsed from the configured `daemon.cliPath` — the release `record-day` binds each day to and the one S2/S10/S11 inspect.

Checks the operator can run today, each of which is not itself a completed switch:

- `cutover status` — an `unknown` outcome is exit 1, not a go.
- `cutover shadow report` — only when `outcome` is `completed`, `equal` is true, and `complete` is true.
- `merge import` without `--apply`.
- `state check`.
- Before the first `release install`: create the release root directory yourself — the install never creates it, and a missing root is refused (`release-root-missing`). The installation's `daemon.cliPath` must be `<root>/current/apps/cli/dist/bin.js`, and the `--root` you pass must resolve to that same root.
- `release install` without `--apply` — it writes nothing; `--apply` is deployment authority and still does not record a cutover switch.
- `hosts daemon install --scheduler systemd` without `--apply` — it prints `would-write` and the enable and linger lines, and does not run them.
- `relaunch inventory` and `relaunch plan` change no lane, `relaunch apply` without `--apply` is a dry run, see `relaunch.md`.

## Who merges, and the way out

Two trains can merge: the shell train (the old scripts) and the platform (`fleet-v2-daemon`). Never both. The cutover record says whose turn it is. The stop mark, the file `merge-owner` in the folder of the shell train (`daemon.shadow.legacyStateDir` in the installation file), holds the shell train, and `merge-owner.ack` is its answer.

### Nothing merges: what to do

Run the commands on the host of the daemon, with the same state folder (`--state-dir` or `FLEET_STATE_DIR`) as the daemon. Each command may be repeated. Exit code 0 with `completed` is done; any other answer is in the table below.

1. `fleet-v2 cutover status`. Write down `state`, `revision`, `daemonPause` and `trainPause`. When it answers `unknown`, look up its reason in the table.
2. `trainPause` is `paused`: somebody has stopped everything on purpose, or a switch of an older build was cut short. Read the row `kill-all-pause-set` before you go on.
3. `state` is `switched`: the platform merges, but not while `daemonPause` is `paused`. When nobody paused it on purpose and the policy says `shadow: false`, `fleet-v2 daemon resume` is enough. To give merging back to the shell train, run `fleet-v2 cutover rollback --expected-revision <revision> --operation-id <id>`. The id is any new name, such as `rollback-1`; use the same one when you repeat the command.
4. `state` is `shadow` or `rolled-back`: the shell train should merge. When it does not, run `fleet-v2 daemon pause`, then `fleet-v2 cutover release-shell --expected-revision <revision>`.
5. `state` is `retired`: the platform merges, with the same two checks as for `switched`, and there is no way back by command while the stop mark is in order. Look for the fault in the platform (`fleet-v2 daemon status`).

After `completed` the shell train merges at its next tick. The daemon stays paused. Before `fleet-v2 daemon resume` set the policy back to `unattended: false, shadow: true`.

### What an answer means

| Answer | Command | What to do |
| --- | --- | --- |
| `daemon-not-paused` | switch, `release-shell` | `fleet-v2 daemon pause`, then the same command. |
| `shell-not-stopped` | switch | The shell train has not answered yet. Repeat the same command after a minute, or give up with `release-shell`. Until then the shell train stays stopped. |
| `platform-not-stopped` | rollback, `release-shell` | A merge of the platform still runs or may still finish. Repeat the same command every minute; it can take ten minutes. |
| `platform-state-unreadable` | rollback, `release-shell` | The merge policy (the installation file) or a lease file under `daemon/leases/merge` in the state folder cannot be read. The same answer comes when a lease file is missing and the run journal `run-journal.json` cannot be read. `fleet-v2 state check` names a damaged file of the state folder; it does not read the installation file. Put a lease file right as under `A file that stays unreadable`, with the wait named there. For the run journal do this in this order, also when there is a backup: stop the conductor, because it writes this file; do steps 1 to 3 there; move `run-journal.json` and, when it is there, `run-journal.json.tail` out of the state folder; put both back from the same backup, or leave them out when there is none (the history of all lanes is then gone from the state). A backup does not hold the newest merges, so without the wait both trains could merge. Then the same command, and start the conductor and the timer of the daemon again. |
| `kill-all-pause-set` | rollback, `release-shell` | Somebody has stopped everything with `fleet-v2 killall`. Find out why first. Nobody merges until the pause is lifted. 1. When lanes have to stay stopped: `fleet-v2 conductor halt`. 2. `fleet-v2 killall --lift`. It clears the kill-all pause and the kill-all halt, never the conductor halt of step 1. 3. The same command again. |
| `train-pause-unreadable` | status, switch, rollback, `release-shell` | `killall-train-pause.json` in the state folder cannot be read. Put it right, then the same command. |
| `revision-conflict` | all | The revision is not the stored one. Take it from `cutover status`. When it was right, the answer file of the shell train was damaged, or the stop mark is far ahead: repeat the same `release-shell` after the next tick of the shell train. |
| `intent-digest-mismatch` | switch, rollback, retire | The operation id, or the plan digest of a switch, is not the one of the first try. Use those of the first try. When they are lost (switch, rollback): `release-shell` with the revision that `cutover status` shows. |
| `not-switched` | rollback, retire | There is no switch to end at this revision. After a rollback that was cut short, or when the shell train does not merge: step 4 above. |
| `not-shadow` | switch | Look at `state` in `cutover status`. `switched`: the switch is saved already, go on at step 3 above (repeated with its first revision, the switch answers `revision-conflict`). `rolled-back`: run `release-shell`, then switch with the new revision and a new operation id. `retired`: the cutover is complete, there is nothing to switch. |
| `shadow-evidence-absent`, `shadow-criteria-failed`, `unrecorded-lanes`, `conductor-driver-live` or another reason of a gate | switch | On the first try nothing was changed. After a `shell-not-stopped` the shell train stays stopped: put the reason right and repeat the same command, or give up with `release-shell` and the revision that `cutover status` shows. |
| `platform-merges` | `release-shell` | The cutover is retired and complete; the platform merges. Nothing is changed. |
| `shell-stop-mixed` | rollback, retire | The switch was made by a build without the stop mark. Run `release-shell`. |
| `shell-stop-mixed` | switch | A kill-all pause was set since the first try. Lift it as under `kill-all-pause-set`, then the same command. |
| `shell-stop-not-bound` | rollback, retire, `release-shell` | This build does not know the stop mark. Use the build that began the move. |
| `shell-stop-write-failed`, `shell-stop-unreadable` | switch, rollback, `release-shell` | The folder of the shell train is not set (`daemon.shadow.legacyStateDir`) or cannot be written or read. Put it right, then the same command. |
| `cutover-record-unreadable` | all | See `A file that stays unreadable`. Nothing was changed. |
| `cutover-record-unknown-version` | status, switch, rollback, retire | A newer build wrote the record. Use that build. Without it: do steps 1 to 3 under `A file that stays unreadable` (stop the timer, see that the last run has ended, wait ten minutes), then `fleet-v2 daemon pause`, then `release-shell`, then start the timer again. Without the wait both trains could merge. `cutover status` shows no revision then; any whole number from 0 works, such as `--expected-revision 0`. |
| `journal-unreadable`, `journal-append-failed` | switch, rollback, retire | `cutover-journal.json` cannot be read or written. `release-shell` does not need it: use that to give merging back. |
| another answer that ends in `-unreadable` or `-write-failed` | all | The disk is full or a file is damaged. `fleet-v2 state check` names the file. Put it right, then the same command. |

`release-shell` gives merging back from every state but two: a retire that is complete (`platform-merges`) and a record that cannot be read (`cutover-record-unreadable`).

A `completed` answer of `release-shell` with a `nextStep` says that a kill-all pause was set, or became unreadable, during the command. The shell train merges all the same, because it does not read that pause.

### A file that stays unreadable

1. Stop the timer of the daemon: `systemctl --user stop fleet-v2-daemon.timer`. Start no `daemon tick` by hand.
2. See when the last run ended: `systemctl --user show fleet-v2-daemon.service -p ActiveState -p InactiveEnterTimestamp`. While `ActiveState` is `activating`, a run is active: ask again.
3. Wait until ten minutes have passed since `InactiveEnterTimestamp`; when it is empty, ten minutes from now. A merge that the last run sent may take effect that long, and without its lease file a command sees it only in the run journal. Too short a wait can let both trains merge.
4. Put the file back from a backup. Without one, move it out of the state folder; do not delete it.
5. For the record `cutover.json`: `fleet-v2 daemon pause`, then `fleet-v2 cutover release-shell --expected-revision <n>`. After moving it away `<n>` is 0; after putting it back it is the revision that `cutover status` shows. For any other file: the command that was refused.
6. `systemctl --user start fleet-v2-daemon.timer`.

### Before you change something

- Before the state folder or the folder of the shell train is restored from a backup, stop the timer of the daemon and the timer of the shell train, and wait as in steps 2 and 3 above: the backup does not hold the lease of the last run. Afterwards run `daemon pause` and `release-shell`, then start both timers.
- Set `daemon.shadow.legacyStateDir` before the switch and keep it. Without it a rollback saves the record and then stays at `shell-stop-write-failed`.
- Finish a switch, or run `release-shell`, before an older build or a new version of the shell train is installed.
- Keep the folder of the shell train with `merge-owner` and `merge-owner.ack` after a retire: the platform merges only while both are there.
- An entry `ambiguous` with the code `shell-stop-bound` in `cutover-journal.json` is no error: a switch begun without the stop mark went on with it.

## Rollback

The rollback window is 14 days (`CUTOVER_ROLLBACK_WINDOW_DAYS`).

`fleet-v2 cutover rollback --expected-revision <n> --operation-id <id>` exists, with optional `--now-iso` and `--deadline-iso`. It pauses the daemon, requires a stored `switched` record, saves the `rolled-back` record, waits until no merge pass of the platform can still write, and then lifts the stop mark of the shell train; neither sets nor lifts a kill-all pause. A record that was never switched is refused `not-switched` (exit 1). `cutover switch` is mounted and, with `countUnrecordedLanes` wired (CO30c), can write `switched` when the evidence gate, the lanes gate, the daemon-status gate, the daemon-pause gate and the train-pause gate all pass. An unreadable store is `unknown` (exit 1), not success.

`fleet-v2 daemon pause` exists as its own command.

`merge export` and `merge export --legacy` are not commands: `fleet-v2 merge export` exits 2. Plan §3.4 step 5 has no CLI yet. Do not invent flags. Merges already made stay made.

## Retirement

`cutover retire` is mounted. It requires `--expected-revision` and `--operation-id`, with optional `--now-iso` and `--deadline-iso`. A bare `cutover retire` exits 2. With no stored `switched` record it refuses `not-switched` (exit 1) and writes no journal. After the 14-day rollback window it saves `retired`; it lifts no stop mark, and neither sets nor lifts a kill-all pause.

S13 (every §1 cutover-plan ledger row has an evidence link / `verified`) moved from the shadow switch window to this retirement gate per owner decision 2026-11-18, and is implemented (BL14b): `cutover switch` reads S1–S12 only, and `cutover retire` now demands the §1 cutover-plan retirement ledger at `<stateDir>/cutover-retirement-ledger.json` before it writes anything. The ledger is read only (no lock, no quarantine; a symlink or an over-large file is refused) and must record one row per script in the §1 inventory of `docs/planning/2026-11-03_cutover-plan.md`, each row `{ script, verified, evidenceLink }` with `verified` true and a non-empty `evidenceLink`. Fail-closed codes (all exit 1, no writes, no path echo):

- `refused` `retirement-ledger-absent` — the reader is not wired (in-memory mode) or the ledger file does not exist.
- `refused` `retirement-ledger-failed` — the ledger is empty, or a present row is unverified or has no evidence link.
- `unknown` `retirement-ledger-unreadable` — the file cannot be parsed or read, or its shape is not exactly one row per §1 script (a missing, extra or duplicated script row, over-long or secret-shaped text).
- `unknown` `retirement-ledger-unknown-version` — the ledger's `schemaVersion` is a newer schema than this build reads.

A past `--deadline-iso` is `unknown` `deadline-exceeded` before the ledger is read.

`LegacyTrainStateReadAdapter` stays while shadow report and merge import read the shell state directory.

`hosts daemon uninstall --scheduler systemd` removes fleet-v2 units only, and only with `--apply`. It does not remove a shell timer and it does not archive shell state.

Deleting `tools/fleet-v2-orchestrator/` is a change in the other repository, not a command here.

## Owner key pinning and rotation

The installation file pins the owner's Ed25519 public key in the optional `owner`
section: `owner.publicKey` is the canonical base64 encoding of exactly 32 raw key
bytes. The parser (`packages/installation/src/owner.ts`) refuses non-strings,
over-long values, anything carrying a private-key or credential shape, and any
string that is not canonical base64 of 32 bytes; it never echoes the offending
value. A raw Ed25519 seed is also 32 bytes, so the screen cannot distinguish a
seed from a public key — never paste a seed there. A file that pins
`owner.publicKey` and also carries `waves.ownerPublicKey` is refused unless the
two agree, so a file cannot name two different owner keys.

### Moving the installation file out of every checkout

`loadInstallation` refuses to return a pinned `owner.publicKey` from an
installation file that lies inside a git checkout or worktree — including the
repository's own `<repo>/installation/fleet.json`, because the repo checkout is
exactly where local agents work — or inside any `hosts.*.worktreeRoot`, or
carried by a symlink, a non-regular file, a file the process uid does not own,
or a group/other-writable file (`owner-key-installation-untrusted`). Arming
step: move the installation file out of every checkout to
`~/.config/fleet-v2/fleet.json` (`0600` in a `0700` directory) and point
`FLEET_INSTALLATION_FILE` at that path in the CLI shell profile and in the
systemd user `EnvironmentFile` drop-in shared by the daemon, train, and
conductor units. One line of warning: a git-tracked `$HOME` (or `~/.config`)
defeats this move remedy, so keep `~/.config/fleet-v2` outside any repository.

### Pinning and rotating the key

Pin `owner.publicKey` by editing the installation file directly — no `hosts`
or `policy` subcommand writes the `owner` section — with the canonical base64
encoding of the 32-byte raw Ed25519 public key. A raw Ed25519 seed is also
32 bytes, so the secret screen cannot distinguish a seed from a public key:
never paste a seed. `waves.ownerPublicKey` is non-authoritative; it is
accepted only when it equals `owner.publicKey`.

Rotate by replacing `owner.publicKey` in the installation file, and restarting the
API and the daemon so the new key is what every consumer reads. Pending decisions
signed under the old key will fail verification and must be re-requested.
Rotation is a file edit plus a restart, not a command.

### The same-uid limit

`~/.config/fleet-v2/fleet.json` (`0600`, in a `0700` directory) keeps remote
lanes and repo-checkout agents from writing the installation file or the
pinned key via the worktree check. It does not keep a local process safe: any
process running as the owner's uid can still read and write these files. The
follow-up that closes this is to run local agents under a separate system
user.

## Not this runbook

Removing adapters, adding `merge export`, starting `conductor run --live`, printing secrets, treating exit 1 `unknown` as an empty shadow, or starting, scheduling, or arming the live shadow daemon (OD-7).
