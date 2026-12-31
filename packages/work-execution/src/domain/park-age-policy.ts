/**
 * PARK-POLICY-1: the parked-run age attention policy. From one untrusted list of parked runs it
 * recommends, for each run parked for at least `maxParkedHours` (default 4), what an operator could
 * do next: `resume`, `close` or `inspect-owner`. A recommendation is a suggestion only; nothing here
 * resumes, closes or notifies. It does not replace the count check of `inv16`.
 *
 * Pure: no I/O, no clock (the caller supplies `nowIso`), no logging, never throws.
 *
 * Hostile input: the input is read ONCE through `snapshotPlainData` with fixed limits, and only that
 * frozen copy is interpreted. Every refusal is a typed `{ ok: false, reason }` with a fixed code; the
 * result never carries input text, a path or a refusal path.
 *
 * Cost bound: one snapshot (at most 2048 nodes; a `runs` array over 256 is refused from its length
 * before any element is read), one forward pass over at most 256 runs, and one sort of at most 256
 * recommendations. Nothing recurses over the input.
 */

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataRefusalReason } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { LANE_RUN_ID_PATTERN, LANE_RUN_PARK_REASONS } from './lane-run-records.js';
import type { LaneRunParkReason } from './lane-run-records.js';
import { parseParkLabel } from './park-label.js';
import type { ParkLabelView } from './park-label.js';
import { PARK_FINDINGS_MAX_COUNT } from './park-findings-view.js';

export const PARK_AGE_DEFAULT_MAX_HOURS = 4;
export const PARK_AGE_MIN_HOURS = 1;
/** Seven days, the same cap as `PARK_RELEASE_MAX_GRACE_MINUTES` (10080 minutes). */
export const PARK_AGE_MAX_HOURS = 168;
export const PARK_AGE_MAX_RUNS = 256;

/** `maxNodes` covers the envelope plus 256 runs of five primitive fields (1540 nodes). */
export const PARK_AGE_DATA_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: 256,
  maxNodes: 2048,
  maxStringLength: 64,
});

export type ParkAgeAction = 'resume' | 'close' | 'inspect-owner';

export interface ParkAgeRecommendation {
  readonly runId: string;
  readonly suggestedAction: ParkAgeAction;
  readonly reason: LaneRunParkReason;
  readonly label: ParkLabelView;
  /** Whole minutes the run has been parked. */
  readonly ageMinutes: number;
  readonly blockerCount: number;
}

export type ParkAgePolicyRefusal = 'invalid-input' | 'hostile-input' | 'invalid-clock' | 'invalid-limit' | 'malformed-run';

export type ParkAgePolicyResult =
  | { readonly ok: true; readonly recommendations: readonly ParkAgeRecommendation[] }
  | { readonly ok: false; readonly reason: ParkAgePolicyRefusal };

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['nowIso', 'runs', 'maxParkedHours']);
const RUN_KEYS: ReadonlySet<string> = new Set(['runId', 'parkedAtIso', 'reason', 'label', 'blockerCount']);
const RESUME_REASONS: ReadonlySet<string> = new Set([
  'gate-infrastructure', 'base-refresh-needed', 'review-seat-unavailable', 'branch-behind',
]);
const CLOSE_REASONS: ReadonlySet<string> = new Set(['fix-no-progress', 'intent-key-spent', 'seat-plan-exhausted']);
const MS_PER_MINUTE = 60_000;

const HOSTILE = { ok: false, reason: 'hostile-input' } as const;
const INVALID_INPUT = { ok: false, reason: 'invalid-input' } as const;
const INVALID_CLOCK = { ok: false, reason: 'invalid-clock' } as const;
const INVALID_LIMIT = { ok: false, reason: 'invalid-limit' } as const;
const MALFORMED_RUN = { ok: false, reason: 'malformed-run' } as const;

const HOSTILE_SNAPSHOT_REASONS: ReadonlySet<PlainDataRefusalReason> = new Set<PlainDataRefusalReason>([
  'proxy', 'accessor', 'hostile', 'detector-threw', 'sparse-array',
]);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own keys are unique, so at least `minimum` keys that are all allowed means no foreign key. */
function hasOnlyKeys(record: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>, minimum: number): boolean {
  const keys = Object.keys(record);
  return keys.length >= minimum && keys.every((key) => allowed.has(key));
}

function actionFor(label: ParkLabelView, reason: LaneRunParkReason): ParkAgeAction {
  switch (label) {
    case 'false-positive':
      return 'resume';
    case 'no-op':
      return 'close';
    case 'true-blocker':
    case 'valid-unfixed':
    case 'stale-base':
    case 'git-folder-changed':
      return 'inspect-owner';
    default:
      if (RESUME_REASONS.has(reason)) {
        return 'resume';
      }
      return CLOSE_REASONS.has(reason) ? 'close' : 'inspect-owner';
  }
}

function compareRecommendations(a: ParkAgeRecommendation, b: ParkAgeRecommendation): number {
  if (a.ageMinutes !== b.ageMinutes) {
    return a.ageMinutes > b.ageMinutes ? -1 : 1;
  }
  if (a.runId === b.runId) {
    return 0;
  }
  return a.runId < b.runId ? -1 : 1;
}

function evaluateSnapshot(value: unknown): ParkAgePolicyResult {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ENVELOPE_KEYS, 1)) {
    return INVALID_INPUT;
  }
  const nowIso = value['nowIso'];
  if (!isZonedIsoDateTime(nowIso)) {
    return INVALID_CLOCK;
  }
  const nowMs = Date.parse(nowIso);
  let maxParkedHours = PARK_AGE_DEFAULT_MAX_HOURS;
  if (Object.hasOwn(value, 'maxParkedHours')) {
    const limit = value['maxParkedHours'];
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < PARK_AGE_MIN_HOURS || limit > PARK_AGE_MAX_HOURS) {
      return INVALID_LIMIT;
    }
    maxParkedHours = limit;
  }
  const runs = value['runs'];
  if (!Array.isArray(runs)) {
    return INVALID_INPUT;
  }

  const dueMinutes = maxParkedHours * 60;
  const seen = new Set<string>();
  const recommendations: ParkAgeRecommendation[] = [];
  for (const entry of runs as readonly unknown[]) {
    if (!isPlainRecord(entry) || !hasOnlyKeys(entry, RUN_KEYS, RUN_KEYS.size)) {
      return MALFORMED_RUN;
    }
    const runId = entry['runId'];
    const parkedAtIso = entry['parkedAtIso'];
    const reason = entry['reason'];
    const label = entry['label'];
    const blockerCount = entry['blockerCount'];
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || containsSecretShape(runId) || seen.has(runId)) {
      return MALFORMED_RUN;
    }
    seen.add(runId);
    if (!isZonedIsoDateTime(parkedAtIso)) {
      return MALFORMED_RUN;
    }
    const ageMs = nowMs - Date.parse(parkedAtIso);
    if (!Number.isFinite(ageMs) || ageMs < 0) {
      return MALFORMED_RUN;
    }
    if (typeof reason !== 'string' || !(LANE_RUN_PARK_REASONS as readonly string[]).includes(reason) || containsSecretShape(reason)) {
      return MALFORMED_RUN;
    }
    if (typeof label !== 'string' || (label !== 'unlabelled' && parseParkLabel(label) === null) || containsSecretShape(label)) {
      return MALFORMED_RUN;
    }
    if (typeof blockerCount !== 'number' || !Number.isSafeInteger(blockerCount) || blockerCount < 0 || blockerCount > PARK_FINDINGS_MAX_COUNT) {
      return MALFORMED_RUN;
    }
    const ageMinutes = Math.floor(ageMs / MS_PER_MINUTE);
    if (ageMinutes >= dueMinutes) {
      const parkReason = reason as LaneRunParkReason;
      const parkLabel = label as ParkLabelView;
      recommendations.push({
        runId,
        suggestedAction: actionFor(parkLabel, parkReason),
        reason: parkReason,
        label: parkLabel,
        ageMinutes,
        blockerCount,
      });
    }
  }
  recommendations.sort(compareRecommendations);
  return { ok: true, recommendations };
}

/**
 * Recommend an action for every run parked for at least `maxParkedHours`, oldest first and then by
 * `runId`. `input` is `{ nowIso, runs, maxParkedHours? }`. The refusal checks run in this order:
 * detector, snapshot, envelope keys (an empty object is `invalid-input`), clock, limit, runs list,
 * then every run (one bad or duplicate run refuses the whole call with no partial list).
 */
export function evaluateParkAgePolicy(input: unknown, isProxy: IsProxy): ParkAgePolicyResult {
  if (typeof isProxy !== 'function') {
    return INVALID_INPUT;
  }
  let detectorThrew = false;
  const guardedDetector: IsProxy = (candidate) => {
    try {
      return isProxy(candidate);
    } catch (error) {
      detectorThrew = true;
      throw error;
    }
  };
  try {
    const snap = snapshotPlainData(input, guardedDetector, PARK_AGE_DATA_LIMITS);
    if (detectorThrew) {
      return HOSTILE;
    }
    if (!snap.ok) {
      return HOSTILE_SNAPSHOT_REASONS.has(snap.reason) ? HOSTILE : INVALID_INPUT;
    }
    return evaluateSnapshot(snap.value);
  } catch {
    return HOSTILE;
  }
}
