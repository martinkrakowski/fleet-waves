# Runbook: fan out a run

## What it does

Fleet defines two opt-in fan-out modes for a work order:

- **best-of-N** would start `N` candidates on the same work order and keep the candidate that passes the gate.
- **auto-split** would start declared sub-lanes for different parts of the work order and land those parts in dependency order.

Both modes are off unless the installation's `policy.fanOut` enables one for the run's tier. The modes are mutually exclusive: the installation refuses a policy that enables both children at once.

What the platform implements today is the policy and the planning rules, not the run:

| Piece | Where it lives | State |
|---|---|---|
| The `policy.fanOut` block | `@fleet/installation` (`resolveFanOutPolicy`) | Read, validated and resolved |
| Seat selection | `@fleet/work-execution` domain (`selectFanOutSeats`) | Implemented; no start path calls it |
| Winner selection | `@fleet/work-execution` domain (`selectFanOutWinner`) | Implemented; no start path calls it |
| Split planning | `@fleet/work-execution` domain (`planAutoSplit`) | Implemented; no start path calls it |

No run is fanned out today. The brief request carries no fan-out field, `brief prepare` neither validates nor freezes one, and no conductor path starts a candidate or a sub-lane, so every run stays on the single-lane path whatever the installation says. The rest of this runbook describes the policy an operator can write, the rules the domain enforces, and where each one refuses.

## Default off

`policy.fanOut` resolves to off unless the installation enables it:

| Installation policy for the run's tier | Fan-out for that tier |
|---|---|
| `policy.fanOut` absent | Off |
| `mode: "off"` | Off |
| `mode: "on"`, neither child enabled | Off |
| `mode: "on"`, `bestOfN.enabled`, but the tier is not in `bestOfN.tiers` | Off |
| `mode: "on"`, `autoSplit.enabled`, but the tier is not in `autoSplit.tiers` | Off |
| `mode: "on"`, the matching child enabled and the tier listed in that child's `tiers` | That mode is enabled for that tier |

No run path reads the resolved policy yet, so even an enabled mode leaves every run on the single-lane path.

An absent `policy.fanOut` resolves to the off default (`DEFAULT_FAN_OUT_POLICY`): `mode: "off"`, both children disabled, `bestOfN.n` `2`, `bestOfN.tiers` `[1]`, `autoSplit.maxSubLanes` `3`, `autoSplit.tiers` `[1, 2]`. A `policy.fanOut` with `mode: "off"` resolves to off as well, and `mode: "on"` with neither child enabled leaves the run on the single-lane path.

There is no second switch. A brief alone never turns fan-out on: the brief request has no fan-out field, so nothing in a brief can select a mode, declare parts, or enable fan-out for a tier. Installation policy alone decides whether a mode is enabled for a tier.

## Turn a mode on for a tier

### Installation policy

Edit the operator's v2 installation file directly. The file may be at an installation path such as `installation/fleet.json`, or be the file named by `FLEET_INSTALLATION_FILE`. The `fleet-v2 policy` command currently manages `auto-merge` only; it has no fan-out subcommand.

For best-of-N, the installation block can use this template. The angle-bracketed budget is a placeholder, so the example is intentionally outside valid JSON:

```text
{
  "policy": {
    "fanOut": {
      "mode": "on",
      "bestOfN": {
        "enabled": true,
        "n": 2,
        "tiers": [1],
        "budgetUsd": <operator-approved-positive-finite-number>
      }
    }
  }
}
```

Replace the placeholder with the operator-approved positive finite threshold before using the example. The `policy.fanOut` fields are:

- `mode`: required within a present block; exactly `"off"` or `"on"`. Its default is off when the whole block is absent.
- `bestOfN.enabled`: required when the `bestOfN` child is present; it must be a boolean. A child with `enabled: true` is allowed only when `mode` is `"on"`.
- `bestOfN.n`: an integer, either `2` or `3`; it defaults to `2`.
- `bestOfN.tiers`: a non-repeating subset of `[1, 2]`; it defaults to `[1]`. Best-of-N therefore stays off for Tier 2 unless Tier 2 is listed.
- `bestOfN.budgetUsd`: a positive finite number. It is required when `bestOfN.enabled` is `true`. If the `bestOfN` child is absent, best-of-N stays off. A present child with `enabled: true` but no valid `budgetUsd` fails installation validation.

For auto-split, use this block instead:

```json
{
  "policy": {
    "fanOut": {
      "mode": "on",
      "autoSplit": {
        "enabled": true,
        "maxSubLanes": 3,
        "tiers": [1, 2]
      }
    }
  }
}
```

The `policy.fanOut.autoSplit` fields are:

- `autoSplit.enabled`: required when the `autoSplit` child is present; it must be a boolean. A child with `enabled: true` is allowed only when `mode` is `"on"`.
- `autoSplit.maxSubLanes`: an integer, either `2` or `3`; it defaults to `3`.
- `autoSplit.tiers`: a non-repeating subset of `[1, 2]`; it defaults to `[1, 2]`.

The installation loader refuses a malformed fan-out policy. This includes an `n` or `maxSubLanes` outside `2..3`, invalid `tiers`, a best-of-N child enabled without a positive finite `budgetUsd`, a child enabled while `mode` is `"off"`, and both children enabled together. A refusal names the field and never echoes a value.

### The brief carries no fan-out opt-in

`fleet-v2 brief prepare` writes the brief manifest and its digest. The manifest freezes the brief's acceptance spec, its seat plan and the other declared fields; it has no `fanOut` entry and no `parts` entry, and the prepare use case reads no fan-out field. Therefore:

- A brief cannot select a mode and cannot declare parts.
- `brief prepare` neither validates a split nor refuses one. There is no prepare-time split refusal and no `split-unspecified` outcome anywhere in the platform.
- An edit after `brief prepare` still fails the dispatch's frozen-manifest read with `digest-mismatch`. The digest covers the manifest the prepare wrote, and that manifest carries no fan-out fields.

The split rules live in the domain instead (`planAutoSplit`). A declaration it accepts looks like this:

```json
{
  "parentOwnedPaths": ["packages/example-a", "packages/example-b"],
  "parts": [
    {
      "partId": "part-a",
      "ownedPaths": ["packages/example-a"],
      "landsAfter": []
    },
    {
      "partId": "part-b",
      "ownedPaths": ["packages/example-b"],
      "landsAfter": ["part-a"]
    }
  ]
}
```

Each part carries a `partId`, a non-empty `ownedPaths` list, and a `landsAfter` list of part ids. A declaration needs at least two parts and may have at most `maxSubLanes` parts. The parts are declared, never generated by a model.

### Cost ceiling

`policy.perLaneCostCeiling` is the cost ceiling a run parks on today. The conductor sums the measured `costUsd` of the run's attempts and parks the run `cost-ceiling` when the sum reaches the ceiling. An attempt whose `usage.costUsd` is not a finite number is left out of the sum.

`policy.fanOut.bestOfN.budgetUsd` is a declared policy value. Nothing outside the installation package reads it, so it does not cap a run yet.

## The `--max-active-runs` interaction

The conductor flags have these defaults and limits:

| Flag | Default | Limit |
|---|---:|---:|
| `--max-active-runs` | `1` | `64` (`MAX_ACTIVE_RUNS_LIMIT`) |
| `--pass-concurrency` | `1` | `4` (`PASS_CONCURRENCY_LIMIT`), and no more than `--max-active-runs` |

`conductor start --max-active-runs` sets the active-run cap used by the start's admission check. `conductor run --max-active-runs` uses the same cap while advancing live runs, and `--pass-concurrency` controls how many live runs one pass advances concurrently.

### Admission reserves one slot per attempt

A start reserves capacity through `LaneRunAdmissionAdapter.reserveFirst`. The request names one attempt, and the reservation the adapter writes is one slot on one lane-runner host; the reserve chooses the host and the worktree path among the installation's candidate hosts. The adapter then re-runs the cap and package-busy checks, and when they now block it releases the reservation it wrote and answers `no-capacity`.

The caps the reservation is counted against are `maxActiveRuns` (the `--max-active-runs` value) and the project's `maxConcurrentLanes` from the project profile. With the default `--max-active-runs` of `1`, a start is refused `no-capacity` while another run holds the cap.

### Best-of-N capacity

A best-of-N start needs `N` slots, and it would have to take them one reservation at a time: `reserveFirst` reserves one slot, so the caller makes `N` calls.

What the platform does not have is an all-or-none multi-slot reservation. No operation reserves `N` slots in one serialized admission call, and no caller releases the slots it already wrote when a later slot fails, so a start that fails on its third slot keeps the first two reservations unless the caller releases them itself. There is no silent reduction to a smaller `N`, and the candidates are never spread across hosts.

### Auto-split capacity

Each auto-split sub-lane would be an ordinary run consuming one slot, not `N` slots, so `K` parts need `--max-active-runs` and a project `maxConcurrentLanes` of at least `K` to run in parallel; `--pass-concurrency` must be at least `K` as well when all `K` runs should advance in the same pass. No sub-lane is created today.

## What a refused split returns (and related refusals)

`planAutoSplit` is a pure planning function: it writes nothing. It reads the parent work order's `ownedPaths` and the declared parts, and it answers with one of four refusal kinds or an `ok` result carrying the merge order.

| Code or path | When it happens | Result |
|---|---|---|
| `split-invalid` | `planAutoSplit` receives a declaration it cannot use: fewer than two parts or more than `maxSubLanes` parts, a part without a non-empty `partId` or `ownedPaths`, a malformed `ownedPaths` or `landsAfter` list, a duplicate `partId`, or a part path outside the parent work order's `ownedPaths` | `planAutoSplit` returns `{ "kind": "split-invalid" }`; nothing is written. |
| `split-overlap` | Two parts overlap under `laneRunOwnedPathsOverlap` on the parent repository | `planAutoSplit` returns `{ "kind": "split-overlap" }`; nothing is written. The overlap rule fails closed for empty paths and for `.` or `..` path segments; a malformed declaration is refused earlier as `split-invalid`. |
| `split-incomplete` | A parent `ownedPaths` entry is not covered by any part | `planAutoSplit` returns `{ "kind": "split-incomplete" }`; nothing is written. |
| `split-cycle` | `landsAfter` names a `partId` no part carries, or the dependencies form a cycle | `planAutoSplit` returns `{ "kind": "split-cycle" }`; nothing is written. |
| `fan-out-seats-exhausted` | Fewer than `N` eligible first-pass seats have distinct `underlyingModelFamily` values | `selectFanOutSeats` returns `{ "kind": "fan-out-seats-exhausted" }`. A seat whose model yields an empty family is refused as `invalid-input` rather than counted as a distinct family, and every seat entry is validated, not only the selected ones. No start path calls the function, so no run is created. |
| `no-capacity` | The global cap, the project's `maxConcurrentLanes`, or the free slots on one host are exhausted | Admission returns `{ "outcome": "no-capacity" }` and releases the reservation it wrote, so the attempt holds nothing. |
| `no-host`, `no-project-host`, `no-review-route`, `reserve-refused`, `reservation-incomplete` | The reserve finds no candidate host, no host that serves the run's project, no host with a usable review route, refuses the reservation, or returns one without a host, worktree or kind | Admission returns `{ "outcome": "refused", "reason": "…" }`. These are typed refusals, never a fallback to another host. |
| `dependency-pending` | A work order's `prerequisiteWorkOrderIds` name a work order that has not merged | Admission returns `{ "outcome": "no-capacity", "reason": "dependency-pending" }`. Prerequisites are read before any capacity check, so a full cap never masks a pending dependency. |
| `base-red` | `policy.dispatch.holdOnRedBase` is on and a required check failed on the head of the work order's base branch | `conductor start` answers `{ "outcome": "no-capacity", "reason": "base-red" }` before it takes a seat or a slot. Runs already started go on. It needs `requiredContexts` written for the repository under `policy.merge.repos`; without them nothing is held. An order that repairs the base is held too: turn the key off to start it. |
| `cost-ceiling` | The run's measured attempt cost reaches `policy.perLaneCostCeiling` | The run parks `cost-ceiling`. |
| `review-seat-unavailable` | No free review seat for the review kind due | The run parks `review-seat-unavailable`. When the driver has recorded the number of passes with no free review seat, the run waits until that count reaches `REVIEW_SEAT_UNAVAILABLE_MAX_PASSES` (`6`). |
| `stop-unconfirmed` | A stop has not been confirmed | The run parks `stop-unconfirmed`; a resume from that park is refused as `stop-pending` until the stop is confirmed. |
| `chain-too-long` | A base-merge carry chain has more than three links | `qualifyBaseMergeCarryChain` returns `{ "carry": false, "reason": "chain-too-long" }`. |

A split refusal is therefore all-or-nothing by construction: `planAutoSplit` writes no chain, no child work order, no plan record and no lane run, because it writes nothing at all.

### Merge order and the chain limit

`planAutoSplit` computes the merge order of the declared parts and returns it with `{ "kind": "ok", "mergeOrder": [...] }`: the order in which the `landsAfter` dependencies allow the parts to land.

Nothing consumes that order. The merge-enqueue step (`advance-lane-run/merge-enqueue.ts`) enqueues the run's pull-request head on the daemon's merge queue; it reads the run's attempt artifacts, the pull request and the queue entries, and it reads neither a split plan nor a `landsAfter` predecessor. There is no merge-order hold at merge enqueue and no auto-split start that would create one.

The ordering the platform does enforce is the work order's own `prerequisiteWorkOrderIds`: the admission adapter reads every prerequisite work order before any capacity check, and while one of them has not merged the start is refused `no-capacity` with `reason: "dependency-pending"`. A prerequisite that cannot be read counts as pending, so an unreadable prerequisite fails closed.

Auto-split sub-lane pull requests would target `chain/<name>`, the base branch `resolveLaneRunBaseBranch` resolves for a lane run. `StartChainUseCase` creates such a branch from `main`; it is a general chain start and is not driven by a split plan.

`maxSubLanes` is capped at `3` because `qualifyBaseMergeCarryChain` permits at most `RECEIPT_CARRY_MAX_CHAIN_LINKS` (`3`) links and returns `chain-too-long` above that. The separate `LAND_CHAIN_MAX_LINKS` value (`50`) is the broader land-chain limit; it does not raise the auto-split sub-lane cap.

## What it does not cover

- No run is fanned out today. There is no candidate start, no sub-lane start and no brief-level fan-out opt-in, so every run stays on the single-lane path.
- `policy.fanOut` is a declaration only. No run path reads the resolved policy, and no code outside the installation package reads `bestOfN.budgetUsd`.
- The split rules are planning rules. `planAutoSplit` is a pure function, and no start consumes its merge order.
- The fan-out domain performs no model-generated partition planning. Split parts are declared by a caller, never generated.
- Best-of-N is never enabled for Tier 2 unless `policy.fanOut.bestOfN.tiers` includes `2`.
- No path retries a best-of-N start with a smaller `N`, and none falls back to a single candidate.
