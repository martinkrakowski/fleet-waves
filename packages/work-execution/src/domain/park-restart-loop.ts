/**
 * ADV8 — park-and-restart-loop advisory (Grok B5). Counts runs with
 * `parkCount >= 3` that were stopped and restarted at `round === 0` (short
 * parks never reach INV16) and, when triggered, records the fixed action
 * `DA-hold-redispatch`. Pure: no port, no I/O, no clock read, never throws,
 * never echoes a rejected value. Untrusted input is read once through
 * `snapshotPlainData`; every later read uses the snapshot.
 *
 * Cost bound: `O(min(N, maxNodes))` — the snapshot enforces
 * `PARK_RESTART_LOOP_LIMITS` during traversal, followed by one linear pass
 * over at most 512 run entries.
 */

import { snapshotPlainData } from "@fleet/shared";
import type { IsProxy, PlainDataLimits } from "@fleet/shared";
import { isZonedIsoDateTime } from "./conductor-halt.js";

export const ADV8_ID = "ADV8" as const;
export const ADV8_SUGGESTED_ACTION = "DA-hold-redispatch" as const;
export const DEFAULT_PARK_RESTART_MIN_PARKS = 3;
export const DEFAULT_PARK_RESTART_MIN_RUNS = 1;

export const PARK_RESTART_LOOP_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 512,
  maxNodes: 2048,
  maxStringLength: 256,
});

export interface ParkRestartLoopRunFact {
  readonly runId: string;
  readonly round: number;
  readonly parkCount: number;
  readonly stoppedAndRestarted: boolean;
}

export interface ParkRestartLoopThresholds {
  readonly minParkCount: number;
  readonly minQualifyingRuns: number;
}

export type ParkRestartLoopRefusalReason =
  | "invalid-clock"
  | "invalid-thresholds"
  | "invalid-input"
  | "probe-unavailable"
  | "malformed-field"
  | "hostile-input";

export interface ParkRestartLoopResult {
  readonly id: typeof ADV8_ID;
  readonly verdict: "ok" | "fail" | "unknown";
  readonly count: number;
  readonly qualifyingRunIds: readonly string[];
  readonly suggestedAction: typeof ADV8_SUGGESTED_ACTION | "none";
  readonly reason?: ParkRestartLoopRefusalReason;
  readonly evidence: readonly string[];
  readonly observedAt: string;
}

const EVIDENCE_MAX_ITEMS = 8;
const EVIDENCE_MAX_CHARS = 200;

const POLLUTING_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

const ROOT_KEYS: readonly string[] = ["runs"];
const RUN_KEYS: readonly string[] = ["runId", "round", "parkCount", "stoppedAndRestarted"];

const THRESHOLD_KEYS: readonly string[] = ["minParkCount", "minQualifyingRuns"];
const MAX_THRESHOLD = 1000;

type Rec = Readonly<Record<string, unknown>>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Rec, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Replaces control characters (code below 0x20, or 0x7f) with `?` so evidence is one printable line. */
function printable(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? "?" : char;
  }
  return out;
}

function bound(evidence: readonly string[]): readonly string[] {
  return evidence
    .slice(0, EVIDENCE_MAX_ITEMS)
    .map((entry) => printable(entry).slice(0, EVIDENCE_MAX_CHARS));
}

function refusal(
  reason: ParkRestartLoopRefusalReason,
  observedAt: string,
  nowIso: string,
): ParkRestartLoopResult {
  return {
    id: ADV8_ID,
    verdict: "unknown",
    count: 0,
    qualifyingRunIds: [],
    suggestedAction: "none",
    reason,
    evidence: bound([`refusal:${reason}`]),
    observedAt: nowIso === "" ? "" : observedAt,
  };
}

function readThreshold(
  thresholds: Rec,
  key: string,
  fallback: number,
): number | null {
  const raw = own(thresholds, key);
  // An absent key keeps its default; a present-but-invalid key refuses.
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_THRESHOLD) {
    return null;
  }
  return raw;
}

function readThresholds(value: unknown): ParkRestartLoopThresholds | null {
  if (!isRec(value)) return null;
  for (const key of Object.keys(value)) {
    if (!THRESHOLD_KEYS.includes(key)) return null;
  }
  const minParkCount = readThreshold(value, "minParkCount", DEFAULT_PARK_RESTART_MIN_PARKS);
  if (minParkCount === null) return null;
  const minQualifyingRuns = readThreshold(value, "minQualifyingRuns", DEFAULT_PARK_RESTART_MIN_RUNS);
  if (minQualifyingRuns === null) return null;
  return { minParkCount, minQualifyingRuns };
}

function readRun(value: unknown): ParkRestartLoopRunFact | null {
  if (!isRec(value)) return null;
  for (const key of Object.keys(value)) {
    if (!RUN_KEYS.includes(key)) return null;
  }
  const runId = own(value, "runId");
  if (typeof runId !== "string" || runId.length === 0) return null;
  const round = own(value, "round");
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0) return null;
  const parkCount = own(value, "parkCount");
  if (typeof parkCount !== "number" || !Number.isSafeInteger(parkCount) || parkCount < 0) {
    return null;
  }
  const stoppedAndRestarted = own(value, "stoppedAndRestarted");
  if (typeof stoppedAndRestarted !== "boolean") return null;
  return { runId, round, parkCount, stoppedAndRestarted };
}

const HOSTILE_SNAPSHOT_REASONS: readonly string[] = [
  "proxy",
  "accessor",
  "sparse-array",
  "symbol-key",
  "not-enumerable",
  "cycle",
  "detector-threw",
  // Our limits are frozen constants, so `invalid-limits` can only mean the
  // detector threw while `snapshotPlainData` vetted them — a hostile detector.
  "invalid-limits",
  "hostile",
];

/** Maps a `snapshotPlainData` refusal to the ADV8 refusal family: hostile
 * runtime values are `hostile-input`; exhausted budgets and non-record shapes
 * are `invalid-input` (per the refusals table). */
function refusalForSnapshot(
  snapshot: { ok: true; value: unknown } | { ok: false; reason: string },
  nowIso: string,
  observedAt: string,
): { ok: true; value: unknown } | { ok: false; result: ParkRestartLoopResult } {
  if (snapshot.ok) return snapshot;
  return {
    ok: false,
    result: HOSTILE_SNAPSHOT_REASONS.includes(snapshot.reason)
      ? refusal("hostile-input", observedAt, nowIso)
      : refusal("invalid-input", observedAt, nowIso),
  };
}

function hasPollutingKeys(record: Rec): boolean {
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.includes(key)) return true;
  }
  return false;
}

/**
 * Counts runs with `round === 0 && parkCount >= minParkCount &&
 * stoppedAndRestarted === true`; fails with `DA-hold-redispatch` when at
 * least `minQualifyingRuns` qualify. Never throws, never mutates state.
 */
export function evaluateParkRestartLoop(
  input: unknown,
  thresholds: Partial<ParkRestartLoopThresholds> | undefined,
  nowIso: string,
  isProxy: IsProxy,
): ParkRestartLoopResult {
  try {
    const observedAt = isZonedIsoDateTime(nowIso) ? nowIso : "";
    if (!isZonedIsoDateTime(nowIso)) return refusal("invalid-clock", "", nowIso);
    // `isProxy` is required and never defaulted: a default "not a Proxy"
    // detector would let a hostile Proxy run its traps during the snapshot.
    if (typeof isProxy !== "function") return refusal("hostile-input", observedAt, nowIso);

    // A null or undefined input is an invalid input, not hostile: nothing to walk.
    if (input === undefined || input === null) return refusal("invalid-input", observedAt, nowIso);

    const snap = snapshotPlainData(input, isProxy, PARK_RESTART_LOOP_LIMITS);
    const inputSnapshot = refusalForSnapshot(snap, nowIso, observedAt);
    if (!inputSnapshot.ok) return inputSnapshot.result;
    const root = inputSnapshot.value;

    // Only an absent (`undefined`) thresholds argument means defaults; an
    // explicit `null` or any other non-record is `invalid-thresholds`.
    let t: ParkRestartLoopThresholds | null = {
      minParkCount: DEFAULT_PARK_RESTART_MIN_PARKS,
      minQualifyingRuns: DEFAULT_PARK_RESTART_MIN_RUNS,
    };
    if (thresholds !== undefined) {
      const tsnap = snapshotPlainData(thresholds, isProxy, PARK_RESTART_LOOP_LIMITS);
      const thresholdSnapshot = refusalForSnapshot(tsnap, nowIso, observedAt);
      if (!thresholdSnapshot.ok) return thresholdSnapshot.result;
      t = readThresholds(thresholdSnapshot.value);
    }
    if (t === null) return refusal("invalid-thresholds", observedAt, nowIso);

    if (!isRec(root)) return refusal("invalid-input", observedAt, nowIso);
    if (hasPollutingKeys(root)) {
      return refusal("hostile-input", observedAt, nowIso);
    }
    const rootKeys = Object.keys(root);
    // `{ unavailable: true, reason?: string }` is an unavailable upstream probe.
    if (
      own(root, "unavailable") === true &&
      rootKeys.every((key) => key === "unavailable" || key === "reason")
    ) {
      return refusal("probe-unavailable", observedAt, nowIso);
    }
    for (const key of rootKeys) {
      if (!ROOT_KEYS.includes(key)) {
        return refusal("invalid-input", observedAt, nowIso);
      }
    }
    const runs = own(root, "runs");
    if (runs === undefined) return refusal("invalid-input", observedAt, nowIso);
    if (!Array.isArray(runs)) return refusal("malformed-field", observedAt, nowIso);
    if (runs.length > PARK_RESTART_LOOP_LIMITS.maxArrayLength) {
      return refusal("invalid-input", observedAt, nowIso);
    }

    const qualifyingRunIds: string[] = [];
    for (const entry of runs) {
      if (!isRec(entry)) {
        return refusal("malformed-field", observedAt, nowIso);
      }
      if (hasPollutingKeys(entry)) {
        return refusal("hostile-input", observedAt, nowIso);
      }
      for (const key of Object.keys(entry)) {
        if (!RUN_KEYS.includes(key)) {
          return refusal("malformed-field", observedAt, nowIso);
        }
      }
      const run = readRun(entry);
      if (run === null) return refusal("malformed-field", observedAt, nowIso);
      if (
        run.round === 0 &&
        run.parkCount >= t.minParkCount &&
        run.stoppedAndRestarted === true
      ) {
        qualifyingRunIds.push(run.runId);
      }
    }

    const count = qualifyingRunIds.length;
    if (count >= t.minQualifyingRuns) {
      return {
        id: ADV8_ID,
        verdict: "fail",
        count,
        qualifyingRunIds: Object.freeze(qualifyingRunIds.slice(0, EVIDENCE_MAX_ITEMS)),
        suggestedAction: ADV8_SUGGESTED_ACTION,
        evidence: bound([
          `park-restart-loop: ${count} run(s) stopped and restarted at round 0 with parkCount >= ${t.minParkCount}`,
          ...qualifyingRunIds.slice(0, EVIDENCE_MAX_ITEMS - 1).map((id) => `qualifying:${id}`),
        ]),
        observedAt,
      };
    }
    return {
      id: ADV8_ID,
      verdict: "ok",
      count,
      qualifyingRunIds: Object.freeze(qualifyingRunIds.slice(0, EVIDENCE_MAX_ITEMS)),
      suggestedAction: "none",
      evidence: bound([
        `park-restart-loop: ${count} qualifying run(s)`,
      ]),
      observedAt,
    };
  } catch {
    return refusal(
      "hostile-input",
      isZonedIsoDateTime(nowIso) ? nowIso : "",
      nowIso,
    );
  }
}
