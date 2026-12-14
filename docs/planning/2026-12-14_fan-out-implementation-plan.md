# Plan: opt-in fan-out for one work unit

Date: 2026-12-14. Status: revision 2 after a read-only review, draft for owner approval.
Line references are from `origin/main` at `edf14df73`. Revision 2 corrects the claims the review found false (sections 2.1, 2.4, 2.5, 2.7, 2.8), makes the N-slot reserve explicitly non-atomic (section 3.3), and splits the three units that were larger than one 45-minute lane (section 4).

**Short answer.** Two opt-in modes, both default off, let one brief spend more than one implementer seat. Best-of-N starts the same frozen brief on N seats from different model families and sends the first gated commit to review. Auto-split breaks a declared partition into disjoint sub-lanes that run together and land on one existing `chain/<name>` branch. Neither mode exists in the code today. A brief flag alone does nothing: installation policy for that tier has to allow it.

Unit ids in this plan are `FANOUT-<number>`.

## 1. Goal and non-goals

Goals:

1. Best-of-N: the same frozen brief starts on N implementer seats in parallel, different model families. Default N is 2. The cap is 3. The first candidate whose commit passes the gate goes to review. The same recorded time keeps the earliest attempt id. The other candidates are cancelled, and their sessions, reservations, worktrees and extra branches are removed. Every candidate is its own attempt on one run. The cost line shows N times one first pass.
2. Auto-split: a planning check accepts a declared partition of at most K sub-lanes, disjoint owned paths, and a merge order with no cycle. The sub-lanes run in parallel and land as one chain on the existing `chain/<name>` machinery.
3. Both modes are opt-in per brief and per tier through installation policy. Absent policy is off. A brief that asks, and a policy that does not allow that tier, stays on today's single path.

Non-goals for v1:

- No fan-out when policy is off, and no silent drop from N to a smaller N.
- No best-of-N on Tier 2 (decision D2).
- No second mode inside the first: a split part is one ordinary lane, and a best-of-N run is not split.
- No model call that invents the partition (decision D10). The brief declares the parts. The check accepts or refuses them.
- No new park-reason vocabulary. A budget breach uses the existing `cost-ceiling` park.
- No change to fix-round policy on a run that never entered fan-out. A best-of-N that has a winner uses today's fix rounds on the winner's worktree only. A best-of-N where every candidate fails the gate parks. It does not open N fix rounds.
- No change to `StartChainUseCase`, `LandChainUseCase`, `DispatchAttemptUseCase`, `StopAttemptUseCase`, `selectSeat`, or `selectReviewSeat`. Callers pass them different inputs.

## 2. What exists today (verified)

Nothing in this checkout names a fan-out, a best-of-N, or an auto-split. `PolicySection` has no such block (`packages/installation/src/types.ts:816-848`). `POLICY_KEYS` matches that list (`packages/installation/src/keys.ts:359-375`).

### 2.1 One run, one worktree, many attempts in series

- A run is Tier 1 or Tier 2 (`LANE_RUN_TIERS`, `packages/work-execution/src/domain/lane-run-records.ts:24-30`). `LANE_RUN_MAX_ROUND` is 2. `LANE_RUN_MAX_ATTEMPTS` is 32. Round 0 is the first pass.
- `LaneRunRecord.attemptIds` is every attempt of the run, oldest first (`lane-run-records.ts:298-309`). The record has one `branchName`, documented as `fleet/<runId>` (`lane-run-records.ts:320-323`).
- `StartLaneRunUseCase` reserves one slot, prepares one worktree on `fleet/<runId>`, places one brief, records one `intent-recorded` attempt, then records the run (`StartLaneRunUseCase.use-case.ts:1-27`, `branchForRun` at `120-123`, `startLaneRun` at `341`, `attemptIds: [request.attemptId]` at `751`). It dispatches nothing.
- `PrepareLaneWorktreeRequest.branch` is a string documented as `'fleet/' + runId` (`WorkspacePort.out-port.ts:97-110`). The string is not free-form: `WorkspaceAdapter` checks it against `LANE_RUN_BRANCH_PATTERN`, `/^fleet\/run-<ULID>$/` (`WorkspaceAdapter.adapter.ts:268`), in `prepareLaneWorktreeRequestIsValid` (`:296-306`) and in `removeLaneWorktreeRequestIsValid` (`:313-333`). A sibling branch is refused by the adapter today.
- The advance facts treat the last attempt id as the live attempt (`facts.ts:168-170`) and reconcile only that attempt when it is running (`facts.ts:172-181`). `gathered.latestAttempt` is then read in more than 35 places across `collect-gate.ts`, `merge.ts`, `merge-enqueue.ts`, `premerge.ts`, `reconcile.ts`, `prepare-dispatch.ts`, `review-fix.ts` and `stop-cancel.ts` (`stop-cancel.ts:198` stops only that attempt), and `attemptRecords` feeds the seat selectors. Scoping those two values in the facts layer is the one change that reaches all of them. `nextLaneRunAction` then emits one decision (`lane-run-decider.ts:858`). The act switch performs one step, including one `performDispatch` or one `performGate` (`AdvanceLaneRunUseCase.use-case.ts:532-559`).
- `DispatchAttemptUseCase` (`DispatchAttemptUseCase.use-case.ts:277-280`) starts one session on the attempt's worktree. A fix attempt shares that worktree with its prior (`DispatchAttemptUseCase.use-case.ts:345-354`). The frozen brief digest is recomputed from the worktree before dispatch (`DispatchAttemptUseCase.use-case.ts:10`).
- Later attempts of a run are pinned to that run's host and worktree (`LaneRunAdmissionAdapter.adapter.ts:9-16`). A run that lists the attempt being admitted does not count against itself (`LaneRunAdmissionAdapter.adapter.ts:18-20`, `529-531`).

A second parallel worktree on the same branch is not representable. N checkouts need N branches. The winner keeps `fleet/<runId>`. The others need a sibling branch this plan names in section 3, and the workspace adapter has to learn to accept it before any start can use it (`FANOUT-6`).

### 2.2 Seat selection is one seat, then a rotation ticket

- `selectSeat` picks one implementer seat: the next eligible seat after the role's last index, skipping unhealthy, cooling, busy and refused models (`seat-selection.ts:140-203`).
- `historyEntryOf` reads the model that ran, else the bound model (`seat-selection.ts:54-72`). `implementerModelsOf` collects every such model and fails closed when one attempt has neither (`seat-selection.ts:348-369`).
- `selectReviewSeat` starts at `round mod length` and skips a seat that shares a family with any of those implementer models (`seat-selection.ts:289-346`).
- `seatPlanFamilyConflicts` refuses a frozen plan where any review seat shares a family with any first-pass or fix seat (`seat-selection.ts:665-687`).
- `CommitSeatSelectionUseCase.commitSeatSelection` takes one compare-and-swap ticket per call, up to `MAX_CAS_RETRIES` of 16 (`CommitSeatSelectionUseCase.use-case.ts:96`, `169-172`).
- Family comparison is `underlyingModelFamily` plus fail-closed `isSameModelFamily`: equal families match, and an empty family matches every family (`packages/installation/src/policy.ts:80-116`, `packages/evidence-and-acceptance/src/domain/entities/ReviewReceipt.ts:71-118`). Installation load already refuses a reviewer chain seat in an implementer family's line (`policy.ts:136-146`).

### 2.3 Journal keys already distinguish seat and attempt, for one live attempt

- Step keys are `<runId>/r<round>/<step>/<seatIndex>[/a<n>][@<head12>]` (`lane-run-keys.ts:3-6`).
- `prepare`, `dispatch` and `collect` require the attempt ordinal. `gate`, `brief-check` and `code-review` do not (`lane-run-records.ts:58-72`). `prepare` and `dispatch` are one-way (`lane-run-records.ts:47-48`).
- Two candidates at two seat indexes therefore already have distinct prepare, dispatch, collect and gate keys. Two candidates at one seat index would share a gate key. The selector must keep seat indexes distinct.
- Each attempt also has its own action journal (`ActionJournalEntryRecord`, `execution-records.ts:439`). The run journal is the keyed log above (`LaneRunJournalEntryRecord`, `lane-run-journal.ts:62-70`). Both stay. Fan-out adds attempts to the one run. It does not add a second run journal.

### 2.4 The gate result, and who the reviewer is compared with

- A gate verdict of `passed` appends a run result `completed` / `gate-passed` (`collect-gate.ts:624-629`). That is the "commit passed the gate" signal. There is no other pass marker.
- Review inputs take `gathered.latestAttempt` and `historyEntryOf(latest).model` as the implementer model (`review-fix.ts:336-355`).
- `RequestIndependentReviewUseCase` refuses a reviewer in that implementer's family (`RequestIndependentReviewUseCase.use-case.ts:338`).
- Acceptance blocks a receipt whose reviewer family matches `assessment.implementerModel` (`AssessHeadAcceptanceUseCase.use-case.ts:190-204`).
- The review seat is chosen by `reviewSeatOf` (`review-fix.ts:65-87`), which delegates to `gather-seat-selection-facts.ts:455-529`; both the per-kind seat and the pre-merge seat read the implementer models from every record in `attemptRecords`. Because facts use the last attempt id and every attempt record, a loser stored after the winner would become the implementer model. The winner has to be selected on purpose and the loser records filtered out of the facts (section 3.2).
- A review can start before the gate result is known. `performGate` always calls `runGateBody(..., true)` (`collect-gate.ts:493`), and `runGateBody` then runs `startReviewsInFlight` beside the gate evaluation (`collect-gate.ts:561-566`), which starts the `brief-check` through `review-fix.ts:722-775`. Gating several candidates through `performGate` unchanged would start a brief-check on a head that may never be reviewed, before a winner exists.

### 2.5 Capacity is one slot per attempt, and the cap counts runs

- `CapacityReservationRecord` is one held slot for one attempt (`execution-records.ts:386-417`).
- `LaneRunAdmissionAdapter.reserveFirst` runs inside `admissionSerializer` when one is wired. A busy lock is `no-capacity`, not a park (`LaneRunAdmissionAdapter.adapter.ts:84-119`).
- The verdict checks prerequisites, then `counting.length + inFlight.length >= maxActiveRuns`, then the project's `maxConcurrentLanes`, then owned-path overlap (`LaneRunAdmissionAdapter.adapter.ts:450-521`).
- `maxActiveRuns` is `conductor run --max-active-runs`. The CLI default is 1 (`LaneRunAdmissionAdapter.adapter.ts:69-70`). The flag accepts at most `MAX_ACTIVE_RUNS_LIMIT` of 64 (`conductor.ts:1478`). `--pass-concurrency` accepts at most 4 (`PASS_CONCURRENCY_LIMIT`, `conductor.ts:1487`). One pass still performs one decision per run (section 2.1).
- Host slots are finite per host, and one `ReserveExecutionCapacityUseCase` call reserves exactly one slot for one attempt under the journal's `reserveCapacityAtomically` lock (`ReserveExecutionCapacityUseCase.use-case.ts:369-432`, called from `LaneRunAdmissionAdapter.adapter.ts:168-175`). A full host returns `no-capacity`. No call reserves several slots in one write, so a group of N is N separate calls and is not atomic (section 3.3).
- Owned-path overlap is `laneRunOwnedPathsOverlap`: same repository, and one usable root equal to or a directory prefix of another. Empty or dot-segment paths overlap (`lane-run-packages.ts:146-191`). A second run of the same brief is refused by this check. Sibling attempts of one start would also overlap once the first reservation is in flight, because the overlap scan includes in-flight reservations.
- Prerequisites block before the cap. A prerequisite that is missing or not `merged` is `dependency-pending` (`LaneRunAdmissionAdapter.adapter.ts:480-498`). That edge cannot express "run together, merge in order".
- No cycle walk over prerequisites or owned paths exists in `lane-run-packages.ts`. Overlap is the only path relation.

### 2.6 Cost is summed after the attempt, then the run parks

- `AttemptUsageRecord.costUsd` is what the runner recorded. A free seat records 0. An unreadable value is null (`execution-records.ts:216-242`).
- The advance sums `costUsd` across the run's attempts and sets `costCeilingReached` when the sum meets `perLaneCostCeiling` (`facts.ts:262-272`). The park reason is `cost-ceiling` (`lane-run-records.ts:83-105`).
- `perLaneCostCeiling` is an optional positive policy number (`types.ts:820`, checked in `policy.ts:302-305`). There is no price quote before dispatch.
- The web sums measured attempts in `sumUsage` (`apps/web/src/lib/usage-view.ts:111-147`). The MCP attempt projection already exposes `costUsd` (`apps/mcp/src/projections.ts:59`). Neither says "N first passes".

### 2.7 Stop, reap, and chains

- `StopAttemptUseCase` stops one attempt. With a session it stops that session. Without one, in a claiming state, it calls `abortWorktreeRun` on that attempt's worktree, then releases the reservation (`StopAttemptUseCase.use-case.ts:148-160`, `207-230`).
- `performStop` (`stop-cancel.ts:185-232`) stops only `gathered.latestAttempt`, and the park-time preserve step looks only at the newest attempt with a worktree (`park-preserve.ts:122-131`). In a run with several live candidates a stop, halt or deadline would leave the others running unless the stop is made run-wide (section 3.2).
- `WorkspacePort.removeLaneWorktree` (`WorkspacePort.out-port.ts:713`) accepts only the lane-run branch, and neither it nor `removeWorktree` (`:725`) deletes a branch. A loser's worktree and sibling branch need their own methods (`FANOUT-6`).
- `ReapLaneWorktreesUseCase` removes a worktree only when the run is `merged` or `stopped`, the work order matches, and every attempt is `cancelled` or `collected`, with no held reservation (`ReapLaneWorktreesUseCase.use-case.ts:1-22`). It keeps the branch `fleet/<runId>`. It is the wrong tool for a loser of a run that is still going. Start's own comment says a refused start does not remove the worktree (`StartLaneRunUseCase.use-case.ts:16-17`).
- `ChainRecord` is one `chain/<name>` started from `main` (`chain-records.ts:1-39`). `StartChainUseCase` records the intent, then creates the branch (`StartChainUseCase.use-case.ts:1-9`, class at `115`). `ChainRepositoryAdapter` stores it (`ChainRepositoryAdapter.adapter.ts:187`).
- A lane run becomes a chain link when `resolveLaneRunBaseBranch(run)` equals `chain/<name>` (`ReviewChainUseCase.use-case.ts:812`). The link's head is the last attempt's `artifacts.headCommit` (`ReviewChainUseCase.use-case.ts:553-576`).
- `LandChainUseCase` lands one started chain onto `main` after each link's receipt (`LandChainUseCase.use-case.ts:1-15`, class at `263`). `LAND_CHAIN_MAX_LINKS` is 50 (`LandChainUseCase.use-case.ts:55`).
- Receipt carry accepts at most `RECEIPT_CARRY_MAX_CHAIN_LINKS` of 3 and refuses `chain-too-long` above that (`receipt-carry.ts:300-353`). A split of 4 links does not carry today. Whether a split chain needs carry is not settled here, so the cap of 3 in section 3.4 is conservative.
- Nothing stores a split plan. `ChainRepositoryAdapter` stores `ChainRecord` only (`ChainRepositoryAdapter.adapter.ts:187`), and the work-order record's key list is deliberately not widened. Auto-split needs a store of its own (`FANOUT-13`).
- Opening a pull request uses the run's base branch (`merge.ts:1081`, `resolveLaneRunBaseBranch`). Work orders store `ownedPaths`, `prerequisiteWorkOrderIds` and `baseBranch` (`execution-records.ts:97-128`).

### 2.8 Where an opt-in can live

- Installation policy is the closed `PolicySection` above. New keys belong in `types.ts`, `keys.ts`, `parse.ts` and a `resolveFanOutPolicy` beside the other resolvers in `policy.ts`. Absent reads as off, the same way `autoMerge` does (`types.ts:831`).
- `.architecture/manifest.yaml` lists every use case (lines 365-420), inbound and outbound port (447-624), adapter (671) and port contract text (680-830) of `work-execution`. New use cases, ports and adapters need entries there; `hexagen sync` generates their scaffolds and the barrel files. `.architecture/` is a protected path for lanes, so the entries are an orchestrator step (section 4, `FANOUT-0`).
- The brief is frozen into a manifest whose JSON is part of the digest (`PrepareBriefPackageUseCase.use-case.ts:1074-1079`). A flag that is not in that manifest can change after prepare without a digest mismatch. The flag belongs in the manifest.
- The run record's reader refuses unknown keys: `LaneRun` reads through `readPlainRecordWithOptionalKeys` and answers `LaneRun has an unknown key` (`entities/LaneRun.ts:184-187`), with the optional keys listed at `entities/LaneRun.ts:91-98`. A new field that is not listed does not round-trip, and a reader that predates it will refuse a run that carries it. Attempt fields go through `execution-record-readers.ts` (the `adoptedHeadCommit` optional read is the pattern, around `678-686`).

## 3. Shape

### 3.1 Policy and the brief flag

`policy.fanOut`, absent or `mode: off`:

| Field | Default | Rule |
|---|---|---|
| `mode` | `off` | `off` or `on`. `on` with no enabled child still runs today's path. |
| `bestOfN.enabled` | false | Allowed only when `mode` is `on`. |
| `bestOfN.n` | 2 | Integer 2 or 3. Values outside that are a policy load error. |
| `bestOfN.tiers` | `[1]` | Subset of `{1, 2}`. v1 recommends `[1]` only (D2). |
| `bestOfN.budgetUsd` | absent | Required when `bestOfN.enabled` is true. A positive finite number. Absent keeps best-of-N off even if the brief asks. |
| `autoSplit.enabled` | false | Allowed only when `mode` is `on`. |
| `autoSplit.maxSubLanes` | 3 | Integer 2 or 3 (D11). |
| `autoSplit.tiers` | `[1, 2]` | Subset of `{1, 2}`. |

The frozen brief manifest gains an optional `fanOut` of `off`, `best-of-n`, or `auto-split`. Omitted means `off`. The effective mode is the brief value only when policy enables that mode for the run's tier. Every other combination is today's single lane, recorded as `fanOut: off` on the run so a later reader does not guess.

Auto-split also freezes `parts`: at most `maxSubLanes` entries, each with a stable part id, a non-empty `ownedPaths` list, and `landsAfter` part ids. The pure check is section 3.4. A brief that says `auto-split` and carries no parts is refused `split-unspecified` at prepare. It is not dispatched as one lane and not filled in by a model.

### 3.2 Best-of-N on one run

```mermaid
flowchart TD
  brief["Frozen brief, fanOut best-of-n"]
  reserve["Reserve N slots on one host, or refuse"]
  start["One run, N attempts, N worktrees"]
  race["Dispatch, collect, gate each candidate"]
  winner["First gate-passed, else earliest attempt id"]
  cancel["Stop, release, remove loser worktree and branch"]
  review["Review against the winner's model only"]
  brief --> reserve
  reserve --> start
  start --> race
  race --> winner
  winner --> cancel
  cancel --> review
```

Records, all additive, absent means not a fan-out:

- On `LaneRunRecord`: `fanOut` (`off` or `best-of-n`), `fanOutN`, `fanOutBudgetUsd`, `fanOutWinnerAttemptId` (null until chosen). The reader lists these on `OPTIONAL_RECORD_KEYS`.
- On `AttemptRecord`: `fanOutRole` of `candidate`, `winner` or `loser`, and `fanOutBranch` (the branch prepared for that attempt). Absent role means an ordinary attempt.
- `attemptIds` lists every candidate. `LANE_RUN_MAX_ATTEMPTS` of 32 already holds N of 2 or 3 plus later fix rounds. The winner is `fanOutWinnerAttemptId`, never "the last id".

Branches and worktrees:

- Candidate 0 uses `fleet/<runId>`, which stays the run's `branchName`.
- Candidate k, for k of 1 or 2, uses `fleet/<runId>-c<k>`. `WorkspaceAdapter` refuses that string today (`WorkspaceAdapter.adapter.ts:304`), so `FANOUT-6` widens the prepare check only, to `(?:-c[1-2])?`; removal of a sibling goes through new methods, not through `removeLaneWorktree`.
- Each candidate gets its own reservation path and its own attempt record. The brief bytes are the same. Each copy is digested. A mismatch refuses that candidate the way dispatch already refuses a changed brief.

Seats:

- One pure selection returns N first-pass seats, plan order, distinct `underlyingModelFamily`, eligible under today's `selectSeat` skips (unhealthy, cooling, busy, refused, unsatisfied `on`). Seat indexes are distinct because they are different plan entries.
- Fewer than N eligible families refuses the start with `fan-out-seats-exhausted`. The run is not created. There is no fallback to one seat (D7).
- One compare-and-swap advances the first-pass ticket by N (`commitFanOutSeatSelection`, `FANOUT-8`). A lost race retries the whole selection. N separate commits would interleave with other lanes between seats.

Journal:

- Each candidate is prepared, dispatched, collected and gated under its own seat index and attempt ordinal, on this run id. That uses the key shape in section 2.3.
- The action journal of each attempt is unchanged and is that attempt's own log.
- The run journal gains no new key family.

Winner:

- The winner is the candidate whose gate result is `gate-passed`, with the earliest `recordedAtIso` on that result. Equal timestamps keep the bytewise-smaller attempt id.
- The first recorded pass wins as soon as it is durable. Remaining candidates are cancelled. Their gates are not started and not waited for.
- When every candidate has a terminal gate failure, the run parks through the existing gate-failed path. No candidate is promoted. No per-candidate fix round starts (D14).
- After a winner exists, fix rounds, review, acceptance and merge follow today's decider on the winner's attempt and the winner's worktree. The facts layer makes `gathered.latestAttempt` the winner (or its later fix attempt) and drops loser records from `gathered.attemptRecords` (`FANOUT-11`), so `review-fix.ts:336-355`, `reviewSeatOf` and the pre-merge seat read the winner's model without those files changing.
- Before a winner exists, a candidate's gate is run with the in-flight review start switched off (`performGate` takes an optional `startReview`, default true, `FANOUT-11`). No brief-check or code-review starts on a candidate head. After the winner is recorded, the ordinary decider enters `brief-check` on the winner only.
- A stop request, a halt or a deadline before a winner exists stops every live candidate, at most 3, not only the last attempt (`FANOUT-12`). With a winner, only the winner's chain is live.

Review family:

- `selectReviewSeat` and the review act receive only the winner's model as `implementerModels`. Loser attempts stay on the run and stay out of that list.
- The freeze-time `seatPlanFamilyConflicts` check is unchanged, so a review seat that shares a family with any planned implementer is still refused at prepare.
- If every review seat shares the winner's family, the run parks `review-seat-unavailable`, which is the existing exhaustion result. v1 does not add a seat to avoid that.

Cancel:

- For each loser: a run-journal cancel intent, then `StopAttemptUseCase` for that attempt id, then release if the stop did not already release, then `WorkspacePort.removeFanOutCandidateWorktree` for that attempt's worktree and `WorkspacePort.deleteSiblingBranch` for `fanOutBranch` when it is not `fleet/<runId>` (`FANOUT-6`, `FANOUT-7`). A loser's worktree may be dirty or uncollected, which the existing removers refuse.
- Review does not start while any loser stop is unconfirmed. The run waits. It does not park the winner for a sibling that is still stopping, and it does not call `ReapLaneWorktreesUseCase` (section 2.7).
- The winner's branch and worktree stay. The finished-run reaper is unchanged.

One conductor decision:

- `LaneRunDecision` and `nextLaneRunAction` stay as they are. `FANOUT-10` adds a separate pure `nextLaneRunFanOutAction`, which delegates to `nextLaneRunAction` when `fanOut` is absent or `off` and otherwise returns `LaneRunDecision | FanOutProgressDecision`. The new decision, `fan-out-progress`, lists the attempt ids to dispatch, collect, gate and cancel, and the winner once one passed.
- `AdvanceLaneRunUseCase.use-case.ts` calls the fan-out decider for a best-of-N record at the two `nextLaneRunAction` call sites (`:464`, `:471`) and handles `fan-out-progress` in `performDecision` before the final `performPark` (`:587`). The performer loops each list, at most 3, through the existing `performDispatch`, `performCollect`, `performGate` and the cancel use case. One pass therefore starts every candidate that is still only prepared, which is the parallel start. Later passes collect and gate whoever is ready, and cancel the rest once a winner exists (`FANOUT-12`).
- The decision kind is not added to `LaneRunDecision`, so `AdvanceLaneRunPort`'s `LaneRunWaitReason` import (`AdvanceLaneRunPort.in-port.ts:13`) and the web's copy of the wait reasons are unchanged.

Cost line:

- The run's summed `costUsd` still feeds `costCeilingReached`. The fan-out budget is a second ceiling: the smaller of `perLaneCostCeiling` (when set) and `fanOutBudgetUsd` parks `cost-ceiling`.
- Surfaces that already show the sum also show a fixed line: the multiplier N, the budget, and the sum. Wording is "N first passes, cap <budget>". A free seat's 0 is still a measured cost. Unmeasured attempts stay "not measured" and do not count as 0.

### 3.3 Capacity

The N-slot reserve is not atomic and this plan does not claim it is. `ReserveExecutionCapacityUseCase` reserves one slot per call under the journal lock (section 2.5). `reserveFirstGroup` (`FANOUT-5`) is built on that, in one admission-serializer section:

1. Validate the request in bounded time (N of 1 to 3, distinct attempt ids) and refuse a pre-existing held reservation for any of the ids.
2. Read the cap once. This start consumes N toward `maxActiveRuns` and toward `maxConcurrentLanes`. The N attempt ids are excluded from the "already running" count so they are not added twice. If `counting + inFlight + N` exceeds either cap, refuse `no-capacity` and write no reservation.
3. Pick one host that has N free slots by counting held reservations per host. Do not place candidates on two hosts. A host that cannot hold N is skipped. No host that can is `no-capacity`.
4. Reserve sequentially: one `reserveExecutionCapacity` call per attempt id, with the candidate list restricted to the chosen host. Each call re-checks `maxSlots` under its own lock, so the host is never oversubscribed even if another writer takes a slot in between.
5. Compensate: if any call is not `reserved`, throws, answers another host, or the post-reserve cap re-check blocks, release every reservation this call wrote (all releases attempted even if one fails) and return `no-capacity` or a typed refusal. The caller never receives a partial set.
6. Owned-path overlap still applies to every other run and every other in-flight reservation. It does not apply between the N ids of this call, which share one brief on purpose. The exemption is the id set of the call, not "same work order" in general.

Failure windows, stated: a process death between two writes leaves 1 to N-1 held reservations and no attempt record. The start retry (`FANOUT-9`) releases a partial set before reserving again, and `ReapOrphanReservationsUseCase` reports such a reservation (`no-run-unstarted`) and, when asked to release unstarted ones, releases it (`ReapOrphanReservationsUseCase.use-case.ts:1-14`). A writer that does not take the admission serializer can win a slot between two calls; the effect is a release and a refusal, not an oversubscribed host. If an owner decision wants a true group write, the alternative is a separate unit, `ReserveExecutionCapacityGroupUseCase`, over one `reserveCapacityAtomically` call, with its own port and manifest entry. It is not in this plan.

The CLI default `maxActiveRuns` of 1 therefore refuses best-of-N until the operator raises the flag to at least N. That is the cap doing its job (D6). Pass concurrency stays the cap on how many runs a pass advances. It is not a substitute for N slots.

### 3.4 Auto-split

The pure check `planAutoSplit`, given the parent owned paths and the declared parts, returns a plan or a fixed reason:

- More than `maxSubLanes` parts, an empty part, a duplicate part id, or a path outside the parent: `split-invalid`.
- Any two parts overlap under `laneRunOwnedPathsOverlap` on the parent's repository, including the empty and dot-segment fail-closed cases: `split-overlap`.
- A parent path that no part owns: `split-incomplete`.
- `landsAfter` names a missing part, or the directed graph contains a cycle: `split-cycle`. There is no cycle helper today. This function is the first.

On success the application:

1. Calls `StartChainUseCase` for a new `chain/<name>` from `main`. The name is taken from the plan id, restricted to the existing chain-name pattern (`base-branch.ts:27-39`).
2. Registers one work order per part through the existing register path. Each order's `ownedPaths` is that part's list. Each order's `baseBranch` is `chain/<name>`. `prerequisiteWorkOrderIds` stays empty so admission does not wait for a sibling to merge.
3. Stores a `FanOutPlanRecord` (new file, version 1): the plan id, the chain name, and the parts as `{ partId, workOrderId, landsAfter }`, through the new `FanOutPlanRepositoryPort` and file adapter (`FANOUT-13`). This record is not a field on `WorkOrderRecord`, so the work-order parser's key list stays as it is. The predecessor work orders of a part are found by mapping its `landsAfter` part ids to their `workOrderId`s inside the same record.
4. Starts one ordinary lane run per work order. Disjoint paths pass today's overlap check. Each run consumes one slot, not N.
5. Before merge enqueue, a run whose plan says it lands after a part that is not yet `merged` waits. The hold is in `performMergeEnqueue` (`advance-lane-run/merge-enqueue.ts:272`; `merge.ts` handles accept, open-pr and push and is not touched). It appends no `merge-enqueue` intent and returns the existing wait reason `merge-train` (`merge-enqueue.ts:36`). No wait reason, park reason or decision kind is added, so `LaneRunWaitReason` and `AdvanceLaneRunPort` are unchanged. An unreadable plan record holds as well.
6. Each run's pull request targets `chain/<name>` through `resolveLaneRunBaseBranch`, which is already how a chain link is born (`ReviewChainUseCase.use-case.ts:812`, `merge.ts:1081`).
7. When every link is settled, the existing `LandChainUseCase` lands the chain onto `main`. This plan does not change that use case. K of 3 stays inside `qualifyBaseMergeCarryChain`.

A refused check writes no chain, no work order, no plan and no run. Each part is one ordinary run that takes one slot, so `max-active-runs` must be at least the number of parts for a whole split to start; a part that gets `no-capacity` is reported in the `incomplete` result, never retried inside the call.

### 3.5 What the advance loop must stop assuming

These are the only behavioural edits, each named so a lane can see them:

- Facts follow `fanOutWinnerAttemptId` once it is set, and otherwise read per-candidate facts for the decider, not `attemptIds[length - 1]` alone (`facts.ts`, `FANOUT-11`).
- `attemptRecords` is filtered to the winner's chain on a best-of-N run, which is what scopes `implementerModelsOfRecords` for review and pre-merge. Other runs pass every attempt, as today.
- `performGate` takes an optional `startReview` (default true) so a candidate gate starts no review (`collect-gate.ts`, `FANOUT-11`).
- `performStop` stops every live candidate while no winner exists (`stop-cancel.ts`, `FANOUT-12`).
- Admission's overlap skip applies only to the attempt ids of the reservation call in section 3.3.
- The fan-out decider runs only when `fanOut` is `best-of-n`. An absent field is the current `nextLaneRunAction`.

## 4. Units

Each unit is one lane of about 45 minutes, red-first, one commit. A unit owns the paths in its row and no file in another row (`…/` abbreviates `packages/work-execution/src/`). Tier 2 is anything that starts, admits, cancels, stops, stores or lands a lane. Tier 1 is policy parsing, pure rules, additive records, the brief flag, the cost line and the runbook. Every brief passes `brief-lint.sh`.

**`FANOUT-0` (orchestrator step, Tier 0, not a lane).** Declare the new symbols in `.architecture/manifest.yaml` and run `hexagen sync`, in one PR, before `FANOUT-7`, `FANOUT-13` and `FANOUT-14` are dispatched: use cases `CancelFanOutCandidateUseCase` and `StartAutoSplitUseCase` (the `use_cases` list at lines 365-420); inbound ports `CancelFanOutCandidatePort` and `StartAutoSplitPort` and outbound port `FanOutPlanRepositoryPort` (the `ports` lists from line 447); adapter `FanOutPlanRepositoryAdapter` (line 671); one contract sentence for each of the three ports (the text block from line 680). `sync` generates the scaffolds and barrel lines; the lanes refine them. This is not a `DEPENDS` edge because `brief-lint` resolves dependencies against lane briefs and merged commits; the order is stated in section 8.

| Unit | What | Paths | Tier | After | Lane |
|---|---|---|---|---|---|
| `FANOUT-1` | Parse and resolve `policy.fanOut`. Absent is off. Load errors for N outside 2..3, K outside 2..3, a bad tier, or best-of-N enabled with no positive `budgetUsd`. | `packages/installation/src/types.ts`, `packages/installation/src/keys.ts`, `packages/installation/src/parse.ts`, `packages/installation/src/policy.ts`, `packages/installation/src/__tests__/policy.test.ts` | 1 | none | 45 min |
| `FANOUT-2` | Pure rules: N distinct-family seats, winner choice, `planAutoSplit` overlap and cycle refusal. | `…/domain/fan-out.ts`, `…/domain/__tests__/fan-out.test.ts`, `…/domain/index.ts` | 1 | none | 45 min |
| `FANOUT-3` | Additive records and readers. Absent fields round-trip as off. `FanOutPlanRecord` v1 for the split. | `…/domain/execution-records.ts`, `…/domain/execution-record-readers.ts`, `…/domain/lane-run-records.ts`, `…/domain/entities/LaneRun.ts`, `…/domain/fan-out-plan.ts`, `…/domain/index.ts`, `…/domain/__tests__/execution-record-readers.test.ts`, `…/domain/__tests__/lane-run.test.ts`, `…/domain/__tests__/fan-out-plan.test.ts` | 1 | `FANOUT-2` | 45 min |
| `FANOUT-4` | Freeze `fanOut` and, for a split, `parts` into the brief manifest so the digest covers them. `split-unspecified` and the pure refusals fail prepare. | `…/application/use-cases/PrepareBriefPackageUseCase.use-case.ts`, `…/application/use-cases/__tests__/prepare-brief-validation.test.ts` | 1 | `FANOUT-1`, `FANOUT-2` | 45 min |
| `FANOUT-5` | N-slot group reserve on one host: sequential per-slot reserve inside the admission serializer, compensating release on any partial failure. Counts N against both caps. Overlap exemption only inside the call's id set. Not atomic (section 3.3). | `…/application/ports/out/LaneRunStartCapacityPort.out-port.ts`, `…/infrastructure/adapters/LaneRunAdmissionAdapter.adapter.ts`, `…/infrastructure/adapters/__tests__/lane-run-admission.test.ts` | 2 | `FANOUT-1`, `FANOUT-3` | 45 min |
| `FANOUT-6` | Workspace support: prepare accepts `fleet/<runId>-c1` and `-c2`; two new methods remove a loser worktree and delete only a sibling branch. | `…/application/ports/out/WorkspacePort.out-port.ts`, `…/infrastructure/adapters/WorkspaceAdapter.adapter.ts`, `…/infrastructure/adapters/__tests__/workspace-fan-out-cleanup.test.ts` | 2 | none | 45 min |
| `FANOUT-7` | `CancelFanOutCandidateUseCase`: stop the session, release the slot, remove the loser worktree, delete the sibling branch only. | `…/application/ports/in/CancelFanOutCandidatePort.in-port.ts`, `…/application/ports/in/index.ts`, `…/application/use-cases/CancelFanOutCandidateUseCase.use-case.ts`, `…/application/use-cases/index.ts`, `…/application/use-cases/__tests__/cancel-fan-out-candidate.test.ts` | 2 | `FANOUT-3`, `FANOUT-6` | 45 min |
| `FANOUT-8` | `commitFanOutSeatSelection`: N distinct-family first-pass seats and one ticket advance of N in a single compare-and-swap. | `…/application/ports/in/CommitSeatSelectionPort.in-port.ts`, `…/application/use-cases/CommitSeatSelectionUseCase.use-case.ts`, `…/application/use-cases/__tests__/CommitSeatSelectionUseCase.test.ts` | 2 | `FANOUT-2` | 45 min |
| `FANOUT-9` | Start one run with N attempts, N worktrees and N briefs. Crash rows extended to N reservations released together. Uses `reserveFirstGroup`, `commitFanOutSeatSelection` and the sibling branch support. | `…/application/ports/in/StartLaneRunPort.in-port.ts`, `…/application/use-cases/StartLaneRunUseCase.use-case.ts`, `…/application/use-cases/__tests__/start-lane-run.test.ts` | 2 | `FANOUT-4`, `FANOUT-5`, `FANOUT-6`, `FANOUT-8` | 45 min |
| `FANOUT-10` | Pure fan-out decider `nextLaneRunFanOutAction`: `fan-out-progress` names dispatch, collect, gate and cancel ids. Winner rule and all-failed park. `nextLaneRunAction` untouched. | `…/domain/lane-run-decider.ts`, `…/domain/lane-run-decider-fanout.ts`, `…/domain/index.ts`, `…/domain/__tests__/lane-run-decider.test.ts`, `…/domain/__tests__/lane-run-decider-fanout.test.ts` | 2 | `FANOUT-2`, `FANOUT-3` | 45 min |
| `FANOUT-11` | Facts follow the winner: `latestAttempt` and `attemptRecords` scoped, candidate facts, fan-out cost ceiling, and no in-flight review start on a candidate gate. | `…/application/use-cases/advance-lane-run/facts.ts`, `…/application/use-cases/advance-lane-run/fan-out-facts.ts`, `…/application/use-cases/advance-lane-run/collect-gate.ts`, `…/application/use-cases/__tests__/advance-lane-run-fan-out-facts.test.ts` | 2 | `FANOUT-3`, `FANOUT-10` | 45 min |
| `FANOUT-12` | Act loop: call the fan-out decider, loop at most 3 existing dispatches, gates and cancels, commit the winner, and stop every live candidate on a stop request. | `…/application/use-cases/advance-lane-run/fan-out.ts`, `…/application/use-cases/AdvanceLaneRunUseCase.use-case.ts`, `…/application/use-cases/advance-lane-run/stop-cancel.ts`, `…/application/use-cases/__tests__/advance-lane-run-fan-out.test.ts` | 2 | `FANOUT-7`, `FANOUT-9`, `FANOUT-10`, `FANOUT-11` | 45 min |
| `FANOUT-13` | `FanOutPlanRepositoryPort` and a file adapter for `FanOutPlanRecord`. | `…/application/ports/out/FanOutPlanRepositoryPort.out-port.ts`, `…/infrastructure/adapters/FanOutPlanRepositoryAdapter.adapter.ts`, `…/infrastructure/adapters/__tests__/fan-out-plan-repository-adapter.test.ts` | 2 | `FANOUT-3` | 45 min |
| `FANOUT-14` | Auto-split application: start the chain, register disjoint work orders with empty prerequisites, store the plan, hold merge enqueue until `landsAfter` is merged (existing `merge-train` wait). | `…/application/use-cases/StartAutoSplitUseCase.use-case.ts`, `…/application/use-cases/advance-lane-run/merge-enqueue.ts`, `…/application/use-cases/index.ts`, `…/application/use-cases/__tests__/start-auto-split.test.ts`, `…/application/use-cases/__tests__/merge-enqueue.test.ts` | 2 | `FANOUT-1`, `FANOUT-2`, `FANOUT-3`, `FANOUT-10`, `FANOUT-13` | 45 min |
| `FANOUT-15` | Cost line on the existing sum: multiplier, cap, measured sum. | `apps/web/src/lib/usage-view.ts`, `apps/web/src/lib/usage-view.test.ts`, `apps/mcp/src/projections.ts`, `apps/mcp/src/projections.test.ts` | 1 | `FANOUT-3` | 45 min |
| `FANOUT-16` | Runbook: how to turn a mode on for a tier, the `max-active-runs` interaction, and what a refused split returns. | `docs/runbooks/fan-out.md` | 1 | `FANOUT-12`, `FANOUT-14` | 45 min |

Changes from revision 1: the old `FANOUT-6` (start plus ticket) is now `FANOUT-8` and `FANOUT-9`; the old `FANOUT-8` (cancel plus workspace) is now `FANOUT-6` and `FANOUT-7`; the old `FANOUT-9` (facts plus act loop) is now `FANOUT-11` and `FANOUT-12`; `FANOUT-13` is new (the plan store); the old `FANOUT-7`, `FANOUT-10`, `FANOUT-11` and `FANOUT-12` are now `FANOUT-10`, `FANOUT-14`, `FANOUT-15` and `FANOUT-16`.

`FANOUT-9`, `FANOUT-11` and `FANOUT-12` are still the heaviest lanes. Each stops at the files in its row. A crash-table gap or a second act kind is a follow-up lane, not a wider edit in the same session. Composition wiring (the `apps/cli` conductor wiring that would pass `fanOutPolicy`, `cancelFanOutCandidate`, `fanOutPlanStore` and `fanOutPlanRepo` into the use cases) is deliberately not a unit here: until it exists every mode stays dormant even with the policy on. It is a follow-up plan for the owner to release after the units land.

## 5. Decisions

| Id | Decision | Status |
|---|---|---|
| D1 | Default off. Absent `policy.fanOut` resolves to off. The brief flag is necessary and not sufficient. | recommended |
| D2 | Best-of-N is Tier 1 only in v1. `bestOfN.tiers` defaults to `[1]`. A Tier 2 brief that asks is a single lane. Tier 2 already has a pre-merge and a chain land. Multiplying those waits. | recommended |
| D3 | Budget cap. Enabling best-of-N requires `budgetUsd`. The run parks `cost-ceiling` when the summed `costUsd` reaches the smaller of that budget and `perLaneCostCeiling` when the ceiling is set. No pre-dispatch price quote exists, so the cap is enforced on recorded usage plus the refusal to enable without a number. | recommended |
| D4 | A loser is reaped by `CancelFanOutCandidateUseCase`: `StopAttemptUseCase`, reservation release, `removeFanOutCandidateWorktree`, `deleteSiblingBranch`. `ReapLaneWorktreesUseCase` stays limited to finished runs and keeps `fleet/<runId>`. | recommended |
| D5 | N attempts on one run. A second run of the same paths is refused by `laneRunOwnedPathsOverlap`. `attemptIds` and the existing step keys already hold N candidates when seat indexes differ. The facts layer follows `fanOutWinnerAttemptId` and filters loser records instead of reading the last id. | recommended |
| D6 | Capacity: reserve N slots on one host through one serialized call that reserves sequentially and releases on any partial failure. Count N toward `maxActiveRuns` and `maxConcurrentLanes`. The CLI default of 1 refuses N of 2 until the operator raises the flag. | recommended |
| D7 | N defaults to 2 and cannot be configured above 3. Seats must be different model families. Fewer than N eligible families refuses the start. | recommended |
| D8 | Tie-break is the earliest `gate-passed` journal `recordedAtIso`, then the smaller attempt id. | recommended |
| D9 | The reviewer family is compared with the winner's model only. `seatPlanFamilyConflicts` at freeze stays as it is. | recommended |
| D10 | The split partition is declared in the frozen brief and checked by `planAutoSplit`. v1 does not call a model to invent parts. | recommended |
| D11 | K defaults to 3 and cannot exceed 3. This stays inside `RECEIPT_CARRY_MAX_CHAIN_LINKS` of 3 (`receipt-carry.ts:300`, `351-353`), the tightest chain constant in the code; `LAND_CHAIN_MAX_LINKS` of 50 is not the bound. Whether a split chain needs receipt carry is not established, so the cap is conservative. | recommended |
| D12 | Merge order is `landsAfter` on `FanOutPlanRecord`. Sub-lane work orders keep empty `prerequisiteWorkOrderIds`, because a prerequisite blocks admission until merged (`LaneRunAdmissionAdapter.adapter.ts:480-498`). The hold is in `performMergeEnqueue` and reuses the `merge-train` wait. | recommended |
| D13 | The two modes cannot both be set. A split part does not start best-of-N. | recommended |
| D14 | All candidates failing the gate parks the run once. v1 does not open a fix round per candidate. | recommended |
| D15 | Review waits until every loser stop is confirmed. | recommended |
| D16 | All N reservations are on one host. A host without N free slots is not used for a partial set. | recommended |
| D17 | The N-slot reserve is sequential with compensating release, and is documented as not atomic. A true group write would be a separate use case (section 3.3). | recommended |
| D18 | No review starts on a candidate before a winner exists: candidate gates run with the in-flight review start off. | recommended |
| D19 | A stop, halt or deadline before a winner stops every live candidate. | recommended |
| D20 | The split plan is stored by its own port and file adapter, not on the work-order record. | recommended |
| D21 | New use cases, ports and the adapter are declared in the manifest by an orchestrator PR before the lanes that refine them. | recommended |

## 6. Design requirements for safety

- Policy off and a missing budget are the same path as today: one seat, one worktree, one attempt.
- A partial reserve is released before the start returns. A retry must not find N-1 held slots and a missing attempt; if it does (a crash), it releases them before reserving again.
- The overlap exemption names the attempt ids of that one reserve call. It does not exempt two work orders that happen to share a path.
- Loser cancellation removes only the sibling branch. `fleet/<runId>` remains the run branch the reaper already keeps. The loser methods never accept `fleet/<runId>` or `main`.
- Review, acceptance and the independent-review request see one implementer model, the winner's. Family comparison stays `isSameModelFamily` (`ReviewReceipt.ts:116-118`), which treats an empty family as a match.
- No review starts on a candidate head before a winner exists.
- Split registration writes the chain, the work orders and the plan only after `planAutoSplit` returns ok. A cycle or an overlap writes nothing.
- The manifest digest continues to cover the fan-out flag and the parts. A brief edited after prepare still fails the dispatch recompute.
- Error reasons are fixed codes. They do not echo path text, model output, or a policy value that failed the secret-shape rule.
- N and K are bounded in the type and again at the act loop. The loop does not follow a number taken from the attempt record without checking it against 3.

## 7. Risks

| Risk | Mitigation |
|---|---|
| The default `max-active-runs` of 1 makes best-of-N always wait | D6 states that. `FANOUT-16` tells the operator to raise the flag to at least N. The start returns `no-capacity`, not a park. |
| Last-attempt facts would review a loser | D5 and D9. `FANOUT-11` scopes `latestAttempt` and `attemptRecords` to the winner before any review act. |
| A candidate gate starts a review before a winner exists | D18. `performGate` gets an optional `startReview` that the act loop sets to false for candidates. |
| A stop leaves sibling candidates running | D19. `performStop` stops every live candidate while no winner exists. |
| Two candidates share a gate key | The pure selector requires distinct seat indexes. Gate keys include the seat index and omit the attempt ordinal (`lane-run-records.ts:67-71`). |
| The N-slot reserve is not atomic | D17. Compensating release, a retry that releases a partial set, and the orphan reaper cover the crash window (section 3.3). |
| Loser worktrees sit forever because the reaper waits for a finished run | D4. Cancel removes them while the run is live. The reaper's rules stay. |
| A split encoded as prerequisites never runs in parallel | D12. Prerequisites stay empty. The merge step reads `landsAfter`. |
| K of 4 looks legal next to `LAND_CHAIN_MAX_LINKS` of 50 and then fails receipt carry | D11 caps K at 3. |
| The cost sum parks only after usage is readable, so N sessions can run past the budget until the next pass | Stated limit. The budget is required at enable time, the park uses the existing sum, and the cost line is visible as soon as a measurement exists. There is no quote before dispatch. |
| One pass is too short to start N sessions | The act starts at most 3, and each start is the existing dispatch. If a dispatch returns `blocked`, that candidate waits. The others are not rolled back. |
| A winner is chosen while a slower candidate would also have passed | D8. The first durable pass wins, and the others are cancelled. Section "Challenge this" asks whether that race is acceptable. |
| Every mode stays dormant until composition wires it | Stated in section 4. Wiring is a separate plan the owner releases. |
| File overlap on `facts.ts`, `collect-gate.ts`, `stop-cancel.ts`, `merge-enqueue.ts`, the decider, the admission adapter and the workspace adapter | Section 4 gives each of those files to one unit. |

## 8. Order

1. **Now, in parallel.** `FANOUT-1`, `FANOUT-2`, `FANOUT-6` and `FANOUT-0` (the orchestrator's manifest PR).
2. **After `FANOUT-2`.** `FANOUT-3` and `FANOUT-8`.
3. **After `FANOUT-1` and `FANOUT-2`.** `FANOUT-4`. After `FANOUT-1` and `FANOUT-3`: `FANOUT-5`. After `FANOUT-3`: `FANOUT-13` (with `FANOUT-0` merged) and `FANOUT-15`. After `FANOUT-2` and `FANOUT-3`: `FANOUT-10`. After `FANOUT-3` and `FANOUT-6` (with `FANOUT-0` merged): `FANOUT-7`.
4. **After `FANOUT-4`, `FANOUT-5`, `FANOUT-6` and `FANOUT-8`.** `FANOUT-9`.
5. **After `FANOUT-3` and `FANOUT-10`.** `FANOUT-11`.
6. **After `FANOUT-7`, `FANOUT-9`, `FANOUT-10` and `FANOUT-11`.** `FANOUT-12`.
7. **After `FANOUT-1`, `FANOUT-2`, `FANOUT-3`, `FANOUT-10` and `FANOUT-13` (with `FANOUT-0` merged).** `FANOUT-14`, in parallel with the best-of-N chain from steps 4 to 6. It shares no file with `FANOUT-9`, `FANOUT-11` or `FANOUT-12`.
8. **After `FANOUT-12` and `FANOUT-14`.** `FANOUT-16`.

A unit whose dependency is unmerged tests against a fake of the contract in section 3.

## Hard to undo

- The optional record fields and `FanOutPlanRecord` version 1, once a run or a plan has been stored. A reader that predates the optional keys refuses a run that carries them (`LaneRun` rejects unknown keys), so a rollback has to remove or finish fan-out runs first. Newer readers treat an absent key as off.
- The plan store's file layout (`<stateDir>/fan-out-plans/<hash>.json`) once a plan has been written.
- The sibling branch shape `fleet/<runId>-c<k>`, once a cancel path deletes it and a survivor path keeps `fleet/<runId>`.
- Counting N toward `max-active-runs`. Operators who leave the flag at 1 will see best-of-N refuse. Changing the count later changes who gets a slot.
- The manifest field `fanOut`. Briefs prepared with it keep it in the digest.

## Assumptions

- Distinct implementer families are available in the installation. The seat policy already refuses an empty family (`policy.ts:170-175`) and a reviewer seat in an implementer family (`policy.ts:256-287`). A chain with one family simply cannot fill N, and the start refuses.
- `gate-passed` on the run journal is the signal that the commit passed the gate (`collect-gate.ts:624-629`).
- Disjoint owned paths are enough for the chain merges to apply in `landsAfter` order. A textual disjointness miss that still conflicts in git parks that link on the existing merge path and does not land the chain.
- N of 3 plus later fix rounds stays under `LANE_RUN_MAX_ATTEMPTS` of 32.
- One pass can call the existing dispatch up to three times. A dispatch that blocks leaves that candidate for the next pass.
- The only branch checks on the prepare path are the three `LANE_RUN_BRANCH_PATTERN` uses in `WorkspaceAdapter.adapter.ts` (`:268`, `:304`, `:332`); `FANOUT-6` owns that file and widens the prepare check only. A further check found elsewhere is reported and split out, not edited from a second unit.
- The review that prompted revision 2 was truncated at its start in the saved copy: its items 1 and 2 are not available, and its item 3 survives from `collect-gate.ts:561-566` onward. The claims they may have covered were re-verified independently against `edf14df73` (sections 2.1 to 2.8); a point they raised that is not covered here would have to be re-raised.
- Parked best-of-N runs preserve uncommitted edits of the newest attempt with a worktree only (`park-preserve.ts:122-131`); candidates other than that one are removed on cancel without a patch. v1 accepts that.
- The 45-minute sizing of `FANOUT-9`, `FANOUT-11` and `FANOUT-12` is an estimate; a lane that hits its step cap reports and is split, not widened.
- The work-order register path already accepts `baseBranch: chain/<name>` and a per-order `ownedPaths` list (`execution-records.ts:104`, `128`). `FANOUT-14` uses it and does not extend the work-order key list.

## Challenge this

- Is refusing the start when fewer than N families are free better than running the seats that are free and saying so on the run?
- Is counting N against `max-active-runs` right when the operator's mental model is "one brief, one run", and the host slot pool is the real limit?
- Should the first `gate-passed` cancel the others immediately, or should all N finish the gate and the earliest pass among the finishers win?
- Should v1 stay with a declared partition, or is the planning step supposed to be a model that proposes parts the pure check then accepts or refuses?
- Is K of 3 the right cap while the owner chain length people talk about is 4, given that receipt carry refuses 4 today?
- Should a loser branch be kept until the winner merges, so a cancelled candidate can be inspected, or deleted as soon as the stop is confirmed?
- Is a sequential reserve with compensating release enough for the N-slot start, or does the owner want the separate atomic group use case (section 3.3) before this ships?
- Should the composition wiring that turns a mode on be part of this plan, or a separate plan after the units land, as written here?

