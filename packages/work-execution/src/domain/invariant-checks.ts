/**
 * Pure sentinel invariant checks (INV1..INV19 and INV21..INV25). One typed snapshot of probe
 * readings goes in, one typed result per check comes out, always in `INVARIANT_IDS` order.
 * No port, no I/O, no clock read (`nowIso` is passed in), no randomness, never
 * an exception. A reading that is missing, unavailable or malformed is never
 * reported as `ok`: it is `unknown` with a code-only refusal in the evidence.
 *
 * Cost bound: the snapshot and thresholds are each copied once through
 * `snapshotPlainData` with tight limits (at most 4096 nodes, 512 items per
 * array), so every check below runs in time linear in at most 512 items.
 */

import { snapshotPlainData } from "@fleet/shared";
import type { IsProxy, PlainDataLimits } from "@fleet/shared";
import { isZonedIsoDateTime } from "./conductor-halt.js";
import { ID_TOKEN_PATTERN } from "./held-work-order.js";
import type { ReviewerSilenceSummary } from "./reviewer-silence.js";
import { REVIEWER_SILENCE_THRESHOLDS, isReviewerSeatSilent } from "./reviewer-silence.js";
import { PHANTOM_GRACE_MINUTES_BOUNDS, PHANTOM_GRACE_MINUTES_DEFAULT, decidePhantomRun } from "./phantom-run-guard.js";

export const INVARIANT_IDS = [
  "INV1",
  "INV2",
  "INV3",
  "INV4",
  "INV5",
  "INV6",
  "INV7",
  "INV8",
  "INV9",
  "INV10",
  "INV11",
  "INV12",
  "INV13",
  "INV14",
  "INV15",
  "INV16",
  "INV17",
  "INV18",
  "INV19",
  "INV21",
  "INV22",
  // INV20 is taken by a check that is planned or under review.
  "INV23",
  "INV24",
  "INV25",
] as const;
export type InvariantId = (typeof INVARIANT_IDS)[number];

/** A well formed check id that this build does not list, as a build with other checks writes it. */
export function isUnknownInvariantId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^INV[1-9][0-9]{0,2}$/.test(value) &&
    !(INVARIANT_IDS as readonly string[]).includes(value)
  );
}

export type InvariantVerdict = "ok" | "fail" | "unknown";

export type InvariantRefusalReason =
  | "invalid-clock"
  | "invalid-thresholds"
  | "invalid-snapshot"
  | "probe-unavailable"
  | "malformed-field"
  | "hostile-input";

export type InvariantProbe<T> =
  T | { readonly unavailable: true; readonly reason?: string };

export interface InvariantResult {
  readonly id: InvariantId;
  readonly verdict: InvariantVerdict;
  /** At most 8 entries of at most 200 characters: ids, counts, codes, ISO times. */
  readonly evidence: readonly string[];
  readonly observedAt: string;
}

export interface InvariantThresholds {
  readonly gatingStallMinutes: number;
  readonly gatingStallMinCount: number;
  readonly worktreeMargin: number;
  readonly minFreeDiskGiB: Readonly<Record<string, number>>;
  readonly creditMinUsd: number;
  readonly seatErrorRateMax: number;
  readonly driverRestartWindow: {
    readonly windowMinutes: number;
    readonly maxRestarts: number;
  };
  /** A driver-lease lapse shorter than this (minutes) is healthy: it lapses between `--once` passes. */
  readonly driverLeaseLapseMinutes: number;
  /** A seat's error rate can fail only once it has at least this many samples. */
  readonly seatMinSample: number;
  /** A gating run with no job counts as stalled only after this many minutes of gating. */
  readonly missingJobGraceMinutes: number;
  /** A gate queued for a host slot counts as stalled only after this many minutes of waiting. */
  readonly slotWaitMaxMinutes: number;
  /** INV10: an active run that records no worktree counts as a phantom only after this many minutes in its state. */
  readonly phantomRunGraceMinutes: number;
  /** INV11: the median duration (seconds) of the last `slowPassWindow` passes above which the check fails. */
  readonly slowPassP50Seconds: number;
  /** INV11: any single pass in the window longer than this (seconds) fails the check. */
  readonly slowPassMaxSeconds: number;
  /** INV11: how many of the most recent passes the check reads. */
  readonly slowPassWindow: number;
  /** INV14: zero active runs for at least this many minutes while a unit is held, queued or parked fails. */
  readonly activeRunsStallMinutes: number;
  /** INV15: a Tier 2 run waiting on the pre-merge review longer than this (minutes) fails the check. */
  readonly premergePendingMinutes: number;
  /** INV16: more parked runs than this, each parked longer than `parkedRunsMinutes`, fails the check. */
  readonly parkedRunsMaxCount: number;
  /** INV16: a parked run counts only after it has been parked this many minutes. */
  readonly parkedRunsMinutes: number;
  /** INV19: telemetry spans pending while none was exported for this many minutes fails the check. */
  readonly telemetryStallMinutes: number;
  /** INV18: one failure signature in at least this many different runs fails the check. */
  readonly gateRepeatMinRuns: number;
  /** INV18: how far back a gate failure is counted, in minutes; at most the 60 the reading covers. */
  readonly gateRepeatWindowMinutes: number;
  /** INV24: a work order that never started counts as stranded only after this many minutes of waiting. */
  readonly strandedOrderMinutes: number;
  /** INV22: an advisory open without acknowledgement for more than this many minutes fails the check. */
  readonly advisoryOpenUnackedMinutes: number;
  /** INV22: an advisory acting for more than this many minutes without recovering fails the check. */
  readonly advisoryActingMinutes: number;
}

export const DEFAULT_INVARIANT_THRESHOLDS: InvariantThresholds = Object.freeze({
  gatingStallMinutes: 30,
  gatingStallMinCount: 5,
  worktreeMargin: 2,
  minFreeDiskGiB: Object.freeze({}),
  creditMinUsd: 5,
  seatErrorRateMax: 0.25,
  driverRestartWindow: Object.freeze({ windowMinutes: 60, maxRestarts: 3 }),
  driverLeaseLapseMinutes: 15,
  seatMinSample: 10,
  missingJobGraceMinutes: 2,
  slotWaitMaxMinutes: 60,
  phantomRunGraceMinutes: PHANTOM_GRACE_MINUTES_DEFAULT,
  slowPassP50Seconds: 120,
  slowPassMaxSeconds: 900,
  slowPassWindow: 10,
  activeRunsStallMinutes: 60,
  premergePendingMinutes: 30,
  parkedRunsMaxCount: 3,
  parkedRunsMinutes: 30,
  telemetryStallMinutes: 60,
  gateRepeatMinRuns: 3,
  gateRepeatWindowMinutes: 60,
  strandedOrderMinutes: 60,
  advisoryOpenUnackedMinutes: 120,
  advisoryActingMinutes: 1440,
});

export interface InvariantSnapshot {
  readonly gatingStalls: InvariantProbe<
    readonly {
      readonly runId: string;
      readonly gatingSinceIso: string;
      readonly jobPresent: boolean;
      /** True when the run's gate is queued for a host gate slot (INV1S). */
      readonly waitingForSlot?: boolean;
      /**
       * INV1S2: the state of the row's newest gate job, read from the gate host's job statuses:
       * `running` (its process is alive) or `other` (it finished, died or timed out). Absent when it could
       * not be read.
       */
      readonly newestJobState?: 'running' | 'other';
      /** INV1S2: when the newest job started. */
      readonly newestJobStartedAtIso?: string;
    }[]
  >;
  readonly worktreeCapacity: InvariantProbe<{
    readonly available: number;
    readonly active: number;
  }>;
  readonly diskFreeGiB: InvariantProbe<
    readonly { readonly root: string; readonly freeGiB: number }[]
  >;
  readonly creditBalance: InvariantProbe<{ readonly usd: number }>;
  readonly seatStats: InvariantProbe<
    readonly {
      readonly seat: string;
      readonly errors: number;
      readonly total: number;
    }[]
  >;
  readonly driverRestarts: InvariantProbe<readonly string[]>;
  readonly driverLease: InvariantProbe<{
    readonly present: boolean;
    readonly lapsed: boolean;
    readonly activeRuns: number;
    /** When the lease ran out; absent when the probe could not say. */
    readonly leaseUntilIso?: string;
  }>;
  readonly haltMarker: InvariantProbe<{
    readonly state: "clear" | "halted" | "unreadable";
  }>;
  readonly journalIntegrity: InvariantProbe<{
    readonly corruptCount: number;
    /** The run journal's fence-mark file: its size and the most it may hold, in bytes. */
    readonly fenceMarks?: { readonly usedBytes: number; readonly maxBytes: number };
  }>;
  /**
   * INV10: the runs in an active state (running, gating, collecting, fixing) with whether each records a
   * worktree and host, and the existence probe's answer for a recorded one. Run ids and codes only.
   */
  readonly activeRunWorktrees: InvariantProbe<
    readonly {
      readonly runId: string;
      readonly state: string;
      readonly enteredAtIso?: string;
      readonly hasPlacement: boolean;
      readonly existence?: "present" | "absent" | "unknown";
    }[]
  >;
  /** INV11: the timed conductor passes, oldest first; the check reads the last `slowPassWindow`. */
  readonly passTimings: InvariantProbe<
    readonly {
      /** Null for a recorded pass that carries no timing. */
      readonly durationMs: number | null;
      /** The pass's slowest phase token; null when no phase spent time. */
      readonly slowestPhase: string | null;
      readonly slowestPhaseCalls: number;
    }[]
  >;
  /**
   * INV12: one row per configured chain. `usable` counts the seats a dispatch could still reach;
   * `unavailable` names each seat that cannot be used and why (a fixed reason code).
   */
  readonly seatChains: InvariantProbe<
    readonly {
      readonly role: string;
      readonly steps: number;
      readonly usable: number;
      /** Deliberately inactive seats counted in `steps`; absent means 0. */
      readonly inactive?: number;
      readonly unavailable: readonly { readonly seatId: string; readonly reason: string }[];
    }[]
  >;
  /** INV13: how the installation's worktree reaper reads. */
  readonly worktreeGc: InvariantProbe<{
    readonly state: "enabled" | "disabled" | "absent" | "unreadable";
  }>;
  /**
   * INV14: how many runs are active, the newest journaled run timestamp, and the backlog counts
   * (parked runs, held work orders, queued units). Counts and one ISO time only.
   */
  readonly activeRunsBacklog: InvariantProbe<{
    readonly activeRuns: number;
    readonly lastActiveRunAtIso: string | null;
    readonly parked: number;
    readonly held: number;
    readonly queued: number;
  }>;
  /**
   * INV15: the Tier 2 runs waiting on the pre-merge review, oldest first, each with the ISO time it entered
   * that wait. Timestamps only.
   */
  readonly premergePendingRuns: InvariantProbe<readonly { readonly sinceIso: string }[]>;
  /** INV16: the parked runs, oldest first, each with the ISO time it was parked. Timestamps only. */
  readonly parkedRuns: InvariantProbe<readonly { readonly parkedSinceIso: string }[]>;
  /** INV17: the required-check state of the base branch's head commit, read from the forge. Names and codes only. */
  readonly defaultBranchCi: InvariantProbe<{
    readonly baseBranch: string;
    readonly headSha: string;
    readonly state: "green" | "red" | "pending";
  }>;
  /**
   * INV18: one row for each failure signature of a failed gate check, with its run and time. A reading that
   * left anything out is `{ rows, cut: true }`.
   */
  readonly gateRepeatFailures?: InvariantProbe<
    | readonly { readonly signature: string; readonly runId: string; readonly failedAtIso: string }[]
    | {
        readonly rows: readonly { readonly signature: string; readonly runId: string; readonly failedAtIso: string }[];
        readonly cut: true;
      }
  >;
  /** INV19: whether the installation exports telemetry, the pending span count and the last export time. */
  readonly telemetryExport: InvariantProbe<{
    readonly configured: boolean;
    readonly pending: number;
    readonly lastExportAtIso: string | null;
  }>;
  /** INV22: the stored advisory conditions' state and times, at most 512 rows. */
  readonly advisoryAge?: InvariantProbe<
    readonly {
      readonly state: "open" | "acknowledged" | "acting" | "recovered" | "stale";
      readonly openedAtIso: string;
      readonly actingAtIso: string | null;
    }[]
  >;
  /** INV23: the scheduled jobs against the operator's list; each finding is `<code> <host>/<unit>`. */
  readonly scheduledJobs: InvariantProbe<{
    readonly jobs: number;
    readonly hostsUnread: number;
    readonly hostsNotChecked: readonly string[];
    readonly settling: number;
    readonly findingCount: number;
    readonly findings: readonly string[];
  }>;
  /** INV24: the approved work orders that nothing will start, at most 64, each with the time its wait began. */
  readonly strandedWorkOrders?: InvariantProbe<
    readonly {
      readonly workOrderId: string;
      /** `wait-unknown`: a never-started order whose wait is not known; its time is the one it was approved at. */
      readonly code: "dead-prerequisite" | "never-started" | "start-refused" | "wait-unknown";
      readonly sinceIso: string;
    }[]
  >;
  /**
   * The reviewer-silence summaries of the recent review results, one per reviewer seat id that was
   * asked to review in the window, sorted by seat id. Optional: the probe is wired before the check
   * that will read it, so while no probe fills it the future check reads unknown, never ok. An
   * unresolvable review entry (no run row, no attempt, an unreadable frozen seat plan, disagreeing
   * plans, an index out of range, an invalid id) is unavailable, never an empty list.
   */
  readonly reviewerSilence?: InvariantProbe<readonly ReviewerSilenceSummary[]>;
  /**
   * INV21: the writes under a state or config root the installation retired. Optional: while no probe fills
   * it the check reads unknown, as every check without its configuration does. An unarmed probe means the
   * marker is absent, so the roots are not watched yet and the check is unknown, never ok.
   */
  readonly legacyRootWrites?: InvariantProbe<
    | { readonly armed: false; readonly reason: "marker-absent" }
    | {
        readonly armed: true;
        /** When the marker was laid, a zoned ISO time. */
        readonly markerIso: string;
        /** How many roots the probe watched, from 1 to 32. */
        readonly checkedRoots: number;
        /** The writes seen under the retired roots, at most 32 records; repeated classes are combined. */
        readonly violations: readonly {
          /** The class of the path, never the path itself. */
          readonly pathClass: string;
          /** How many writes of that class were seen. */
          readonly count: number;
          /** When the newest write of that class happened, a zoned ISO time. */
          readonly latestMtimeIso: string;
        }[];
      }
  >;
}

export const INVARIANT_EVIDENCE_MAX_ITEMS = 8;
export const INVARIANT_EVIDENCE_MAX_CHARS = 200;

const LIMITS: PlainDataLimits = {
  maxDepth: 5,
  maxKeys: 32,
  maxArrayLength: 512,
  maxNodes: 4096,
  maxStringLength: 256,
};

const PROBE_KEYS: Readonly<Record<InvariantId, string>> = {
  INV1: "gatingStalls",
  INV2: "worktreeCapacity",
  INV3: "diskFreeGiB",
  INV4: "creditBalance",
  INV5: "seatStats",
  INV6: "driverRestarts",
  INV7: "driverLease",
  INV8: "haltMarker",
  INV9: "journalIntegrity",
  INV10: "activeRunWorktrees",
  INV11: "passTimings",
  INV12: "seatChains",
  INV13: "worktreeGc",
  INV14: "activeRunsBacklog",
  INV15: "premergePendingRuns",
  INV16: "parkedRuns",
  INV17: "defaultBranchCi",
  INV18: "gateRepeatFailures",
  INV19: "telemetryExport",
  INV21: "legacyRootWrites",
  INV22: "advisoryAge",
  INV23: "scheduledJobs",
  INV24: "strandedWorkOrders",
  INV25: "reviewerSilence",
};

type Rec = Readonly<Record<string, unknown>>;
type Outcome = {
  readonly verdict: InvariantVerdict;
  readonly evidence: readonly string[];
};
type Thresholds = InvariantThresholds;

const MALFORMED: Outcome = {
  verdict: "unknown",
  evidence: ["refusal:malformed-field"],
};
const RESERVED_GATING_KEYS = ["__proto__", "constructor", "prototype"] as const;
const UNAVAILABLE: Outcome = {
  verdict: "unknown",
  evidence: ["refusal:probe-unavailable"],
};

/** Replaces control characters (code below 0x20, or 0x7f) with `?` so evidence is one printable line. */
function printable(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? '?' : char;
  }
  return out;
}

function bound(evidence: readonly string[]): readonly string[] {
  return evidence
    .slice(0, INVARIANT_EVIDENCE_MAX_ITEMS)
    .map((entry) => printable(entry).slice(0, INVARIANT_EVIDENCE_MAX_CHARS));
}

function allUnknown(
  reason: InvariantRefusalReason,
  observedAt: string,
): readonly InvariantResult[] {
  return INVARIANT_IDS.map((id) => ({
    id,
    verdict: "unknown" as const,
    evidence: [`refusal:${reason}`],
    observedAt,
  }));
}

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function own(rec: Rec, key: string): unknown {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** A non-negative integer that survives exact arithmetic, per the summary's own reading. */
function isNonNegSafeInt(v: unknown): v is number {
  return isNonNegInt(v) && v <= Number.MAX_SAFE_INTEGER;
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * True when the row's gate is visibly progressing: its newest job is running and started inside the stall
 * window. A finished, dead or timed-out job never exempts its row, and a row without a job state or a start
 * time is judged by the age and missing-job rules alone.
 */
function isGateExempt(state: unknown, startedAt: unknown, t: Thresholds, nowMs: number): boolean {
  if (state !== "running" || typeof startedAt !== "string") return false;
  const ageMs = nowMs - Date.parse(startedAt);
  // A time in the future is not "ago": it proves nothing about progress.
  return ageMs >= 0 && ageMs < t.gatingStallMinutes * 60_000;
}

function inv1(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  let stalled = 0;
  let noJob = 0;
  let waiting = 0;
  let exempt = 0;
  let oldestStalledMs = 0;
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    if (RESERVED_GATING_KEYS.some((key) => Object.hasOwn(raw, key))) return MALFORMED;
    const since = own(raw, "gatingSinceIso");
    const jobPresent = own(raw, "jobPresent");
    const waitingForSlotPresent = Object.hasOwn(raw, "waitingForSlot");
    const waitingForSlot = own(raw, "waitingForSlot");
    const jobState = own(raw, "newestJobState");
    const jobStartedAt = own(raw, "newestJobStartedAtIso");
    if (
      typeof own(raw, "runId") !== "string" ||
      !isZonedIsoDateTime(since) ||
      typeof jobPresent !== "boolean" ||
      (waitingForSlotPresent && typeof waitingForSlot !== "boolean") ||
      (jobState !== undefined && jobState !== "running" && jobState !== "other") ||
      (jobStartedAt !== undefined && !isZonedIsoDateTime(jobStartedAt))
    ) {
      return MALFORMED;
    }
    const ageMs = nowMs - Date.parse(since);
    if (waitingForSlot === true) {
      waiting += 1;
      // A queued gate is not a stall while it can still wait for a slot. It becomes one only when
      // the slot wait itself passes its own limit.
      if (ageMs >= t.slotWaitMaxMinutes * 60_000) {
        stalled += 1;
        if (ageMs > oldestStalledMs) oldestStalledMs = ageMs;
      }
      continue;
    }
    // A gate whose newest job is still running is neither a stall nor a missing job: a gate runs several
    // ordered checks, so its total time in `gating` may pass the window while each check is young.
    if (isGateExempt(jobState, jobStartedAt, t, nowMs)) {
      exempt += 1;
      continue;
    }
    if (
      ageMs >= t.gatingStallMinutes * 60_000 ||
      (!jobPresent && ageMs >= t.missingJobGraceMinutes * 60_000)
    ) {
      stalled += 1;
      if (!jobPresent) noJob += 1;
      if (ageMs > oldestStalledMs) oldestStalledMs = ageMs;
    }
  }
  const fail = stalled >= t.gatingStallMinCount;
  const oldestMin = stalled === 0 ? 0 : Math.max(0, Math.floor(oldestStalledMs / 60_000));
  return {
    verdict: fail ? "fail" : "ok",
    evidence: [
      `stalled=${stalled}`,
      `min=${t.gatingStallMinCount}`,
      `noJob=${noJob}`,
      `oldestMin=${oldestMin}`,
      `waitingForSlot=${waiting}`,
      `exempt=${exempt}`,
    ],
  };
}

function inv2(p: unknown, t: Thresholds): Outcome {
  if (!isRec(p)) return MALFORMED;
  const available = own(p, "available");
  const active = own(p, "active");
  if (!isNonNegFinite(available) || !isNonNegFinite(active)) return MALFORMED;
  const margin = available - active;
  return {
    verdict: margin < t.worktreeMargin ? "fail" : "ok",
    evidence: [`margin=${margin}`, `required=${t.worktreeMargin}`],
  };
}

function inv3(p: unknown, t: Thresholds): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  // With no minimum configured for any root the check proves nothing: unknown, never ok.
  if (Object.keys(t.minFreeDiskGiB).length === 0) {
    return { verdict: "unknown", evidence: ["refusal:no-min-free-configured"] };
  }
  const seen = new Map<string, number>();
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const root = own(raw, "root");
    const free = own(raw, "freeGiB");
    if (
      typeof root !== "string" ||
      typeof free !== "number" ||
      !Number.isFinite(free)
    )
      return MALFORMED;
    seen.set(root, free);
  }
  const low: string[] = [];
  for (const [root, free] of seen) {
    const min = Object.hasOwn(t.minFreeDiskGiB, root)
      ? t.minFreeDiskGiB[root]
      : 0;
    if (free < (min ?? 0)) low.push(`below-min=${low.length + 1}`);
  }
  // Evidence carries counts, never the root paths.
  if (low.length > 0) {
    return { verdict: "fail", evidence: [`roots-below-min=${low.length}`] };
  }
  const missing = Object.keys(t.minFreeDiskGiB).filter((r) => !seen.has(r));
  if (missing.length > 0) {
    return { verdict: "unknown", evidence: [`roots-missing=${missing.length}`] };
  }
  return { verdict: "ok", evidence: [`roots=${seen.size}`] };
}

function inv4(p: unknown, t: Thresholds): Outcome {
  if (!isRec(p)) return MALFORMED;
  const usd = own(p, "usd");
  if (typeof usd !== "number" || !Number.isFinite(usd)) return MALFORMED;
  return {
    verdict: usd < t.creditMinUsd ? "fail" : "ok",
    evidence: [`usd=${usd}`, `min=${t.creditMinUsd}`],
  };
}

function inv5(p: unknown, t: Thresholds): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  const high: string[] = [];
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const seat = own(raw, "seat");
    const errors = own(raw, "errors");
    const total = own(raw, "total");
    if (
      typeof seat !== "string" ||
      !isNonNegInt(errors) ||
      !isNonNegInt(total) ||
      errors > total
    ) {
      return MALFORMED;
    }
    if (total >= t.seatMinSample && total > 0 && errors / total > t.seatErrorRateMax) {
      high.push(`errors=${errors} total=${total}`);
    }
  }
  // Counts only: a seat id is operator-chosen text and evidence is model input.
  return high.length > 0
    ? { verdict: "fail", evidence: [`seatsHigh=${high.length} seats=${p.length}`, ...high.slice(0, 5)] }
    : { verdict: "ok", evidence: [`seats=${p.length}`] };
}

function inv6(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  const from = nowMs - t.driverRestartWindow.windowMinutes * 60_000;
  let count = 0;
  for (const raw of p as unknown[]) {
    if (!isZonedIsoDateTime(raw)) return MALFORMED;
    const ms = Date.parse(raw);
    if (ms >= from && ms <= nowMs) count += 1;
  }
  return {
    verdict: count > t.driverRestartWindow.maxRestarts ? "fail" : "ok",
    evidence: [`restarts=${count}`, `max=${t.driverRestartWindow.maxRestarts}`],
  };
}

function inv7(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!isRec(p)) return MALFORMED;
  const present = own(p, "present");
  const lapsed = own(p, "lapsed");
  const activeRuns = own(p, "activeRuns");
  const until = own(p, "leaseUntilIso");
  if (
    typeof present !== "boolean" ||
    typeof lapsed !== "boolean" ||
    !isNonNegInt(activeRuns) ||
    (until !== undefined && !isZonedIsoDateTime(until))
  ) {
    return MALFORMED;
  }
  const base = [`present=${present}`, `lapsed=${lapsed}`, `activeRuns=${activeRuns}`];
  if (activeRuns === 0 || (present && !lapsed)) return { verdict: "ok", evidence: base };
  if (!present) return { verdict: "fail", evidence: base };
  // Lapsed with active runs: healthy while the lapse is shorter than the expected gap between passes.
  if (until === undefined) {
    return { verdict: "unknown", evidence: [...base, "refusal:lease-expiry-missing"] };
  }
  const lapsedMinutes = (nowMs - Date.parse(until)) / 60_000;
  return {
    verdict: lapsedMinutes >= t.driverLeaseLapseMinutes ? "fail" : "ok",
    evidence: [...base, `lapsedMin=${Math.max(0, Math.floor(lapsedMinutes))}`, `max=${t.driverLeaseLapseMinutes}`],
  };
}

function inv8(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  const state = own(p, "state");
  if (state !== "clear" && state !== "halted" && state !== "unreadable")
    return MALFORMED;
  return {
    verdict: state === "unreadable" ? "fail" : "ok",
    evidence: [`state=${state}`],
  };
}

/** INV9 fails from this fill of the fence-mark file on: at the limit no new run can be journaled. */
const FENCE_MARKS_WARN_PERCENT = 75;

function inv9(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  const n = own(p, "corruptCount");
  if (!isNonNegInt(n)) return MALFORMED;
  const marks = own(p, "fenceMarks");
  if (marks === undefined) return { verdict: n > 0 ? "fail" : "ok", evidence: [`corrupt=${n}`] };
  if (!isRec(marks)) return MALFORMED;
  const used = own(marks, "usedBytes");
  const max = own(marks, "maxBytes");
  if (!isNonNegInt(used) || !isNonNegInt(max) || max === 0) return MALFORMED;
  const percent = Math.floor((used * 100) / max);
  const nearLimit = percent >= FENCE_MARKS_WARN_PERCENT;
  return {
    verdict: n > 0 || nearLimit ? "fail" : "ok",
    evidence: [
      `corrupt=${n}`,
      ...(nearLimit ? ["check=fence-marks-near-limit"] : []),
      `fenceMarksPercent=${percent}`,
    ],
  };
}

function inv10(p: unknown, t: Thresholds, nowIso: string): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  let phantoms = 0;
  let unknown = 0;
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const runId = own(raw, "runId");
    const state = own(raw, "state");
    const hasPlacement = own(raw, "hasPlacement");
    const entered = own(raw, "enteredAtIso");
    const existence = own(raw, "existence");
    if (typeof runId !== "string" || typeof state !== "string" || typeof hasPlacement !== "boolean") {
      return MALFORMED;
    }
    if (entered !== undefined && !isZonedIsoDateTime(entered)) return MALFORMED;
    if (existence !== undefined && existence !== "present" && existence !== "absent" && existence !== "unknown") {
      return MALFORMED;
    }
    // A run with no recorded placement needs its state time to be judged at all.
    if (!hasPlacement && entered === undefined) return MALFORMED;
    const verdict = decidePhantomRun({
      state,
      enteredAtIso: entered === undefined ? null : entered,
      nowIso,
      hasPlacement,
      existence: existence === undefined ? null : existence,
      graceMinutes: t.phantomRunGraceMinutes,
      priorUnknowns: 0,
      maxUnknowns: 1,
      // The sentinel reads the store once and keeps no streak, so one absent reading
      // is already a phantom here; the debounce belongs to the conductor pass.
      minAbsents: 1,
    });
    if (verdict === "park") phantoms += 1;
    else if (verdict === "unknown-retry" || verdict === "unknown-attention") unknown += 1;
  }
  const evidence = [
    `phantoms=${phantoms}`,
    `unknown=${unknown}`,
    `active=${p.length}`,
    `grace=${t.phantomRunGraceMinutes}`,
  ];
  // A phantom is a finding even beside unreadable probes; unreadable alone is never ok.
  return { verdict: phantoms > 0 ? "fail" : unknown > 0 ? "unknown" : "ok", evidence };
}

/** Phase names are fixed tokens; anything else in evidence is refused as malformed. */
const PHASE_TOKEN = /^[a-z][a-z-]{0,31}$/;

function inv11(p: unknown, t: Thresholds): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  const rows: { readonly ms: number | null; readonly phase: string | null; readonly calls: number }[] = [];
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const ms = own(raw, "durationMs");
    const phase = own(raw, "slowestPhase");
    const calls = own(raw, "slowestPhaseCalls");
    if (
      !(ms === null || isNonNegFinite(ms)) ||
      !isNonNegInt(calls) ||
      !(phase === null || (typeof phase === "string" && PHASE_TOKEN.test(phase)))
    ) {
      return MALFORMED;
    }
    rows.push({ ms, phase, calls });
  }
  // No timed pass yet: nothing was observed, which is unknown and never ok.
  if (rows.length === 0) {
    return { verdict: "unknown", evidence: ["refusal:no-timed-passes"] };
  }
  const recent = rows.slice(-t.slowPassWindow);
  // A recent pass without timing could be the slow one: the window cannot be judged, never ok.
  if (recent.some((r) => r.ms === null)) {
    return { verdict: "unknown", evidence: [`refusal:untimed-passes=${recent.filter((r) => r.ms === null).length}`] };
  }
  const window = recent as { readonly ms: number; readonly phase: string | null; readonly calls: number }[];
  const sorted = window.map((r) => r.ms).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const medianMs = sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  const p50Seconds = medianMs / 1000;
  let slowest = window[0] as (typeof window)[number];
  for (const row of window) {
    if (row.ms > slowest.ms) slowest = row;
  }
  const maxSeconds = slowest.ms / 1000;
  const overP50 = p50Seconds > t.slowPassP50Seconds;
  const overMax = maxSeconds > t.slowPassMaxSeconds;
  return {
    verdict: overP50 || overMax ? "fail" : "ok",
    evidence: [
      `p50s=${Math.round(p50Seconds)} max=${t.slowPassP50Seconds}`,
      `maxs=${Math.round(maxSeconds)} limit=${t.slowPassMaxSeconds}`,
      `passes=${window.length}`,
      `slowestPhase=${slowest.phase ?? "none"} calls=${slowest.calls}`,
    ],
  };
}

/** Chain roles, seat ids and reason codes are fixed tokens; anything else is refused as malformed. */
const CHAIN_ROLE_TOKEN = /^[a-z][a-z-]{0,31}$/;
const SEAT_ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SEAT_REASONS: readonly string[] = [
  "unknown-seat",
  "unhealthy",
  "no-provider",
  "unreadable",
  "inactive",
  "agent-unsupported",
];

function inv12(p: unknown): Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  const failing: string[] = [];
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const role = own(raw, "role");
    const steps = own(raw, "steps");
    const usable = own(raw, "usable");
    const unavailable = own(raw, "unavailable");
    const inactive = own(raw, "inactive");
    if (
      typeof role !== "string" ||
      !CHAIN_ROLE_TOKEN.test(role) ||
      !isNonNegInt(steps) ||
      !isNonNegInt(usable) ||
      usable > steps ||
      !Array.isArray(unavailable)
    ) {
      return MALFORMED;
    }
    let inactiveCount = 0;
    if (inactive !== undefined) {
      if (!isNonNegInt(inactive)) return MALFORMED;
      inactiveCount = inactive;
    }
    // The counts must agree: every step is usable, deliberately inactive, or named as unavailable.
    if (usable + (unavailable as unknown[]).length + inactiveCount !== steps) return MALFORMED;
    const names: string[] = [];
    for (const entry of unavailable as unknown[]) {
      if (!isRec(entry)) return MALFORMED;
      const seatId = own(entry, "seatId");
      const reason = own(entry, "reason");
      if (
        typeof seatId !== "string" ||
        !SEAT_ID_TOKEN.test(seatId) ||
        typeof reason !== "string" ||
        !SEAT_REASONS.includes(reason)
      ) {
        return MALFORMED;
      }
      names.push(`${seatId}:${reason}`);
    }
    if (names.length > 0 || (steps > 0 && usable === 0)) {
      failing.push(`${role} usable=${usable}/${steps}${usable === 0 ? " error" : ""} ${names.join(",")}`.trim());
    }
  }
  return failing.length === 0
    ? { verdict: "ok", evidence: [`chains=${p.length}`] }
    : { verdict: "fail", evidence: failing };
}

function inv13(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  const state = own(p, "state");
  if (state !== "enabled" && state !== "disabled" && state !== "absent" && state !== "unreadable")
    return MALFORMED;
  // An unreadable reaper section is a reading nobody could take, never a pass and never a finding.
  if (state === "unreadable") return { verdict: "unknown", evidence: ["refusal:malformed-field"] };
  return { verdict: state === "enabled" ? "ok" : "fail", evidence: [`reaper=${state}`] };
}

function inv14(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!isRec(p)) return MALFORMED;
  const activeRuns = own(p, "activeRuns");
  const parked = own(p, "parked");
  const held = own(p, "held");
  const queued = own(p, "queued");
  const last = own(p, "lastActiveRunAtIso");
  if (!isNonNegInt(activeRuns) || !isNonNegInt(parked) || !isNonNegInt(held) || !isNonNegInt(queued)) {
    return MALFORMED;
  }
  if (last !== null && (typeof last !== "string" || !isZonedIsoDateTime(last))) return MALFORMED;
  if (activeRuns > 0) {
    return {
      verdict: "ok",
      evidence: [`activeRuns=${activeRuns}`, `parked=${parked}`, `held=${held}`, `queued=${queued}`],
    };
  }
  if (parked === 0 && held === 0 && queued === 0) {
    return { verdict: "ok", evidence: ["activeRuns=0", "backlog=0"] };
  }
  if (last === null) {
    return {
      verdict: "unknown",
      evidence: [
        "refusal:no-run-journal-timestamp",
        "activeRuns=0",
        `parked=${parked}`,
        `held=${held}`,
        `queued=${queued}`,
      ],
    };
  }
  const idleMinutes = (nowMs - Date.parse(last)) / 60_000;
  if (idleMinutes < 0) return { verdict: "unknown", evidence: ["refusal:future-run-timestamp"] };
  const category =
    parked > 0
      ? "parked-awaiting-rescue"
      : held > 0
        ? "held"
        : queued > 0
          ? "queued-not-dispatched"
          : "unknown";
  if (idleMinutes >= t.activeRunsStallMinutes) {
    return {
      verdict: "fail",
      evidence: [
        "check=active-runs-nonzero-while-backlog",
        `category=${category}`,
        `idleMin=${Math.floor(idleMinutes)}`,
        `threshold=${t.activeRunsStallMinutes}`,
        `parked=${parked}`,
        `held=${held}`,
        `queued=${queued}`,
      ],
    };
  }
  return {
    verdict: "ok",
    evidence: ["activeRuns=0", `idleMin=${Math.floor(idleMinutes)}`, `threshold=${t.activeRunsStallMinutes}`],
  };
}

const FUTURE_RUN: Outcome = {
  verdict: "unknown",
  evidence: ["refusal:future-run-timestamp"],
};

/** A timestamp recorded this far ahead of the pass's clock at most is still accepted. */
const GATE_CLOCK_SLACK_MS = 60_000;

/** Whole minutes of the oldest age, 0 when there is none. */
function oldestWholeMinutes(agesMs: readonly number[]): number {
  return Math.floor(Math.max(0, ...agesMs) / 60_000);
}

/** The age in ms of each entry's own ISO timestamp under `key`, or the refusal that stops the reading. */
function sinceAges(p: unknown, key: string, nowMs: number): { readonly ages: readonly number[] } | Outcome {
  if (!Array.isArray(p)) return MALFORMED;
  const ages: number[] = [];
  let future = false;
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    const since = own(raw, key);
    if (!isZonedIsoDateTime(since)) return MALFORMED;
    const ageMs = nowMs - Date.parse(since);
    if (ageMs < -GATE_CLOCK_SLACK_MS) future = true;
    ages.push(Math.max(0, ageMs));
  }
  return future ? FUTURE_RUN : { ages };
}

function inv15(p: unknown, t: Thresholds, nowMs: number): Outcome {
  const read = sinceAges(p, "sinceIso", nowMs);
  if (!("ages" in read)) return read;
  const limitMs = t.premergePendingMinutes * 60_000;
  const stalled = read.ages.filter((age) => age > limitMs);
  if (stalled.length > 0) {
    return {
      verdict: "fail",
      evidence: [
        "check=premerge-pending-stall",
        `stalled=${stalled.length}`,
        `thresholdMin=${t.premergePendingMinutes}`,
        `oldestMin=${oldestWholeMinutes(stalled)}`,
      ],
    };
  }
  return {
    verdict: "ok",
    evidence: [`premergePending=${read.ages.length}`, `thresholdMin=${t.premergePendingMinutes}`],
  };
}

function inv16(p: unknown, t: Thresholds, nowMs: number): Outcome {
  const read = sinceAges(p, "parkedSinceIso", nowMs);
  if (!("ages" in read)) return read;
  const limitMs = t.parkedRunsMinutes * 60_000;
  const over = read.ages.filter((age) => age > limitMs);
  if (over.length > t.parkedRunsMaxCount) {
    return {
      verdict: "fail",
      evidence: [
        "check=parked-runs-threshold",
        `parked=${over.length}`,
        `maxCount=${t.parkedRunsMaxCount}`,
        `thresholdMin=${t.parkedRunsMinutes}`,
        `oldestMin=${oldestWholeMinutes(over)}`,
      ],
    };
  }
  return {
    verdict: "ok",
    evidence: [
      `parked=${over.length}`,
      `maxCount=${t.parkedRunsMaxCount}`,
      `thresholdMin=${t.parkedRunsMinutes}`,
    ],
  };
}

const DEFAULT_BRANCH_CI_KEYS: readonly string[] = ["baseBranch", "headSha", "state"];
const DEFAULT_BRANCH_CI_STATES: readonly string[] = ["green", "red", "pending"];
const HEX_40 = /^[0-9a-f]{40}$/;

/** INV17: the base branch's required checks. A record of exactly three fields; any other shape is malformed. */
function inv17(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  if (Object.keys(p).some((key) => !DEFAULT_BRANCH_CI_KEYS.includes(key))) return MALFORMED;
  const baseBranch = own(p, "baseBranch");
  const headSha = own(p, "headSha");
  const state = own(p, "state");
  if (
    typeof baseBranch !== "string" ||
    baseBranch === "" ||
    typeof headSha !== "string" ||
    !HEX_40.test(headSha) ||
    typeof state !== "string" ||
    !DEFAULT_BRANCH_CI_STATES.includes(state)
  ) {
    return MALFORMED;
  }
  const head = `head=${headSha.slice(0, 12)}`;
  if (state === "red") {
    return {
      verdict: "fail",
      evidence: ["check=default-branch-required-ci", `branch=${baseBranch}`, head, "state=red"],
    };
  }
  return { verdict: "ok", evidence: [`branch=${baseBranch}`, head, `state=${state}`] };
}

const GATE_REPEAT_KEYS: readonly string[] = ["signature", "runId", "failedAtIso"];
const GATE_SIGNATURE = /^[A-Za-z0-9._:/-]{1,64}$/;
const GATE_RUN_ID_MAX_CHARS = 128;
const GATE_CUT_KEYS: readonly string[] = ["rows", "cut"];

interface GateRepeat {
  readonly signature: string;
  readonly runIds: Set<string>;
  oldestMs: number;
  newestMs: number;
}

function gateRepeatRow(raw: unknown): { readonly signature: string; readonly runId: string; readonly atMs: number } | null {
  if (!isRec(raw) || Object.keys(raw).some((key) => !GATE_REPEAT_KEYS.includes(key))) return null;
  const signature = own(raw, "signature");
  const runId = own(raw, "runId");
  const failedAtIso = own(raw, "failedAtIso");
  if (typeof signature !== "string" || !GATE_SIGNATURE.test(signature)) return null;
  if (typeof runId !== "string" || runId === "" || runId.length > GATE_RUN_ID_MAX_CHARS || printable(runId) !== runId) return null;
  return isZonedIsoDateTime(failedAtIso) ? { signature, runId, atMs: Date.parse(failedAtIso) } : null;
}

/** The rows of a reading and whether it left anything out; `null` for any other shape. */
function gateRepeatReading(p: unknown): { readonly rows: readonly unknown[]; readonly cut: boolean } | null {
  if (Array.isArray(p)) return { rows: p, cut: false };
  if (!isRec(p) || Object.keys(p).some((key) => !GATE_CUT_KEYS.includes(key))) return null;
  const rows = own(p, "rows");
  return Array.isArray(rows) && own(p, "cut") === true ? { rows, cut: true } : null;
}

/**
 * The rows of the window grouped by signature, or the refusal when any row, inside the window or not, is
 * malformed or dated past the clock slack. A row within the slack counts.
 */
function gateRepeats(rows: readonly unknown[], windowMs: number, nowMs: number): readonly GateRepeat[] | Outcome {
  const groups = new Map<string, GateRepeat>();
  for (const raw of rows) {
    const row = gateRepeatRow(raw);
    if (row === null) return MALFORMED;
    const { signature, runId, atMs } = row;
    if (atMs > nowMs + GATE_CLOCK_SLACK_MS) return { verdict: "unknown", evidence: ["refusal:future-failure-timestamp"] };
    if (atMs < nowMs - windowMs) continue;
    const group = groups.get(signature) ?? { signature, runIds: new Set<string>(), oldestMs: atMs, newestMs: atMs };
    group.runIds.add(runId);
    group.oldestMs = Math.min(group.oldestMs, atMs);
    group.newestMs = Math.max(group.newestMs, atMs);
    groups.set(signature, group);
  }
  return [...groups.values()];
}

/** Most runs first, then the signature in code unit order; signatures are unique. */
function byRunsThenSignature(a: GateRepeat, b: GateRepeat): number {
  return b.runIds.size - a.runIds.size || (a.signature < b.signature ? -1 : 1);
}

function gateRepeatEntry(group: GateRepeat): string {
  const oldest = new Date(group.oldestMs).toISOString();
  const newest = new Date(group.newestMs).toISOString();
  return `sig=${group.signature} runs=${group.runIds.size} oldest=${oldest} newest=${newest}`;
}

/** INV18: one failure signature in at least the minimum number of different runs inside the window. */
function inv18(p: unknown, t: Thresholds, nowMs: number): Outcome {
  const reading = gateRepeatReading(p);
  if (reading === null) return MALFORMED;
  const groups = gateRepeats(reading.rows, t.gateRepeatWindowMinutes * 60_000, nowMs);
  if ("verdict" in groups) return groups;
  const failing = groups.filter((group) => group.runIds.size >= t.gateRepeatMinRuns).sort(byRunsThenSignature);
  if (failing.length === 0) {
    // What was left out could hold the failing signature, so a cut reading is never `ok`.
    if (reading.cut) return { verdict: "unknown", evidence: ["refusal:incomplete-data"] };
    return {
      verdict: "ok",
      evidence: [`signatures=${groups.length}`, `minRuns=${t.gateRepeatMinRuns}`, `windowMin=${t.gateRepeatWindowMinutes}`],
    };
  }
  const entries = failing.slice(0, INVARIANT_EVIDENCE_MAX_ITEMS).map(gateRepeatEntry);
  // `bound` keeps eight entries, so above that the count takes the first one.
  const evidence =
    failing.length > INVARIANT_EVIDENCE_MAX_ITEMS
      ? [`failingSignatures=${failing.length}`, ...entries.slice(0, INVARIANT_EVIDENCE_MAX_ITEMS - 1)]
      : entries;
  return { verdict: "fail", evidence };
}

/** An export may start while a pass is reading, so a last export this far ahead of the pass's clock is no clock error. */
const TELEMETRY_CLOCK_SLACK_MS = 60_000;
const TELEMETRY_EXPORT_KEYS: readonly string[] = ["configured", "pending", "lastExportAtIso"];

/**
 * INV19: spans wait and none was exported for the configured minutes. An installation without telemetry and an
 * empty backlog are both `ok`, each under its own `state=` code, so neither reads as a working export. A last
 * export in the future says nothing about its age and is `unknown`.
 */
function inv19(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!isRec(p) || Object.keys(p).some((key) => !TELEMETRY_EXPORT_KEYS.includes(key))) return MALFORMED;
  const configured = own(p, "configured");
  const pending = own(p, "pending");
  const last = own(p, "lastExportAtIso");
  if (typeof configured !== "boolean" || !isNonNegInt(pending) || (last !== null && !isZonedIsoDateTime(last))) {
    return MALFORMED;
  }
  if (!configured) return { verdict: "ok", evidence: ["state=not-configured"] };
  if (pending === 0) return { verdict: "ok", evidence: ["state=nothing-to-send"] };
  const ageMs = last === null ? Infinity : nowMs - Date.parse(last);
  if (ageMs < -TELEMETRY_CLOCK_SLACK_MS) return { verdict: "unknown", evidence: ["refusal:future-export-timestamp"] };
  const failing = ageMs >= t.telemetryStallMinutes * 60_000;
  return {
    verdict: failing ? "fail" : "ok",
    evidence: [
      `state=${failing ? "failing" : "sending"}`,
      `pending=${pending}`,
      `lastExportMin=${last === null ? "never" : Math.max(0, Math.floor(ageMs / 60_000))}`,
      `thresholdMin=${t.telemetryStallMinutes}`,
    ],
  };
}

const LEGACY_ROOT_CLASS_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const LEGACY_ARMED_KEYS: readonly string[] = ["armed", "checkedRoots", "markerIso", "violations"];
const LEGACY_UNARMED_KEYS: readonly string[] = ["armed", "reason"];
const LEGACY_VIOLATION_KEYS: readonly string[] = ["pathClass", "count", "latestMtimeIso"];
const LEGACY_MAX_ROOTS = 32;
const LEGACY_MAX_VIOLATIONS = 32;
const LEGACY_EVIDENCE_CLASSES = 6;

interface LegacyViolation {
  readonly pathClass: string;
  readonly count: number;
  readonly latestMtimeIso: string;
}

/** True when the own keys are exactly the expected ones: one enumeration, no more. */
function hasExactKeys(keys: readonly string[], expected: readonly string[]): boolean {
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

/** One violation record, or null when it is not exactly the three fields the reading declares. */
function legacyViolation(raw: unknown): LegacyViolation | null {
  if (!isRec(raw)) return null;
  const keys = Object.keys(raw);
  if (!hasExactKeys(keys, LEGACY_VIOLATION_KEYS)) return null;
  const pathClass = own(raw, "pathClass");
  const count = own(raw, "count");
  const latestMtimeIso = own(raw, "latestMtimeIso");
  if (typeof pathClass !== "string" || !LEGACY_ROOT_CLASS_PATTERN.test(pathClass)) return null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return null;
  if (!isZonedIsoDateTime(latestMtimeIso)) return null;
  return { pathClass, count, latestMtimeIso };
}

/**
 * INV21: the writes under a state or config root the installation retired. An unarmed probe means the
 * marker is absent, so the roots are not watched yet: that is unknown, never ok. An armed probe with no
 * violation is ok; one violation of any class fails. A malformed reading is unknown, never ok.
 * The evidence names the classes, the counts and the times only: never a path, never file content.
 */
function inv21(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  const keys = Object.keys(p);
  const armed = own(p, "armed");
  if (typeof armed !== "boolean") return MALFORMED;
  if (armed === false) {
    if (!hasExactKeys(keys, LEGACY_UNARMED_KEYS) || own(p, "reason") !== "marker-absent") return MALFORMED;
    return { verdict: "unknown", evidence: ["state=not-armed"] };
  }
  if (!hasExactKeys(keys, LEGACY_ARMED_KEYS)) return MALFORMED;
  return inv21Armed(p);
}

/**
 * The armed reading: the marker time, the number of watched roots and the writes seen under them. Repeated
 * records of one class are combined: their counts add and the newest write time wins.
 */
function inv21Armed(p: Rec): Outcome {
  const markerIso = own(p, "markerIso");
  const checkedRoots = own(p, "checkedRoots");
  const violations = own(p, "violations");
  if (!isZonedIsoDateTime(markerIso)) return MALFORMED;
  if (typeof checkedRoots !== "number" || !Number.isInteger(checkedRoots) || checkedRoots < 1 || checkedRoots > LEGACY_MAX_ROOTS) {
    return MALFORMED;
  }
  if (!Array.isArray(violations) || violations.length > LEGACY_MAX_VIOLATIONS) return MALFORMED;
  const byClass = new Map<string, LegacyViolation>();
  for (const raw of violations as unknown[]) {
    const violation = legacyViolation(raw);
    if (violation === null) return MALFORMED;
    const current = byClass.get(violation.pathClass);
    if (current === undefined) {
      byClass.set(violation.pathClass, violation);
      continue;
    }
    const count = current.count + violation.count;
    if (!Number.isSafeInteger(count)) return MALFORMED;
    const latestMtimeIso =
      Date.parse(violation.latestMtimeIso) > Date.parse(current.latestMtimeIso)
        ? violation.latestMtimeIso
        : current.latestMtimeIso;
    byClass.set(violation.pathClass, { pathClass: violation.pathClass, count, latestMtimeIso });
  }
  const ordered = [...byClass.values()].sort(
    (a, b) => Number(a.pathClass > b.pathClass) - Number(a.pathClass < b.pathClass),
  );
  return {
    verdict: ordered.length > 0 ? "fail" : "ok",
    evidence: [
      `violations=${ordered.length}`,
      ...ordered
        .slice(0, LEGACY_EVIDENCE_CLASSES)
        .map((violation) => `class=${violation.pathClass} count=${violation.count} latest=${violation.latestMtimeIso}`),
    ],
  };
}

const ADVISORY_AGE_ROW_KEYS: readonly string[] = ["state", "openedAtIso", "actingAtIso"];
const ADVISORY_AGE_STATES: readonly string[] = ["open", "acknowledged", "acting", "recovered", "stale"];
const ADVISORY_AGE_MAX_ROWS = 512;

/**
 * INV22: advisories stuck in one state too long. An open advisory counts once it has waited
 * unacknowledged for more than the configured minutes, an acting one once it has acted for more
 * than its own limit without recovering; acknowledged, recovered and stale rows never count.
 * A malformed row makes the whole reading unknown, and any time after now makes the whole reading
 * unknown, never ok and never a failure, whatever the other rows say.
 */
function inv22(p: unknown, t: Thresholds, nowMs: number): Outcome {
  if (!Array.isArray(p) || p.length > ADVISORY_AGE_MAX_ROWS) return MALFORMED;
  let openOverdue = 0;
  let actingOverdue = 0;
  let oldestMs = 0;
  let future = false;
  for (const raw of p as unknown[]) {
    if (!isRec(raw)) return MALFORMED;
    if (Object.keys(raw).some((key) => !ADVISORY_AGE_ROW_KEYS.includes(key))) return MALFORMED;
    const state = own(raw, "state");
    const openedAtIso = own(raw, "openedAtIso");
    const actingAtIso = own(raw, "actingAtIso");
    if (typeof state !== "string" || !ADVISORY_AGE_STATES.includes(state)) return MALFORMED;
    if (!isZonedIsoDateTime(openedAtIso)) return MALFORMED;
    if (actingAtIso !== null && !isZonedIsoDateTime(actingAtIso)) return MALFORMED;
    // An acting row is judged by when it started acting; without that time it cannot be judged at all.
    if (state === "acting" && actingAtIso === null) return MALFORMED;
    const openedMs = Date.parse(openedAtIso);
    if (openedMs > nowMs) future = true;
    const actingMs = actingAtIso === null ? null : Date.parse(actingAtIso);
    if (actingMs !== null && actingMs > nowMs) future = true;
    const openedAgeMs = nowMs - openedMs;
    if (state === "open" && openedAgeMs > t.advisoryOpenUnackedMinutes * 60_000) {
      openOverdue += 1;
      oldestMs = Math.max(oldestMs, openedAgeMs);
    }
    if (state === "acting" && actingMs !== null && nowMs - actingMs > t.advisoryActingMinutes * 60_000) {
      actingOverdue += 1;
      oldestMs = Math.max(oldestMs, nowMs - actingMs);
    }
  }
  if (future) return FUTURE_RUN;
  const overdue = openOverdue + actingOverdue;
  return {
    verdict: overdue > 0 ? "fail" : "ok",
    evidence: [
      `open=${openOverdue}`,
      `acting=${actingOverdue}`,
      `oldestMin=${overdue === 0 ? 0 : Math.floor(oldestMs / 60_000)}`,
      `openLimitMin=${t.advisoryOpenUnackedMinutes}`,
      `actingLimitMin=${t.advisoryActingMinutes}`,
    ],
  };
}

const SCHEDULED_JOBS_EVIDENCE_FINDINGS = 4;

/** INV23: any settled finding fails; with none, a listed host that was not read, by design or not, is unknown and never ok. */
function inv23(p: unknown): Outcome {
  if (!isRec(p)) return MALFORMED;
  const jobs = own(p, "jobs");
  const hostsUnread = own(p, "hostsUnread");
  const hostsNotChecked = own(p, "hostsNotChecked");
  const settling = own(p, "settling");
  const count = own(p, "findingCount");
  const findings = own(p, "findings");
  if (![jobs, hostsUnread, settling, count].every(isNonNegInt) || !Array.isArray(findings) || !Array.isArray(hostsNotChecked)) return MALFORMED;
  if (!hostsNotChecked.every((entry) => typeof entry === "string")) return MALFORMED;
  if (!findings.every((entry) => typeof entry === "string") || findings.length > (count as number)) return MALFORMED;
  if (jobs === 0 || (count !== 0 && findings.length === 0)) return MALFORMED;
  const verdict = hostsUnread === 0 && hostsNotChecked.length === 0 ? "ok" : "unknown";
  return {
    verdict: count === 0 ? verdict : "fail",
    evidence: [
      `findings=${String(count)}`,
      `jobs=${String(jobs)} settling=${String(settling)}`,
      `hostsUnread=${String(hostsUnread)}`,
      `hostsNotChecked=${hostsNotChecked.length} ${hostsNotChecked.join(" ")}`.trimEnd(),
      ...(findings as string[]).slice(0, SCHEDULED_JOBS_EVIDENCE_FINDINGS),
    ],
  };
}

const STRANDED_ROW_KEYS: readonly string[] = ["workOrderId", "code", "sinceIso"];
const STRANDED_CODES: readonly string[] = ["dead-prerequisite", "never-started", "start-refused", "wait-unknown"];
const STRANDED_MAX_ROWS = 64;
const STRANDED_EVIDENCE_ROWS = 6;

interface StrandedRow {
  readonly workOrderId: string;
  readonly code: string;
  readonly sinceMs: number;
}

function strandedRow(raw: unknown): StrandedRow | null {
  if (!isRec(raw) || Object.keys(raw).some((key) => !STRANDED_ROW_KEYS.includes(key))) return null;
  const workOrderId = own(raw, "workOrderId");
  const code = own(raw, "code");
  const sinceIso = own(raw, "sinceIso");
  if (typeof workOrderId !== "string" || !ID_TOKEN_PATTERN.test(workOrderId)) return null;
  if (typeof code !== "string" || !STRANDED_CODES.includes(code)) return null;
  return isZonedIsoDateTime(sinceIso) ? { workOrderId, code, sinceMs: Date.parse(sinceIso) } : null;
}

/** Oldest wait first, then the id in code unit order. */
function byWaitThenId(a: StrandedRow, b: StrandedRow): number {
  return a.sinceMs - b.sinceMs || Number(a.workOrderId > b.workOrderId) - Number(a.workOrderId < b.workOrderId);
}

/**
 * INV24: approved work orders that nothing will start. A dead prerequisite and a refused start count at once; a never-started
 * order counts from the configured minutes of waiting. One unreadable row makes the whole reading unknown.
 * A never-started time up to the clock slack after now is a wait of zero, since the reading is taken after the
 * pass's clock. Further ahead it is never `ok`: it is unknown, unless another row already fails the check.
 * The same holds for a wait that is not known, as a cause of its own (`refusal:wait-unknown`). `conductor=halted`
 * stands beside it only when the halt marker was read as halted: a marker that cannot be read is no halt here.
 */
function inv24(p: unknown, t: Thresholds, nowMs: number, haltMarker: unknown): Outcome {
  if (!Array.isArray(p) || p.length > STRANDED_MAX_ROWS) return MALFORMED;
  const limitMs = t.strandedOrderMinutes * 60_000;
  const counted: StrandedRow[] = [];
  let future = false;
  let waitUnknown = 0;
  for (const raw of p as unknown[]) {
    const row = strandedRow(raw);
    if (row === null) return MALFORMED;
    if (row.code === "wait-unknown") waitUnknown += 1;
    else if (row.code !== "never-started") counted.push(row);
    else if (row.sinceMs > nowMs + GATE_CLOCK_SLACK_MS) future = true;
    else if (nowMs - row.sinceMs >= limitMs) counted.push(row);
  }
  if (future && counted.length === 0) return FUTURE_RUN;
  const unknownCount = waitUnknown > 0 ? [`waitUnknown=${waitUnknown}`] : [];
  if (waitUnknown > 0 && counted.length === 0) {
    const halted = isRec(haltMarker) && own(haltMarker, "state") === "halted";
    return { verdict: "unknown", evidence: ["refusal:wait-unknown", ...unknownCount, ...(halted ? ["conductor=halted"] : [])] };
  }
  counted.sort(byWaitThenId);
  return {
    verdict: counted.length > 0 ? "fail" : "ok",
    evidence: [
      `stranded=${counted.length}`,
      `thresholdMin=${t.strandedOrderMinutes}`,
      ...unknownCount,
      ...counted.slice(0, STRANDED_EVIDENCE_ROWS).map((row) => `${row.workOrderId}=${row.code}`),
    ],
  };
}

/** INV25: the reviewer-silence summary of one reviewer seat, exactly these four fields. */
const REVIEWER_SILENCE_ROW_KEYS: readonly string[] = ["seat", "noAnswer", "spanMinutes", "runs"];
/** One review window holds far fewer reviewer seats than this; the cap is a hostile-input bound. */
const REVIEWER_SILENCE_MAX_ROWS = 256;
const REVIEWER_SILENCE_MAX_SEAT_LENGTH = 256;

interface ReviewerSilenceRow {
  readonly seat: string;
  readonly noAnswer: number;
  readonly spanMinutes: number;
  readonly runs: number;
}

function reviewerSilenceRow(raw: unknown): ReviewerSilenceRow | null {
  if (!isRec(raw) || Object.keys(raw).some((key) => !REVIEWER_SILENCE_ROW_KEYS.includes(key))) {
    return null;
  }
  const seat = own(raw, "seat");
  const noAnswer = own(raw, "noAnswer");
  const spanMinutes = own(raw, "spanMinutes");
  const runs = own(raw, "runs");
  if (typeof seat !== "string" || seat.trim() === "" || seat.length > REVIEWER_SILENCE_MAX_SEAT_LENGTH) {
    return null;
  }
  if (!isNonNegSafeInt(noAnswer) || !isNonNegSafeInt(spanMinutes) || !isNonNegSafeInt(runs)) {
    return null;
  }
  // The summary of a seat that was never asked (noAnswer 0) carries nothing, and a streak
  // shorter than two attempts has no span to measure. Any unanswered attempt belongs to at
  // least one run, and a streak cannot touch more runs than attempts.
  if (noAnswer === 0 && (runs !== 0 || spanMinutes !== 0)) return null;
  if (noAnswer > 0 && (runs < 1 || runs > noAnswer)) return null;
  if (noAnswer < 2 && spanMinutes !== 0) return null;
  return { seat, noAnswer, spanMinutes, runs };
}

/**
 * INV25: reviewer silence on the review stage. A seat is silent when its trailing unanswered
 * streak reaches the configured attempt, span and run thresholds together. One malformed row
 * makes the whole reading unknown. The evidence is counts only: seat ids and run ids are
 * never echoed.
 */
function inv25(p: unknown): Outcome {
  if (!Array.isArray(p) || p.length > REVIEWER_SILENCE_MAX_ROWS) return MALFORMED;
  let silent = 0;
  for (const raw of p as unknown[]) {
    const row = reviewerSilenceRow(raw);
    if (row === null) return MALFORMED;
    if (isReviewerSeatSilent(row)) silent += 1;
  }
  const thresholdLines = [
    `minNoAnswer=${REVIEWER_SILENCE_THRESHOLDS.minNoAnswer}`,
    `minSpanMin=${REVIEWER_SILENCE_THRESHOLDS.minSpanMinutes}`,
    `minRuns=${REVIEWER_SILENCE_THRESHOLDS.minRuns}`,
  ];
  const countLines = [`silentSeats=${silent}`, `seats=${p.length}`];
  const evidence = silent > 0 ? ["check=reviewer-silence", ...countLines] : countLines;
  return { verdict: silent > 0 ? "fail" : "ok", evidence: [...evidence, ...thresholdLines] };
}

function readThresholds(raw: unknown): Thresholds | null {
  if (raw === undefined) return DEFAULT_INVARIANT_THRESHOLDS;
  if (!isRec(raw)) return null;
  const pick = (key: keyof Thresholds): unknown =>
    Object.hasOwn(raw, key) ? raw[key] : undefined;
  const int = (v: unknown, d: number, min: number, max: number): number | null =>
    v === undefined
      ? d
      : typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
        ? v
        : null;
  const fin = (v: unknown, d: number, max: number): number | null =>
    v === undefined
      ? d
      : typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max
        ? v
        : null;

  const gatingStallMinutes = int(pick("gatingStallMinutes"), 30, 1, 1440);
  const gatingStallMinCount = int(pick("gatingStallMinCount"), 5, 1, 1000);
  const worktreeMargin = int(pick("worktreeMargin"), 2, 0, 1000);
  const creditMinUsd = fin(pick("creditMinUsd"), 5, 1_000_000);
  const seatErrorRateMax = fin(pick("seatErrorRateMax"), 0.25, 1);
  if (
    gatingStallMinutes === null ||
    gatingStallMinCount === null ||
    worktreeMargin === null ||
    creditMinUsd === null ||
    seatErrorRateMax === null
  ) {
    return null;
  }
  const disk = pick("minFreeDiskGiB");
  const minFreeDiskGiB: Record<string, number> = {};
  if (disk !== undefined) {
    if (!isRec(disk)) return null;
    for (const key of Object.keys(disk)) {
      const v = disk[key];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1_000_000) return null;
      Object.defineProperty(minFreeDiskGiB, key, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const leaseLapse = int(pick("driverLeaseLapseMinutes"), 15, 1, 1440);
  const seatMinSample = int(pick("seatMinSample"), 10, 1, 1000);
  const missingJobGrace = int(pick("missingJobGraceMinutes"), 2, 0, 60);
  const slotWaitMaxMinutes = int(pick("slotWaitMaxMinutes"), 60, 1, 1440);
  const phantomGrace = int(
    pick("phantomRunGraceMinutes"),
    PHANTOM_GRACE_MINUTES_DEFAULT,
    PHANTOM_GRACE_MINUTES_BOUNDS.min,
    PHANTOM_GRACE_MINUTES_BOUNDS.max,
  );
  const slowPassP50Seconds = int(pick("slowPassP50Seconds"), 120, 1, 86_400);
  const slowPassMaxSeconds = int(pick("slowPassMaxSeconds"), 900, 1, 86_400);
  const slowPassWindow = int(pick("slowPassWindow"), 10, 1, 32);
  const activeRunsStallMinutes = int(pick("activeRunsStallMinutes"), 60, 1, 10_080);
  const premergePendingMinutes = int(pick("premergePendingMinutes"), 30, 1, 10_080);
  const parkedRunsMaxCount = int(pick("parkedRunsMaxCount"), 3, 0, 255);
  const parkedRunsMinutes = int(pick("parkedRunsMinutes"), 30, 1, 10_080);
  const telemetryStallMinutes = int(pick("telemetryStallMinutes"), 60, 1, 10_080);
  const gateRepeatMinRuns = int(pick("gateRepeatMinRuns"), 3, 1, 64);
  const gateRepeatWindowMinutes = int(pick("gateRepeatWindowMinutes"), 60, 1, 60);
  const strandedOrderMinutes = int(pick("strandedOrderMinutes"), 60, 1, 10_080);
  const advisoryOpenUnackedMinutes = int(pick("advisoryOpenUnackedMinutes"), 120, 1, 10_080);
  const advisoryActingMinutes = int(pick("advisoryActingMinutes"), 1440, 1, 43_200);
  if (
    strandedOrderMinutes === null ||
    advisoryOpenUnackedMinutes === null ||
    advisoryActingMinutes === null ||
    gateRepeatMinRuns === null ||
    gateRepeatWindowMinutes === null ||
    leaseLapse === null ||
    seatMinSample === null ||
    missingJobGrace === null ||
    slotWaitMaxMinutes === null ||
    phantomGrace === null ||
    slowPassP50Seconds === null ||
    slowPassMaxSeconds === null ||
    slowPassWindow === null ||
    activeRunsStallMinutes === null ||
    premergePendingMinutes === null ||
    parkedRunsMaxCount === null ||
    parkedRunsMinutes === null ||
    telemetryStallMinutes === null
  ) {
    return null;
  }
  const win = pick("driverRestartWindow");
  let windowMinutes = 60;
  let maxRestarts = 3;
  if (win !== undefined) {
    if (!isRec(win)) return null;
    const wm = own(win, "windowMinutes");
    const mr = own(win, "maxRestarts");
    const wmv =
      wm === undefined
        ? 60
        : typeof wm === "number" && Number.isFinite(wm) && wm > 0 && wm <= 1440
          ? wm
          : null;
    const mrv = mr === undefined ? 3 : isNonNegInt(mr) && mr <= 1000 ? mr : null;
    if (wmv === null || mrv === null) return null;
    windowMinutes = wmv;
    maxRestarts = mrv;
  }
  return {
    gatingStallMinutes,
    gatingStallMinCount,
    worktreeMargin,
    minFreeDiskGiB,
    creditMinUsd,
    seatErrorRateMax,
    driverRestartWindow: { windowMinutes, maxRestarts },
    driverLeaseLapseMinutes: leaseLapse,
    seatMinSample,
    missingJobGraceMinutes: missingJobGrace,
    slotWaitMaxMinutes,
    phantomRunGraceMinutes: phantomGrace,
    slowPassP50Seconds,
    slowPassMaxSeconds,
    slowPassWindow,
    activeRunsStallMinutes,
    premergePendingMinutes,
    parkedRunsMaxCount,
    parkedRunsMinutes,
    telemetryStallMinutes,
    gateRepeatMinRuns,
    gateRepeatWindowMinutes,
    strandedOrderMinutes,
    advisoryOpenUnackedMinutes,
    advisoryActingMinutes,
  };
}

/**
 * Evaluates every check in `INVARIANT_IDS`. Never throws; always returns one result per check, in order.
 * `thresholds` may omit any key (defaults apply); a present-but-invalid value
 * makes every result `unknown`.
 */
export function evaluateInvariants(
  snapshot: InvariantSnapshot,
  thresholds: Partial<InvariantThresholds> | undefined,
  nowIso: string,
  isProxy: IsProxy = () => false,
): readonly InvariantResult[] {
  try {
    if (!isZonedIsoDateTime(nowIso)) return allUnknown("invalid-clock", "");
    const nowMs = Date.parse(nowIso);

    // A null or undefined snapshot is an invalid snapshot, not hostile input: there is nothing to walk.
    if (snapshot === undefined || snapshot === null) return allUnknown("invalid-snapshot", nowIso);
    const snap = snapshotPlainData(snapshot, isProxy, LIMITS);
    if (!snap.ok) return allUnknown("hostile-input", nowIso);
    const tsnap = snapshotPlainData(
      thresholds === undefined ? null : thresholds,
      isProxy,
      LIMITS,
    );
    if (!tsnap.ok) return allUnknown("hostile-input", nowIso);

    if (!isRec(snap.value)) return allUnknown("invalid-snapshot", nowIso);
    const t = readThresholds(tsnap.value === null ? undefined : tsnap.value);
    if (t === null) return allUnknown("invalid-thresholds", nowIso);
    const s = snap.value;

    return INVARIANT_IDS.map((id): InvariantResult => {
      const probe = own(s, PROBE_KEYS[id]);
      let outcome: Outcome;
      if (probe === undefined) {
        outcome = {
          verdict: "unknown",
          evidence: ["refusal:invalid-snapshot"],
        };
      } else if (probe === null) {
        outcome = {
          verdict: "unknown",
          evidence: ["refusal:malformed-field"],
        };
      } else if (isRec(probe) && own(probe, "unavailable") === true) {
        outcome = UNAVAILABLE;
      } else {
        switch (id) {
          case "INV1":
            outcome = inv1(probe, t, nowMs);
            break;
          case "INV2":
            outcome = inv2(probe, t);
            break;
          case "INV3":
            outcome = inv3(probe, t);
            break;
          case "INV4":
            outcome = inv4(probe, t);
            break;
          case "INV5":
            outcome = inv5(probe, t);
            break;
          case "INV6":
            outcome = inv6(probe, t, nowMs);
            break;
          case "INV7":
            outcome = inv7(probe, t, nowMs);
            break;
          case "INV8":
            outcome = inv8(probe);
            break;
          case "INV9":
            outcome = inv9(probe);
            break;
          case "INV10":
            outcome = inv10(probe, t, nowIso);
            break;
          case "INV11":
            outcome = inv11(probe, t);
            break;
          case "INV12":
            outcome = inv12(probe);
            break;
          case "INV13":
            outcome = inv13(probe);
            break;
          case "INV14":
            outcome = inv14(probe, t, nowMs);
            break;
          case "INV15":
            outcome = inv15(probe, t, nowMs);
            break;
          case "INV16":
            outcome = inv16(probe, t, nowMs);
            break;
          case "INV17":
            outcome = inv17(probe);
            break;
          case "INV18":
            outcome = inv18(probe, t, nowMs);
            break;
          case "INV19":
            outcome = inv19(probe, t, nowMs);
            break;
          case "INV21":
            outcome = inv21(probe);
            break;
          case "INV22":
            outcome = inv22(probe, t, nowMs);
            break;
          case "INV23":
            outcome = inv23(probe);
            break;
          case "INV24":
            outcome = inv24(probe, t, nowMs, own(s, "haltMarker"));
            break;
          case "INV25":
            outcome = inv25(probe);
            break;
        }
      }
      return {
        id,
        verdict: outcome.verdict,
        evidence: bound(outcome.evidence),
        observedAt: nowIso,
      };
    });
  } catch {
    return allUnknown(
      "hostile-input",
      isZonedIsoDateTime(nowIso) ? nowIso : "",
    );
  }
}
