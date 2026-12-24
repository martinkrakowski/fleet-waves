# Automatic work ordering (opt-in, shadow first)

Date: 2026-12-05. Status: draft plan for owner decisions. No code in this document.

> Removed 2026-12-23: the work ordering and pins feature this plan describes is not part of the platform.
> The text below is kept as a historical record.

## 1. Problem

Queued and held units start in whatever order they were registered. `RunConductorPassUseCase`
takes live runs "from one queue in list order", and `LaneRunAdmissionPort` then admits or answers
`no-capacity`. Neither knows which unit is on the critical path, which one removes the cause of
other units' parks, or which chain must run serially because its links edit the same file. The
owner therefore orders the queue by hand each session. A bad order costs conducted merges: slots
sit idle behind an overlap wait, or are spent on low-value units while a blocking unit queues.
The facts needed to order well are already recorded; this plan computes an order from them.

## 2. Goals and non-goals

Goals:

- A deterministic, explainable order over queued and held units: each position carries the reasons
  that put it there, as fixed codes and numbers.
- Opt-in per project. Off is today's behaviour exactly: same code path, same list order.
- A manual owner order always wins over the computed one, and both are auditable.
- Shadow mode before any live effect, with a stated success metric.

Non-goals:

- No change to admission rules. Ordering permutes candidates; `LaneRunAdmissionPort`, the caps and
  the overlap check stay authoritative. A unit the order puts first can still wait.
- No pre-emption: a running lane is never stopped, paused or re-parked for the order.
- No model call. The order is arithmetic over recorded facts, unlike the doctor's diagnosis step.
- No new dependency declarations invented from text. An unknown fact is `unknown`, never guessed.

## 3. Model

### 3.1 Inputs (all already recorded unless marked NEW)

| Input | Source |
|-------|--------|
| Declared dependencies (`after`, `exclusiveOrder`) | `LanePlanSidecar` in `domain/lane-plan-records.ts`, read through `LanePlanRepositoryPort`; edges as `domain/lane-plan-graph.ts` builds them |
| Registered prerequisites and owned paths | work order (`prerequisiteWorkOrderIds`, owned paths) through `WorkOrderRepositoryPort` |
| Path and package overlap | `laneRunOwnedPathsOverlap` and `laneRunPackageKeys` in `domain/lane-run-packages.ts`; planned lanes' `sharedFiles` and `packages` |
| Held units and what holds them | `HeldWorkOrderRecord` (`blockerKind`, `blockerId`, `pathCode`) through `HeldWorkOrderRepositoryPort` |
| Risk tier | `PlannedLaneSidecar.tier`, work order risk |
| Column, waits and blockers | `deriveWorkBoard` (`domain/work-board.ts`, fed by `gather-board-facts.ts`), `deriveLaneWaits`, `derivePlanBacklog` |
| Parks and their cause | park `class` (`domain/park-class.ts`), parked runs through `LaneRunRepositoryPort` |
| Capacity | active and in-flight counts and caps from `deriveConductorSchedule`; the advisory allowance of `domain/adaptive-admission.ts` when it is recorded |
| Driver pass time | `ConductorPassTiming` (`domain/conductor-pass-timing.ts`) through `ConductorPassTracePort` |
| Park and fix-round rates | `deriveLaneHistory` (`domain/lane-history.ts`), aggregated per tier and per package |
| Park-cause link (NEW, optional) | a planned lane may declare `relieves: [<park class> or <lane id>]`; see 3.3 |
| Feature-set priority (NEW, optional) | one small integer per feature set in the plan workbook; see decision D4 |

Every input is read as untrusted data through the existing descriptor-based readers
(`plain-record-reads.ts`), bounded, and reduced to ids, enums and numbers. A source that cannot be
read makes the affected term `unknown` and is named in the output; it never reads as zero.

### 3.2 Hard constraints (never traded against score)

- H1 Dependency: a unit is ready only when every `after` target and registered prerequisite is
  merged. An unresolved reference keeps the unit not-ready (as `after-unresolved` does on the board).
- H2 Overlap: two units whose owned paths, shared files or package keys overlap never run together.
  They form a serial group; the group's internal order is by score, then by declared order.
- H3 Tier 2 shared file: Tier 2 units sharing a file are strictly serial, and the successor becomes
  ready only when the predecessor has merged, not merely left the active set.
- H4 Owner pins (section 6) fix a unit's position or hold it out.
- H5 Capacity: at most `freeSlots` starts, where free slots come from the real caps.

A cycle among H1 and H2 edges (found with the iterative search of `lane-plan-graph.ts`) is a
refusal with the cycle named. No order is produced for the affected units.

### 3.3 Score (among ready units)

The comparison is lexicographic over coarse bands, so every placement is explainable in one line.
Weights and band edges live in installation policy, never in code.

1. `relief`: how many parked or held units this unit would release. Derived where the record
   proves it: a held record whose `blockerId` is this unit, or a `gate-outside-owned` park whose
   screened failing file lies inside this unit's owned paths. Declared otherwise (`relieves`).
2. `criticalPath`: expected minutes of the longest dependency chain that starts at this unit,
   within the highest-priority feature set still open. Expected minutes of a unit are its recorded
   lane-time median for its tier, times `1 + fixRoundRate`, plus `parkRate` times the median park
   delay.
3. `unblocks`: count of transitive dependents (H1 and H2 successors).
4. `cost` (ascending): expected minutes, so that among equals the shorter unit goes first.
5. `featureSetPriority`, then registration time, then id. The last two make the order total and stable.

`relief` is first only for units that fit a slot the critical path cannot use (see 3.4). When a
relief unit overlaps a critical-path unit, the critical-path unit wins and the reason says so.

### 3.4 Placement (list scheduling)

1. Build the graph; apply pins; compute readiness.
2. Reserve slots for the ready head of each critical chain, highest `criticalPath` first.
3. Fill the remaining free slots with ready units by score, skipping any that overlaps a unit
   already placed in this round (H2, H3).
4. Throttle: when the measured pass time (`slowestPhaseOf`, median over the recent window) is above
   the policy threshold, or the gate queue is deep, place fewer units than free slots and prefer
   low-`cost` units. This never exceeds a cap; it only uses less of it.
5. Emit the whole queue as waves: wave 1 is startable now, wave n+1 is what becomes ready when
   wave n merges. Each row: unit, wave, position, reason codes, the numbers behind them.

### 3.5 Worked example: the manual order of 2026-12-05

Facts assumed for the example (the owner's own, as the plan sidecars and stores would carry them):
RSF1 is a prerequisite of CDR1 and the pair heads the longest open chain; GRN1, BAR1, GST1, JLK2
and GC1 each remove a recorded park cause and overlap neither each other nor that chain; ORR1,
JAO2, JAO3 and JAO4 all edit `ExecutionJournalAdapter.adapter.ts`, with JAO2 to JAO4 declared in
order; the follow-up minors have no dependents; the speed and measurement chains sit in the
lowest-priority feature set.

| Manual step | How the algorithm reaches it |
|-------------|------------------------------|
| 1. RSF1, then CDR1 | Step 2 of placement: RSF1 has the largest `criticalPath` and takes the first slot. CDR1 is not ready (H1) and is placed in the wave after RSF1 merges, ahead of everything else there. |
| 2. GRN1, BAR1, GST1, JLK2, GC1 into free slots | Step 3: CDR1 cannot use the free slots yet. The five have the highest `relief`, are ready and overlap nothing placed, so they fill wave 1 in `relief` order, then `cost`. |
| 3. JAO2 → JAO3 → JAO4 after ORR1 | H2 puts the four in one serial group on the shared adapter; H3 makes it merge-to-merge serial if Tier 2. ORR1 leads because JAO2 declares it (or, absent a declaration, on score). One group member per wave, so the chain spans four waves and takes one slot at a time. |
| 4. Follow-up minors | `relief` 0, `criticalPath` short, `unblocks` 0: they sort below everything above and take slots only when nothing higher is ready. |
| 5. Speed and measurement chains last | Lowest `featureSetPriority`, no relief, no dependents outside their own chain. Their internal order is still H1. |

Two parts of this derivation rest on declared inputs rather than records: the `relieves` link for
park causes that the records cannot prove, and the feature-set priority that places step 5 last.
Without them the algorithm would rank a long measurement chain by its own length. Decisions D3
and D4 cover both.

## 4. Where it lives

Bounded context: `work-execution` (it owns work orders, runs, plans and capacity). No new context
and no new cross-context dependency.

- Domain (pure, no clock, never throws): new `domain/work-ordering.ts` with `deriveWorkOrdering`,
  taking plain facts and `nowIso`, returning the waves or a typed refusal; new
  `domain/work-order-pins.ts` for pin records and their validation. Both reuse `lane-plan-graph.ts`,
  `lane-run-packages.ts` and `plain-record-reads.ts`.
- Application: `SuggestWorkOrderingUseCase` (in-port `SuggestWorkOrderingPort`) gathers facts
  through the existing out-ports named in 3.1 and writes one suggestion; `PinWorkOrderUseCase` and
  `ReadWorkOrderingUseCase` for the owner's side. New out-ports: `WorkOrderingJournalPort`
  (append-only suggestions and comparisons) and `WorkOrderPinRepositoryPort`.
- Infrastructure: file adapters for the two new ports under the state directory, in the style of
  `InvariantJournalAdapter` and `HeldWorkOrderRepositoryAdapter`.
- Composition: `apps/cli` first (`fleet-v2 ordering suggest|show|pin|unpin|mode`), then read routes
  in `apps/api` beside the board and schedule routes. `apps/web` only reads the API.
- Manifest: the new use cases, ports and adapters are declared in `.architecture/manifest.yaml` and
  the symbol scaffolds regenerated with Hexagen, not written by hand.

Trigger: a doctor-like tick of its own, not a step inside `sentinel invariants --doctor`. The doctor
asks a model about a failed invariant and is suggest-only by design; ordering is deterministic and
will eventually feed the pass. Sharing a command would couple two different authority levels. The
tick is read-only, never takes the conductor driver lock, and runs on the same schedule as the
sentinel. The sentinel gains one invariant instead: "ordering enabled but no fresh suggestion".

Live seam (phase 3 only): the pass receives an ordered candidate list and iterates it in place of
list order; held units are released in wave order. `LaneRunAdmissionPort` is unchanged and still
decides every start.

## 5. Toggle and configuration

A `policy.ordering` block in the installation policy (`packages/installation/src/policy.ts`), keyed
by project id, parsed with the same bounded reader style as `policy.board` and
`policy.sentinel.invariants`:

- `mode`: `off` (default, also when the block is absent) | `shadow` | `live`. The three-value shape
  mirrors the merge veto mode. An unknown value resolves to `off` and is reported by config health.
- `weights` and band edges for 3.3; `throttle` thresholds for 3.4; `staleAfterMinutes`.
- `live` additionally requires a recorded owner decision (section 7); the policy value alone does
  not enable it.

CLI first: `fleet-v2 ordering mode --project <id> off|shadow|live` writes through the installation
writer and journals the change with the actor. Off means no ordering code runs in the pass: the
candidate list is not built, so behaviour is byte-for-byte today's.

## 6. Owner override and audit

Pins are owner records, separate from the computed order:

- `pin-first` / `pin-before <unit>` / `pin-after <unit>`: fixes relative position.
- `hold`: keeps a unit out of every wave until released.
- `lock-order`: freezes the current order of a named set (the result of a drag-drop).

Rules: a pin always wins over score; a pin never overrides H1, H2, H3 or a cap. A pin that
contradicts a hard constraint is kept, shown as `pin-blocked` with the constraint named, and takes
effect when the constraint clears. Pins carry actor, time, optional expiry and a short screened
reason. Agents may read pins; only the owner's actor may write them.

Audit: every suggestion is one append-only journal record holding the input digest, the policy
revision, the pins applied, the waves and the reason codes. Every pin change and mode change is a
record too. In `live` mode each start that followed the order records the suggestion id, so "why
did this unit start before that one" has a recorded answer: computed (with reasons) or pinned (by
whom, when). Records carry ids, codes and numbers only, never a path or free text from a lane.

## 7. Shadow rollout and success metric

1. Phase 0, off: code merged, mode `off` everywhere.
2. Phase 1, shadow: the tick writes suggestions. Nothing reads them to start, hold or release
   anything, as with the advisory `wouldAdmit` of adaptive admission. Each tick also records what
   actually started since the last one, so the journal holds suggested-versus-actual pairs.
3. Phase 2, suggest: the suggestion is shown on the board and in `ordering show`; the owner applies
   it by hand or pins against it. Pins are live in this phase because they are the owner's own act.
4. Phase 3, live per project: only after an explicit owner decision, one project first.

Metrics, computed from the journal and existing stores (no new probe):

- Primary: conducted merges per day, compared against the same project's trailing baseline.
- Idle slot-minutes: time a slot was free while at least one unit was ready and admissible.
- Agreement: share of actual starts that were in the suggestion's wave 1; the owner's manual order
  is the reference during shadow.
- Guard rails: park rate and fix rounds per lane must not rise; overlap waits must not rise.

Gate to phase 3: about a week of shadow with agreement at or above the policy threshold, a
replayed idle-slot estimate lower than actual, and no guard rail worse. Replay is an estimate, not
proof; the first live project is the real measurement, and reverting is one mode change.

## 8. UI follow-ups

- Read-only first: an "Order" view on `/lanes` showing waves, position, reason codes and pins.
- Toggle: the per-project mode switch. It is a domain action, so it opens `AlertBox` and states
  what the mode does, what it does not do, and whether a live route exists.
- Drag-drop reorder: a drop creates a `lock-order` pin for the moved set, behind the same
  confirmation. The view shows auto order and owner order distinctly, and marks `pin-blocked` rows.

## 9. Lane split

Lanes are sized for about 45 minutes. Tier 1 unless stated.

| Id | Scope | Tier | Depends on |
|----|-------|------|------------|
| WO1 | `domain/work-ordering.ts`: graph, hard constraints, cycle refusal, tests | 1 | none |
| WO2 | Scoring bands and list scheduling in the same module, with the worked example as a fixture | 1 | WO1 |
| WO3 | `policy.ordering` parse, bounds, defaults, config-health line | 1 | none |
| WO4 | `WorkOrderingJournalPort` and file adapter | 1 | none |
| WO5 | `SuggestWorkOrderingUseCase`, fact gathering, manifest entries | 1 | WO2, WO4 |
| WO6 | CLI `ordering suggest|show|mode`; sentinel freshness invariant | 1 | WO3, WO5 |
| WO7 | Rate aggregation from lane history and pass timings; throttle | 1 | WO2 |
| WO8 | Pins: domain, `WorkOrderPinRepositoryPort`, adapter, CLI `pin|unpin` | 2 | WO2 |
| WO9 | Suggested-versus-actual comparison and the metrics report | 1 | WO5 |
| WO10 | API read routes; `/lanes` Order view (read-only) | 1 | WO6 |
| WO11 | Web toggle and drag-drop pins | 2 | WO8, WO10 |
| WO12 | Live seam: ordered candidates into the pass and held release | 2 | WO8, WO9, decision D7 |

WO1 and WO2 share one file and run serially. WO12 touches `RunConductorPassUseCase` and is serial
with any other open unit on that file. WO12 is not dispatched until D7 is decided.

## 10. Risks

- Wrong inputs give a confident wrong order. Mitigation: shadow comparison against the owner's
  order; `unknown` terms are visible; pins override.
- Starvation of low-score units. Mitigation: an age term in the last band and a policy bound on
  how many waves a ready unit may be passed over before it is promoted.
- Overlap data is incomplete for planned lanes that are not yet registered (a planned lane owns no
  path). Mitigation: use `sharedFiles` and `packages`; mark the rest `unknown`; H2 is re-checked by
  admission in any case.
- Metric attribution: merges per day move for other reasons. Mitigation: guard rails, one project
  first, and a revert that is a single mode change.

## 11. Owner decisions

**All eleven accepted as recommended (owner, 2026-12-05).**

1. D1 Home: a separate `ordering` tick, or a step of `sentinel invariants --doctor`?
   Recommendation: separate tick, plus one sentinel freshness invariant.
2. D2 Score shape: lexicographic bands, or a single weighted sum? Recommendation: bands, because
   each placement is then explainable in one line.
3. D3 Park-cause link: derived only, or also a declared `relieves` field on planned lanes?
   Recommendation: both; derived wins where the record proves it.
4. D4 Feature-set priority: add one optional integer per feature set to the plan workbook?
   Recommendation: yes; absent means equal priority.
5. D5 Toggle scope: per project, default `off`, CLI and policy first? Recommendation: yes.
6. D6 Pin authority and expiry: owner-only writes, pins persist until removed, optional expiry?
   Recommendation: yes; agents read only.
7. D7 Going live: who decides and on what evidence? Recommendation: the owner, per project, after
   about a week of shadow meeting the gate in section 7; one project first.
8. D8 Relief versus critical path when they overlap: which wins? Recommendation: critical path.
9. D9 Tier 2 shared-file serialisation: merge-to-merge, or active-set only? Recommendation:
   merge-to-merge.
10. D10 Throttle: may the order use fewer slots than the cap when pass time or the gate queue is
    high? Recommendation: yes in shadow (recorded only); decide for live with D7.
11. D11 Telemetry (added 2026-12-05; ACCEPTED as recommended, owner 2026-12-05): besides the journal records in section 6, should each
    ordering tick also emit to the lane-run telemetry pipeline
    (`2026-10-27_lane-run-telemetry-plan.md`): one span per tick with policy, mode, input digest
    and duration, and metrics for suggested-versus-actual agreement, idle slots and pin overrides?
    Recommendation: yes, ids, codes and numbers only, the same rule as the journal.
