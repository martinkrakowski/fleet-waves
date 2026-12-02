# Invariant sentinel and Lane Doctor diagnosis and auto-fix

Owner approved the three units on 2026-12-01 (night). All new behaviour is platform code in this repository, not shell
(rule of 2026-11-03). The existing shell stall sentinel (`fleet-sentinel.timer` and `sentinel.sh`, private fleet repo)
stays as it is and keeps its own rules; this plan adds a typed, tested check set beside it and does not replace it.

## 1. Why

On 2026-12-01 a naive look at the gate job root found no jobs while thirteen runs were in `gating`. The job root is
`$XDG_STATE_HOME/fleet-v2/gate-jobs/<jobRef>` on the gate host, falling back to `~/.local/state` when the variable is
unset (`DetachedGateJobs.helper.ts`). Nothing checks the invariants the conductor relies on, so each stall is found by
hand. This plan makes the invariants executable, then makes a diagnosis of a failure automatic, then lets the owner
turn on a short list of safe repairs one at a time.

## 2. Unit A: invariant checks (Tier 1, read-only)

A bounded deterministic run, every five minutes, off the conductor pass's critical path. It is a CLI command
(`fleet-v2 sentinel invariants`, `--json`) invoked by the existing five-minute timer (one added `ExecStart` line, a
Tier 0 change in the private fleet repo, made by the orchestrator after the command merges). It has its own deadline
(default 60 s) and never takes the conductor lock. Each check returns `ok | fail | unknown` plus evidence made of ids,
counts, codes and times only. `unknown` (a probe that could not answer) is never `ok`.

| Id | Check | Fails when |
|---|---|---|
| INV1 | gate jobs | a run in `gating` has no live or finished job under the job root on its gate host |
| INV2 | one driver | not exactly one conductor driver, or it is not owned by `fleet-v2-driver.service`, or `NRestarts` rose since the last run, or a recent "another driver is running" exit |
| INV3 | gate progress | more than 5 runs gating and no gate completed in 30 min |
| INV4 | ambiguous parks | a run parked `ambiguous` or `gate-unknown` with no retry pending |
| INV5 | worktree count | worktrees exceed live runs by more than a policy margin (GC not working) |
| INV6 | disk | free space on the worktree filesystem or a lane-host root is under its threshold |
| INV7 | orphan PRs | an open `fleet/run-*` PR has no live run (cross-checks the H21 orphan reconciler) |
| INV8 | seats | OpenRouter credit under threshold, or a seat's 402/429 rate over threshold in the window |
| INV9 | release | the installed `current` release is not the release the running driver reports |

Thresholds live in installation policy under `sentinel.invariants` (defaults in code, overridable per installation,
parsed strictly: a malformed value is refused at load, never defaulted silently). Results are journalled (one fact per
check per run), shown in the existing status output and exposed as metrics (`invariant_ok{id}` gauge, last-run time).

Contract (names the later units depend on): `InvariantId`, `InvariantResult { id, verdict, evidence, observedAt }`,
`InvariantSnapshot` (all inputs, read once), pure `evaluateInvariants(snapshot, thresholds)`, application
`RunInvariantChecksUseCase`, out-ports `InvariantSnapshotPort` and `InvariantJournalPort`.

Lane split: IS1 pure domain, IS2 policy + use case + journal + status/metrics, IS3a host probes (gate jobs through the
detached-gate helper, systemd, disk, releases), IS3b provider and PR probes and the CLI command.

## 3. Unit B: Lane Doctor diagnosis (Tier 2, suggest only)

A failed check that persists past a debounce window (policy `doctor.debounceMinutes`, default 30; the same check id with
the same evidence digest does not re-trigger inside it) calls Lane Doctor. The seat is Luna through the existing API
review transport, read-only, never an implementer's model. Input: check id, evidence, and bounded excerpts (driver
journal tail, gate job meta, status snapshot), each cut to a byte cap and passed through the existing secret and
client-content redaction; nothing else. Output is schema-validated: category, confidence, one proposed action from
the menu in §4 or `none`, and a short text. An unparseable or out-of-menu answer becomes an escalation, never an
action. Result: an attention item, one ntfy message on the shared topic under the publisher id
`fleet-v2-sentinel` (bland status line only), and one appended line in the findings log. Suggest mode only: this unit
has no code path that changes anything.

Lane split: DX1 domain, use case, debounce and redaction; DX2 adapters (Luna transport, attention item, ntfy, findings
log) and wiring into the sentinel command.

## 4. Unit C: automatic doctor fix (Tier 2, HELD for Fable)

Policy `doctor.mode`: `off | shadow | suggest | auto`, default `suggest`. `suggest` is the owner's earlier `hitl`
(2026-11-25) and `auto` is `full-auto`; `shadow` records the action it would take and executes nothing. Auto also
needs the action named in the installation allow-list `doctor.actions` (default empty). Each action is a typed,
idempotent object with preconditions, a dry-run, a journal entry and an ntfy notice. Anything not in the menu stays
suggest-only. At most one doctor action per check failure per window, and one per run in total, matching the 2026-11-25 limits.

| Action | Does | Preconditions |
|---|---|---|
| DA-resume | resume a run parked `ambiguous` or `gate-unknown`, once | the decider's retry cap not reached; no pending intent; the run's own head unchanged |
| DA-gc | re-run the worktree reaper sweep (bounded, dry-run first) | reaper's own guards unchanged; never forced |
| DA-orphan-label | queue removal of the orphan-PR label on a PR whose run is live again | run live; PR open; label present |
| DA-dup-driver | stop a conductor driver that is not the systemd unit, supervisor first, gracefully | the unit is healthy; target pid is not the unit's main pid; two-step (TERM, wait, re-check) |

Why held: DA-dup-driver can kill a process and DA-resume changes run state, and the executor is what authorizes them.
The executor, the action menu and the allow-list parsing get a Fable review after Dec 3, before any dispatch. Units DA1
(policy + executor), DA2 (resume, gc, label) and DA3 (duplicate driver) are briefed now and held.

## 5. Order and dispatch

IS1 then IS2 then (IS3a, IS3b); DX1 after IS2, DX2 after IS3b; DA1 to DA3 after Fable. Each lane's brief is written
against origin/main plus the contract above; a dependent brief is re-checked against main when its predecessor merges.

## Hard to undo
None in A and B (read-only, new files, no data migration). Unit C grants the conductor authority to act without a person per action, via a conscious allow-list entry; reversible by removing the entry. Chosen by: the owner, per action, when he adds it.

## Assumptions
- The five-minute timer still runs; if it stops, INV checks stop with it, and the shell sentinel's `train-idle` style staleness rule is the cover (an invariant-run-age gauge exposes it).
- The detached-gate helper's job root is the real location on the gate host; INV1 reads it through that helper and does not hardcode a path.
- Luna's cost is bounded by the debounce window and byte caps.

## Challenge this
`doctor.mode` uses `suggest|auto` here while the 2026-11-25 decision named `hitl|full-auto`; the plan maps one to the other rather than adding a second setting. Is a mapping better than renaming the older values?
