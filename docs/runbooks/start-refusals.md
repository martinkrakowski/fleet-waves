# Runbook: why a start is refused or a run parks

`conductor start` answers a start it does not make with `outcome` `refused`, `no-capacity` or `incomplete`. A parked run waits with a park reason. `fleet-v2 conductor status <runId>` shows a run; [stop-a-run.md](stop-a-run.md) covers stopping one.

These tables are not complete. The closed lists are `StartLaneRunRefusal` in `packages/work-execution/src/application/ports/in/StartLaneRunPort.in-port.ts` and `LANE_RUN_PARK_REASONS` in `packages/work-execution/src/domain/lane-run-records.ts`.

## Refused starts and admissions

| Code | When it happens | Result |
|---|---|---|
| `halted` | The conductor's halt marker reads halted or cannot be read | `{ "outcome": "refused", "reason": "halted" }`, before anything is written. |
| `lane-repository-not-built` | `policy.conductor.laneRepository` is `own` and the start names an existing branch (`--from-branch`), which cannot make a lane repository yet | `{ "outcome": "refused", "reason": "lane-repository-not-built" }` with a `detail`, before anything is written. Set the key to `worktree` for this start. Runs already started go on in the form they have. |
| `work-order-not-open` | The work order is in a terminal state | `{ "outcome": "refused", "reason": "work-order-not-open" }` |
| `run-active-for-work-order` | Another run of the same work order has not ended | `{ "outcome": "refused", "reason": "run-active-for-work-order" }` |
| `no-capacity` | The global cap (`--max-active-runs`, default `1`, at most `64`) or the project's `maxConcurrentLanes` is reached, no host has a free slot, or every candidate host is draining or absent. At a start also: every candidate host is quarantined. A host with a down tunnel is not a cause: `conductor start` runs no tunnel and reads every host as up, and a later admission does not check it. | `{ "outcome": "no-capacity" }`. No new reservation is held. A later attempt of a started run waits (`admission`); it does not park. |
| `path-overlap` | The owned paths overlap those of an active run or a held reservation | `conductor start` answers `{ "outcome": "no-capacity", "reason": "path-overlap" }` with `blockedBy`, which names what holds the paths. A later attempt waits (`admission`) with the same `blockedBy`. |
| `dependency-pending` | A work order in `prerequisiteWorkOrderIds` has not merged, or cannot be read | `{ "outcome": "no-capacity", "reason": "dependency-pending" }`. Prerequisites are read before any capacity check, so a full cap never hides a pending dependency. |
| `base-red` | `policy.dispatch.holdOnRedBase` is on and a required check failed on the head of the work order's base branch | `conductor start` answers `{ "outcome": "no-capacity", "reason": "base-red" }` before it takes a seat or a slot. Runs already started go on. It needs `requiredContexts` written for the repository under `policy.merge.repos`, and it applies only to the installation's own GitHub repository; without them, or when the checks cannot be read, nothing is held. An order that repairs the base is held too: turn the key off to start it. |
| `no-host` | No lane-runner host is configured | `{ "outcome": "refused", "reason": "no-host" }` |
| `no-project-host` | No candidate host serves the run's project | At a start: `{ "outcome": "refused", "reason": "no-project-host" }`, with a detail that names the project. It never falls back to another host. For a later attempt, when the run's host no longer serves the project, the admission is refused and the run parks `step-refused` (qualifier `dispatch`). |
| `no-review-route` | No host that serves the project has a usable review route (an ssh host without `runner.authFile`) | `{ "outcome": "refused", "reason": "no-review-route" }` |
| `reserve-refused` | The capacity reserve refuses the request, or returns a reservation without a host, host kind or worktree path, which is then released | `{ "outcome": "refused", "reason": "reserve-refused" }` |
| `reservation-incomplete` | A reservation already held for the attempt lacks a host or worktree field, or the ssh alias or port its transport needs | `{ "outcome": "incomplete", "step": "reserve", "reason": "reservation-incomplete" }`. The reservation is released, so a retry starts clean. |

## Parks and other refusals

| Code | When it happens | Result |
|---|---|---|
| `cost-ceiling` | The measured `costUsd` of the run's attempts reaches `policy.perLaneCostCeiling`. An attempt without a finite `usage.costUsd` is not counted. | The run parks `cost-ceiling`. |
| `review-seat-unavailable` | No review seat is free for the review that is due, or the review transport stays busy for `policy.conductor.reviewSeatUnavailableWindowMinutes` (default `120`) | The run parks `review-seat-unavailable`. From the park that reaches `policy.conductor.maxSeatParks` (default `3`) only an operator resumes it. |
| `stop-unconfirmed` | A stop has not been confirmed | The run parks `stop-unconfirmed`. A resume from that park is refused as `stop-pending`. |
| `chain-too-long` | More than three base merges lie between a reviewed head and the current head | The earlier verdict is not carried over to the current head; the refusal is `chain-too-long`. |
