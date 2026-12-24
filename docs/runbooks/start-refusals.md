# Runbook: why a start is refused or a run parks

A refused start or admission answers with `outcome` `no-capacity` or `refused`. A parked run waits with a park reason. `fleet-v2 conductor status <runId>` shows a run; [stop-a-run.md](stop-a-run.md) covers stopping one.

## Refused starts and admissions

| Code | When it happens | Result |
|---|---|---|
| `no-capacity` | The global cap (`--max-active-runs`, default `1`, at most `64`) or the project's `maxConcurrentLanes` is reached, the owned paths overlap those of an active run or a held reservation, the review queue is full, no host has a free slot, or every candidate host is down, quarantined or draining | `{ "outcome": "no-capacity" }`. The attempt is not admitted and holds no new reservation: it is a wait, not a park. |
| `dependency-pending` | A work order in `prerequisiteWorkOrderIds` has not merged, or cannot be read | `{ "outcome": "no-capacity", "reason": "dependency-pending" }`. Prerequisites are read before any capacity check, so a full cap never hides a pending dependency. |
| `base-red` | `policy.dispatch.holdOnRedBase` is on and a required check failed on the head of the work order's base branch | `conductor start` answers `{ "outcome": "no-capacity", "reason": "base-red" }` before it takes a seat or a slot. Runs already started go on. It needs `requiredContexts` written for the repository under `policy.merge.repos`, and it applies only to the installation's own GitHub repository; without them, or when the checks cannot be read, nothing is held. An order that repairs the base is held too: turn the key off to start it. |
| `no-host` | No lane-runner host is configured | `{ "outcome": "refused", "reason": "no-host" }` |
| `no-project-host` | No candidate host serves the run's project | `{ "outcome": "refused", "reason": "no-project-host" }`, with a detail that names the project. A later attempt is refused the same way when the run's host no longer serves the project. It never falls back to another host. |
| `no-review-route` | No host that serves the project has a usable review route (an ssh host without `runner.authFile`) | `{ "outcome": "refused", "reason": "no-review-route" }` |
| `reserve-refused` | The capacity reserve refuses the request | `{ "outcome": "refused", "reason": "reserve-refused" }` |
| `reservation-incomplete` | The reserve returns a reservation without a host, host kind or worktree path | The reservation is released and the answer is `{ "outcome": "refused", "reason": "reservation-incomplete" }`. |

## Parks and other refusals

| Code | When it happens | Result |
|---|---|---|
| `cost-ceiling` | The measured `costUsd` of the run's attempts reaches `policy.perLaneCostCeiling`. An attempt without a finite `usage.costUsd` is not counted. | The run parks `cost-ceiling`. |
| `review-seat-unavailable` | No review seat is free for the review that is due, or the review transport stays busy for `policy.conductor.reviewSeatUnavailableWindowMinutes` (default `120`) | The run parks `review-seat-unavailable`. From the park that reaches `policy.conductor.maxSeatParks` (default `3`) only an operator resumes it. |
| `stop-unconfirmed` | A stop has not been confirmed | The run parks `stop-unconfirmed`. A resume from that park is refused as `stop-pending`. |
| `chain-too-long` | More than three base merges lie between a reviewed head and the current head | The earlier verdict is not carried over to the current head; the refusal is `chain-too-long`. |
