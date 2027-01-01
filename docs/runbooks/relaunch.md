# Relaunch plan and apply

_Status: operator runbook._

This runbook covers `fleet-v2 relaunch inventory`, `plan`, `request-grant` and
`apply` for an installation moving from legacy lanes to conducted runs. Every
command below reads `--state-dir <state dir>` (or `FLEET_STATE_DIR`) and the
installation file named by `FLEET_INSTALLATION_FILE`. Exit codes are 0 for
completed, 1 for refused or unknown, and 2 for a usage error.

## Before you start

Use a durable `--state-dir <state dir>` and a valid installation config; a
disposable in-memory state cannot hold a relaunch plan or its grant. Stop the
conductor driver first and wait until `fleet-v2 conductor status` shows no live
lease, as in `stop-a-run.md`. `relaunch apply` does not check the driver lease:
this step is the operator's. Do not stop the conducted runs themselves — the
plan leaves them running.

## Inventory and plan

```text
fleet-v2 relaunch inventory [--host <name>]
fleet-v2 relaunch plan [--host <name>] [--max-active-runs <n>] [--dispatch-stagger-ms <ms>] [--deadline <iso>] [--now <iso>]
```

Both read the registered clones of the active project profiles and sort every
listed worktree into three populations:

- `conducted`: a live lane run has no steps and is never touched.
- `attempt-recorded`: an attempt record owns the lane.
- `unrecorded`: no record owns it; its lane id is `worktree-` plus 12 hex
  characters.

For the two non-conducted populations, the step order is `save`, `abort` (only
when the runner is running), `adopt`, `redispatch`. Each step is keyed
`relaunch/<plan digest>/<lane id>/<step>`. Conducted lanes and chain heads come
first; the remaining lanes are ordered by dependencies and admitted in waves of
at most `--max-active-runs` (default 8), staggered by `--dispatch-stagger-ms`
(default 20000) per runner endpoint. A conducted lane has `admissionWave` 0;
a lane with a `redispatch` step has a wave of 1 or more.

`relaunch inventory` prints worktree paths on the operator's terminal only; the
stored plan holds none. `relaunch plan` stops, aborts, adopts and dispatches
nothing: it writes one immutable plan stored under its 64-lowercase-hex
`planDigest`. Repeating an identical plan reuses that stored plan.

## Grant

```text
fleet-v2 relaunch request-grant --plan-digest <plan digest> --policy-revision <revision> [--now <iso>]
```

It prints three commands: `coordination request-decision`,
`coordination sign-decision` and `coordination resolve-auth`. Run them in that
order. The printed `--now-iso` is the request's creation instant; the request
must be recorded within 5 minutes of it. The resulting grant covers this one
plan digest under the `relaunch` project, lasts at most 7 days from creation,
can be revoked, and serves every wave of the plan — it is not consumed by one
call.

## Apply

```text
fleet-v2 relaunch apply --plan-digest <plan digest> [--apply --grant <grant id>] [--save-inputs <json>] [--adopt-inputs <json>] [--now <iso>] [--deadline <iso>]
```

Without `--apply` this is a dry run (`"outcome": "dry-run"`) and writes nothing.
With `--apply --grant <grant id>`, each live apply call runs one wave
(`"outcome": "applied"`, `"wave": <n>`); repeat the same call until it answers
`"wave": null`. An adopted lane is started by the conductor later, not by this
command; the apply only journals step intents and never calls
`prepareFixAttempt`.

`--save-inputs` and `--adopt-inputs` each take one dense JSON array of plain
objects. Every call needs one `--save-inputs` entry for each lane that is not
`conducted` and one `--adopt-inputs` entry for each lane whose `adopt` step is
not yet completed. The fields, with placeholder values:

- `ApplyRelaunchSaveInput`: `laneId`, `attemptId`, `worktreePath`, `clonePath`,
  `recordedHost` (the attempt runner block, or `null`), `baseCommit`,
  `allowedPathPrefixes`, optional `policyProtectedPaths`.
- `ApplyRelaunchAdoptInput`: `laneId`, `projectId`, `planRef`, `baseBranch`,
  `workOrder`, `brief`, `attempt`, `run`, optional `source` (derived from the
  completed `save` journal entry when omitted). The nested objects carry
  `workOrder` (`workOrderId`, `taskId`, `repository`, `baseCommit`,
  `ownedPaths`, `policyRevision`), `brief` (`briefId`, `briefText`,
  `expectedBriefDigest`, `prosePath`, `manifestPath`, `reviewerModel`,
  `acceptanceSpec`), `attempt` (`attemptId`, `endedAtIso`) and `run` (`runId`,
  `tier`, `seatPlanRef`, `runPolicyRevision`).

```text
--save-inputs '[{"laneId":"<lane id>","attemptId":"<attempt id>","worktreePath":"<worktree path>","clonePath":"<clone path>","recordedHost":null,"baseCommit":"<40 hex>","allowedPathPrefixes":["<allowed path prefix>"]}]'
--adopt-inputs '[{"laneId":"<lane id>","projectId":"<project id>","planRef":{"projectId":"<project id>","planId":"<plan id>","laneId":"<lane id>"},"baseBranch":"<base branch>","workOrder":{},"brief":{},"attempt":{},"run":{}}]'
```

Replace the empty nested objects with the frozen fields listed above. No input
may carry secret-shaped text.

## What is kept

Before a lane is stopped, its tracked and untracked edits (ignored paths
excluded) are saved as one commit on a save ref under `refs/fleet/saved/` in
the lane's clone; the worktree index, working tree, branch and remote are
untouched. A lane whose edits cannot be saved is not stopped, and the call ends
with `save-failed`. No worktree, branch or edit is removed.

No relaunch command prints a comparison of edits before and after. In the
clone, list the saved refs and show one saved commit yourself:

```text
git for-each-ref --format='%(refname) %(objectname)' refs/fleet/saved/
git show <saved commit>
```

## Refusals

Every refusal below is a fixed code with exit 1.

| Code | Meaning | Next step |
|---|---|---|
| `grant-missing`, `grant-expired`, `grant-revoked`, `grant-not-approved` | no valid owner grant | request and sign a new grant, or sign the open one |
| `grant-wrong-scope`, `grant-wrong-project`, `grant-digest-mismatch`, `grant-id-mismatch` | the grant belongs to something else | use the printed commands for this digest |
| `authorization-unavailable` | the grant could not be read | the grant could not be read; nothing was changed; try again |
| `stale-plan-state`, `unexpected-running-lane` | an input is missing or the lanes changed | check the inputs, else make a new plan |
| `save-input-digest-mismatch` | recorded save intent disagrees with these inputs | use the save inputs of the first call |
| `save-failed` | the lane's edits could not be saved | the lane was not stopped; look at its edits, then repeat |
| `abort-failed`, `adopt-failed` | save succeeded, but the lane's next step failed | the edits are saved; look at the lane, then repeat |
| `active-run-cap-reached` | adoption would exceed the active-run cap | wait until adopted lanes have finished |
| `budget-exhausted` | the apply deadline passed | repeat with a later `--deadline` |
| `invalid-request`, `invalid-clock`, `invalid-plan-digest`, `invalid-plan`, `secret-detected` | the request or an input is malformed, or secret-shaped | fix the flags and inputs; never pass secret-shaped text |
| `plan-not-found`, `plan-unreadable`, `plan-unknown-version`, `plan-digest-mismatch`, `journal-unreadable` | the stored plan or journal cannot be trusted | check the digest and state files, then make a new plan if needed |
| `out-of-order`, `step-inconsistent`, `journal-write-failed` | the step ledger disagrees or a write failed | check the recorded steps and state files, then repeat |
| `adopt-not-implemented`, `live-apply-not-implemented` | the installation lacks a required port | use a build with the port wired |

## Stopping half way and going back

Run no further apply call. Finished steps are recorded and not repeated; the
same call goes on from there, with the same inputs (different save inputs are
refused `save-input-digest-mismatch`). There is no command that undoes a
relaunch: the worktrees and saved refs are still there. Start the driver again
only after the last wave (`"wave": null`), or after deciding to leave the
remaining lanes as they are.
