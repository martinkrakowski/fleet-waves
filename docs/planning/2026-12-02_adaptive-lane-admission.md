# Adaptive lane admission, part 1: shadow mode

Date: 2026-12-02. Status: owner-approved for shadow mode only (2026-12-01 night).

## Problem

Lane admission is governed by fixed caps: the project profile `maxConcurrentLanes`, the host
`runner.maxLanes` (solstice 14, midnight 4) and `--max-active-runs`. The caps are guesses. A host
that is idle could take more lanes; a host under memory, IO or gate-slot pressure should take
fewer. Part 1 computes what an adaptive controller WOULD admit and records it beside the real cap.
It changes no admission decision.

## Design

Per host, a pure domain `AdmissionController` holds an allowance between a FLOOR (always allowed)
and a hard CEILING.

- Floor and ceiling per host, from the installation policy (examples: solstice 14 and 30, midnight
  4 and 6). The allowance never leaves [floor, ceiling].
- Sampling every `sampleIntervalSeconds` (default 10) per host.
- Fast signal: the sample's own PSI `avg10`, plus an EWMA over `fastWindowSeconds` (default 60).
  Slow signal: an EWMA over `slowWindowSeconds` (default 600), used only for the sustained-calm test.
- Three levels: green, amber, red, with hysteresis: the level enters amber or red at the `enter`
  threshold and leaves only below a lower `exit` threshold.
- Amber: no new admissions (allowance held). Red: allowance halved (not below floor) and starts
  paused. Running lanes are never killed or paused.
- Growth: +2 only when every signal has been green for `growthWindowSeconds` (default 600) and the
  slow EWMA is below the growth thresholds. Any amber or red resets the window.
- Look-ahead: runs in states before `gating` count as future gate-slot demand, added to the observed
  gate-slot queue depth, because gates run on the lane host itself.
- Signals per host: /proc/pressure/{cpu,memory,io} some and full avg10; MemAvailable; free bytes on
  the worktree filesystem and on root; btrfs commit stats (max and last commit time) when present;
  gate-slot queue depth and wait (lock files of `bin/gate-slot`); provider health (recent 429 and 402
  counts from seat outcomes, remaining credit when known); and a daily spend budget, which lowers the
  ceiling when spent.
- All windows, intervals and thresholds live in the installation policy, never in code.

## Units (shadow mode)

| Id | Scope | Depends on |
|----|-------|-----------|
| AA1 | Pure domain controller and its synthetic-series tests | none |
| AA2 | `HostPressurePort` and the proc/ssh adapter with pure parsers | none |
| AA3 | Policy section, shadow pass step, journal of `wouldAdmit`, `conductor status --live` field, metrics text export | AA1, AA2 |

Shadow wiring records, per pass and host: the signal snapshot, the controller level, the allowance,
`wouldAdmit` and the real cap. It is read-only with respect to admission: no code path reads
`wouldAdmit` to admit or refuse a run. A failed or missing sample is recorded as `unknown` and never
treated as green.

Metrics are rendered as OpenMetrics-style text by a pure function and written to a file in the state
directory, so the existing VictoriaMetrics and Grafana (platform #249) can scrape it through a later
file or endpoint step. Serving it is not part of AA3.

## Out of scope: part 2 (enforcement)

Letting `wouldAdmit` gate real starts is a later owner decision, taken after about a day of shadow
data has been compared with what actually happened (OOMs, gate waits, provider refusals). Nothing in
part 1 makes that change cheaper to take by default.

## Hard to undo

None. Shadow mode adds read-only sampling and a journal field.

## Assumptions

Hosts expose /proc/pressure (kernel PSI on). Where it is absent a sample is `unknown`. The existing
host transport (batch-mode ssh, argv only) is fast enough for one read per host every 10 s.

## Challenge this

Whether the amber and red thresholds, chosen from first principles, separate real overload from
ordinary gate bursts. The shadow day exists to answer that before part 2.
