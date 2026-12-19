/**
 * Pure rate aggregation and ordering-throttle evaluation for work ordering.
 *
 * Cost bound: each public entry point makes one bounded `snapshotPlainData`
 * pass. The snapshot enforces `maxArrayLength`, `maxKeys + 1` through its
 * bounded `for...in` walk, `maxDepth`, `maxNodes`, and `maxStringLength`
 * before walking array elements. The smaller per-record array caps below are
 * checked before element traversal as well. Lane aggregation is
 * `O(L * (A + P) + L log L)` for `L <= 500` lanes, `A <= 500` attempts, and
 * `P <= 32` package terms; pass timing is `O(W log W)` for `W <= 32` records
 * in the selected window; throttle selection is `O(C log C)` for
 * `C <= 500` candidates. Unknown measurements stay `null` and are named in
 * `unknownTerms`; they never become zero.
 */

import {
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataRefusalReason,
} from '@fleet/shared';
import {
  CONDUCTOR_PASS_PHASES,
  medianOf,
  readConductorPassTiming,
  type ConductorPassPhase,
  type ConductorPassTiming,
} from './conductor-pass-timing.js';
import {
  deriveLaneHistory,
  LANE_HISTORY_MAX_ATTEMPTS,
  type LaneHistory,
} from './lane-history.js';
import { laneRunPackageKeys } from './lane-run-packages.js';
import { PLANNED_LANE_TIERS, type PlannedLaneTier } from './lane-plan-records.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many lane histories in one rate aggregation. */
export const MAX_RATE_LANES = 500;

/** At most this many conductor pass timings in one aggregation. */
export const MAX_PASS_TIMING_RECORDS = 64;

/** At most this many recent passes may be selected for aggregation. */
export const MAX_PASS_TIMING_WINDOW = 32;

/** Number of recent passes selected when the caller does not choose a window. */
export const DEFAULT_PASS_TIMING_WINDOW = 10;

/** At most this many ordering candidates may be considered by the throttle. */
export const MAX_THROTTLE_CANDIDATES = 500;

/** At most this many free execution slots may be reported to the throttle. */
export const MAX_FREE_SLOTS = 64;

/** One bounded snapshot covers all three public entry points. */
export const WORK_ORDERING_RATES_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 10,
  maxKeys: 64,
  maxArrayLength: 5_000,
  maxNodes: 200_000,
  maxStringLength: 16_384,
});

/** Bounds for the throttle policy copied from the installation policy. */
export const THROTTLE_POLICY_BOUNDS = Object.freeze({
  slowPassSeconds: Object.freeze({ min: 1, max: 86_400 }),
  gateQueueDepth: Object.freeze({ min: 1, max: 1_000 }),
  maxStartsWhenThrottled: Object.freeze({ min: 1, max: 64 }),
});

export interface OrderingThrottleConfig {
  readonly slowPassSeconds: number;
  readonly gateQueueDepth: number;
  readonly maxStartsWhenThrottled: number;
}

/** The throttle defaults used when an installation omits a policy field. */
export const DEFAULT_ORDERING_THROTTLE_POLICY: OrderingThrottleConfig = Object.freeze({
  slowPassSeconds: 120,
  gateQueueDepth: 5,
  maxStartsWhenThrottled: 1,
});

// --- Refusals and input facts ---------------------------------------------

export type WorkOrderingRatesRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'input-too-large';

export interface WorkOrderingRatesRefusal {
  readonly ok: false;
  readonly reason: WorkOrderingRatesRefusalReason;
  readonly path: string | null;
}

/** One source reading attached to a lane-rate or pass-timing aggregation. */
export interface WorkOrderingRatesSourceReading {
  readonly source: string;
  readonly status: 'read' | 'not-read';
  readonly reason?: string | null;
}

// --- Lane-history rates ----------------------------------------------------

export interface LaneHistoryRateBucket {
  readonly laneCount: number;
  readonly measuredDurationCount: number;
  readonly laneTimeMedianMinutes: number | null;
  readonly fixRoundRate: number | null;
  readonly parkRateKnown: boolean;
  readonly parkRate: number | null;
  readonly medianParkDelayMinutes: number | null;
  readonly expectedMinutes: number | null;
  readonly unknownTerms: readonly string[];
}

export interface LaneHistoryRates {
  readonly ok: true;
  readonly sourcesKnown: boolean;
  readonly byTier: Readonly<Record<PlannedLaneTier, LaneHistoryRateBucket>>;
  readonly byPackage: Readonly<Record<string, LaneHistoryRateBucket>>;
  readonly unknownTerms: readonly string[];
}

export type LaneHistoryRatesResult = LaneHistoryRates | WorkOrderingRatesRefusal;

export interface ExpectedMinutesForUnit {
  readonly expectedMinutes: number | null;
  readonly known: boolean;
  readonly tier: PlannedLaneTier;
  readonly packageKeys: readonly string[];
  readonly unknownTerms: readonly string[];
}

// --- Pass timings ----------------------------------------------------------

export interface PassTimingAggregation {
  readonly ok: true;
  readonly status: 'measured' | 'unknown';
  readonly medianDurationMs: number | null;
  readonly medianSlowestPhaseMs: number | null;
  readonly medianSlowestPhaseSeconds: number | null;
  readonly dominantSlowestPhase: ConductorPassPhase | null;
  readonly unknownTerms: readonly string[];
}

export type PassTimingAggregationResult = PassTimingAggregation | WorkOrderingRatesRefusal;

// --- Ordering throttle -----------------------------------------------------

export type OrderingThrottleReasonCode =
  | 'throttled-slow-pass'
  | 'throttled-gate-queue';

export interface OrderingThrottleResult {
  readonly ok: true;
  readonly freeSlots: number;
  readonly effectiveSlots: number;
  readonly throttled: boolean;
  readonly slowPassTriggered: boolean;
  readonly gateQueueTriggered: boolean;
  readonly passTimeKnown: boolean;
  readonly gateQueueKnown: boolean;
  readonly unknownTerms: readonly string[];
  readonly reasonCodes: readonly OrderingThrottleReasonCode[];
  readonly selectedCandidateIds: readonly string[];
  readonly preferLowCost: boolean;
  readonly policy: OrderingThrottleConfig;
}

// --- Shared validation -----------------------------------------------------

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const MAX_ID_LENGTH = 200;
const MAX_TERM_LENGTH = 1_024;
const MAX_PACKAGE_TERMS = 256;
const MAX_PARK_DELAYS = 100;
const MAX_GATE_QUEUE_DEPTH = 100_000;

const ROOT_LANE_KEYS: readonly string[] = ['lanes', 'sources'];
const LANE_KEYS: readonly string[] = [
  'laneId',
  'tier',
  'ownedPaths',
  'packages',
  'attempts',
  'receipts',
  'parkCount',
  'parkDelayMinutes',
];
const SOURCE_KEYS: readonly string[] = ['source', 'status', 'reason'];

const ROOT_PASS_TIMING_KEYS: readonly string[] = ['timings', 'windowSize', 'sources'];
const ROOT_THROTTLE_KEYS: readonly string[] = [
  'freeSlots',
  'passTiming',
  'gateQueueDepth',
  'policy',
  'candidates',
  'sources',
];
const POLICY_KEYS: readonly string[] = [
  'slowPassSeconds',
  'gateQueueDepth',
  'maxStartsWhenThrottled',
];
const CANDIDATE_KEYS: readonly string[] = ['id', 'costMinutes'];

interface ValidationFailure {
  readonly ok: false;
  readonly reason: WorkOrderingRatesRefusalReason;
  readonly path: string | null;
}

interface Success<T> {
  readonly ok: true;
  readonly value: T;
}

type ValidationResult<T> = Success<T> | ValidationFailure;

function invalid(path: string | null = null): ValidationFailure {
  return { ok: false, reason: 'invalid-input', path };
}

function hostile(path: string | null = null): ValidationFailure {
  return { ok: false, reason: 'hostile-input', path };
}

function tooLarge(path: string | null = null): ValidationFailure {
  return { ok: false, reason: 'input-too-large', path };
}

function mapSnapshotReason(reason: PlainDataRefusalReason): WorkOrderingRatesRefusalReason {
  switch (reason) {
    case 'proxy':
    case 'accessor':
    case 'sparse-array':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
    case 'hostile':
    case 'detector-threw':
      return 'hostile-input';
    case 'too-deep':
    case 'too-many-keys':
    case 'too-many-items':
    case 'too-many-nodes':
    case 'too-long':
      return 'input-too-large';
    default:
      return 'invalid-input';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !hasControlCharacter(value)
  );
}

function isSafeIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number'
    && !Object.is(value, -0)
    && Number.isSafeInteger(value)
    && value >= min
    && value <= max
  );
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && !Object.is(value, -0) && Number.isFinite(value) && value >= 0;
}

function pathChild(path: string, key: string): string {
  return path === '' ? `.${key}` : `${path}.${key}`;
}

function checkKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): ValidationFailure | null {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.includes(key) || POLLUTING_KEYS.includes(key)) {
      return invalid(pathChild(path, key));
    }
  }
  return null;
}

function uniqueTerms(terms: readonly string[]): readonly string[] {
  return [...new Set(terms)];
}

/**
 * Reads the whole input through the shared snapshot kernel. The optional
 * internal array cap is checked by the detector before the kernel enumerates
 * an array, so an oversized collection is refused in O(1) without invoking an
 * element getter. The kernel itself always receives the exported limits.
 */
function readSnapshot(
  input: unknown,
  isProxy: IsProxy,
  arrayLengthLimit: number = WORK_ORDERING_RATES_SNAPSHOT_LIMITS.maxArrayLength,
): ValidationResult<Record<string, unknown>> {
  if (typeof isProxy !== 'function') {
    return hostile(null);
  }
  if (input === null || input === undefined) {
    return invalid(null);
  }

  let oversizedArray = false;
  const boundedIsProxy: IsProxy = (value) => {
    // The caller's detector runs first, so no proxy trap can be observed here.
    // Preserve the snapshot kernel's exact rule: only an explicit `false`
    // means "not a proxy".
    if (isProxy(value) !== false) {
      return true;
    }
    if (typeof value !== 'object' || value === null) {
      return false;
    }
    let array: boolean;
    try {
      array = Array.isArray(value);
    } catch {
      return true;
    }
    if (!array) {
      return false;
    }
    let length: number;
    try {
      length = (value as readonly unknown[]).length;
    } catch {
      return true;
    }
    if (length > arrayLengthLimit) {
      oversizedArray = true;
      return true;
    }
    return false;
  };

  const snapshot = snapshotPlainData(
    input,
    boundedIsProxy,
    WORK_ORDERING_RATES_SNAPSHOT_LIMITS,
  );
  if (!snapshot.ok) {
    if (snapshot.reason === 'proxy' && oversizedArray) {
      return tooLarge(snapshot.path);
    }
    return {
      ok: false,
      reason: mapSnapshotReason(snapshot.reason),
      path: snapshot.path,
    };
  }
  if (!isPlainRecord(snapshot.value)) {
    return invalid(null);
  }
  return { ok: true, value: snapshot.value };
}

// --- Source readings -------------------------------------------------------

interface ParsedSources {
  readonly sourcesKnown: boolean;
  readonly unknownTerms: readonly string[];
}

function parseSources(value: unknown, path: string): ValidationResult<ParsedSources> {
  if (value === undefined) {
    return { ok: true, value: { sourcesKnown: true, unknownTerms: [] } };
  }
  if (!Array.isArray(value)) {
    return invalid(path);
  }
  const unknownTerms: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const itemPath = `${path}[${index}]`;
    if (!isPlainRecord(item)) {
      return invalid(itemPath);
    }
    const keyFailure = checkKeys(item, SOURCE_KEYS, itemPath);
    if (keyFailure !== null) {
      return keyFailure;
    }
    if (!isBoundedString(item.source, MAX_TERM_LENGTH)) {
      return invalid(pathChild(itemPath, 'source'));
    }
    if (item.status !== 'read' && item.status !== 'not-read') {
      return invalid(pathChild(itemPath, 'status'));
    }
    if (
      item.reason !== undefined
      && item.reason !== null
      && !isBoundedString(item.reason, MAX_TERM_LENGTH)
    ) {
      return invalid(pathChild(itemPath, 'reason'));
    }
    if (item.status === 'not-read') {
      unknownTerms.push(`source-not-read:${item.source}`);
    }
  }
  return {
    ok: true,
    value: {
      sourcesKnown: unknownTerms.length === 0,
      unknownTerms: uniqueTerms(unknownTerms),
    },
  };
}

// --- Lane-history rate aggregation -----------------------------------------

interface LaneObservation {
  readonly laneId: string;
  readonly tier: PlannedLaneTier;
  readonly packageKeys: readonly string[];
  readonly fixRounds: number;
  readonly measuredLaneMinutes: number | null;
  readonly parkCount: number | null;
  readonly parkDelayMinutes: readonly number[] | null;
}

interface BucketLabel {
  readonly kind: 'tier' | 'package';
  readonly value: string;
}

function mapHistoryRefusal(
  reason: 'invalid-input' | 'too-large' | 'unreadable-input',
): WorkOrderingRatesRefusalReason {
  switch (reason) {
    case 'too-large':
      return 'input-too-large';
    case 'unreadable-input':
      return 'hostile-input';
    case 'invalid-input':
      return 'invalid-input';
  }
}

function parseStringArray(
  value: unknown,
  path: string,
  maxItems: number,
): ValidationResult<readonly string[]> {
  if (!Array.isArray(value)) {
    return invalid(path);
  }
  if (value.length > maxItems) {
    return tooLarge(path);
  }
  const values: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!isBoundedString(item, MAX_TERM_LENGTH)) {
      return invalid(`${path}[${index}]`);
    }
    values.push(item);
  }
  return { ok: true, value: values };
}

function measuredMinutes(history: LaneHistory): number | null {
  if (history.attempts.length === 0) {
    return null;
  }
  let total = 0;
  for (const attempt of history.attempts) {
    if (attempt.usage.status !== 'measured' || attempt.usage.runnerMinutes === null) {
      return null;
    }
    total += attempt.usage.runnerMinutes;
  }
  return total;
}

function parseLanes(value: unknown): ValidationResult<readonly LaneObservation[]> {
  if (!Array.isArray(value)) {
    return invalid('lanes');
  }
  if (value.length > MAX_RATE_LANES) {
    return tooLarge('lanes');
  }

  const observations: LaneObservation[] = [];
  const laneIds = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const lanePath = `lanes[${index}]`;
    if (!isPlainRecord(item)) {
      return invalid(lanePath);
    }
    const keyFailure = checkKeys(item, LANE_KEYS, lanePath);
    if (keyFailure !== null) {
      return keyFailure;
    }
    if (!isBoundedString(item.laneId, MAX_ID_LENGTH)) {
      return invalid(pathChild(lanePath, 'laneId'));
    }
    if (laneIds.has(item.laneId)) {
      return invalid('lanes.laneId');
    }
    laneIds.add(item.laneId);
    if (!isSafeIntegerInRange(item.tier, 0, 2) || !PLANNED_LANE_TIERS.includes(item.tier as PlannedLaneTier)) {
      return invalid(pathChild(lanePath, 'tier'));
    }

    let ownedPaths: ValidationResult<readonly string[]>;
    if (item.ownedPaths === undefined) {
      ownedPaths = { ok: true, value: [] };
    } else {
      const parsed = parseStringArray(
        item.ownedPaths,
        pathChild(lanePath, 'ownedPaths'),
        MAX_PACKAGE_TERMS,
      );
      if (!parsed.ok) {
        return parsed;
      }
      ownedPaths = parsed;
    }
    let packages: ValidationResult<readonly string[]>;
    if (item.packages === undefined) {
      packages = { ok: true, value: [] };
    } else {
      const parsed = parseStringArray(
        item.packages,
        pathChild(lanePath, 'packages'),
        MAX_PACKAGE_TERMS,
      );
      if (!parsed.ok) {
        return parsed;
      }
      packages = parsed;
    }

    if (!Array.isArray(item.attempts)) {
      return invalid(pathChild(lanePath, 'attempts'));
    }
    if (!Array.isArray(item.receipts)) {
      return invalid(pathChild(lanePath, 'receipts'));
    }
    const history = deriveLaneHistory(item.attempts, item.receipts);
    if (!history.ok) {
      let historyPath = pathChild(lanePath, 'attempts');
      if (history.reason !== 'too-large') {
        const attemptsOnly = deriveLaneHistory(item.attempts, []);
        if (attemptsOnly.ok) {
          historyPath = pathChild(lanePath, 'receipts');
        }
      } else if (item.receipts.length > LANE_HISTORY_MAX_ATTEMPTS) {
        historyPath = pathChild(lanePath, 'receipts');
      }
      return {
        ok: false,
        reason: mapHistoryRefusal(history.reason),
        path: historyPath,
      };
    }

    let parkCount: number | null = null;
    if (item.parkCount !== undefined && item.parkCount !== null) {
      if (!isSafeIntegerInRange(item.parkCount, 0, Number.MAX_SAFE_INTEGER)) {
        return invalid(pathChild(lanePath, 'parkCount'));
      }
      parkCount = item.parkCount;
    }

    let parkDelayMinutes: readonly number[] | null = null;
    if (item.parkDelayMinutes !== undefined && item.parkDelayMinutes !== null) {
      if (!Array.isArray(item.parkDelayMinutes)) {
        return invalid(pathChild(lanePath, 'parkDelayMinutes'));
      }
      if (item.parkDelayMinutes.length > MAX_PARK_DELAYS) {
        return tooLarge(pathChild(lanePath, 'parkDelayMinutes'));
      }
      const delays: number[] = [];
      for (let delayIndex = 0; delayIndex < item.parkDelayMinutes.length; delayIndex += 1) {
        const delay = item.parkDelayMinutes[delayIndex];
        if (!isNonNegativeFinite(delay)) {
          return invalid(`${pathChild(lanePath, 'parkDelayMinutes')}[${delayIndex}]`);
        }
        delays.push(delay);
      }
      parkDelayMinutes = delays;
    }

    observations.push({
      laneId: item.laneId,
      tier: item.tier as PlannedLaneTier,
      packageKeys: laneRunPackageKeys([...packages.value, ...ownedPaths.value]),
      fixRounds: history.history.attempts.filter((attempt) => attempt.kind === 'fix').length,
      measuredLaneMinutes: measuredMinutes(history.history),
      parkCount,
      parkDelayMinutes,
    });
  }
  return { ok: true, value: observations };
}

function unknownTerm(label: BucketLabel, kind: string): string {
  return `${label.kind}-${kind}:${label.value}`;
}

function buildRateBucket(
  observations: readonly LaneObservation[],
  label: BucketLabel,
  sourcesKnown: boolean,
  sourceUnknownTerms: readonly string[],
): LaneHistoryRateBucket {
  const laneCount = observations.length;
  const measuredDurations: number[] = [];
  let fixRounds = 0;
  let totalParks = 0;
  let allParkCountsKnown = laneCount > 0;
  const laneParkUnknownTerms: string[] = [];

  for (const observation of observations) {
    fixRounds += observation.fixRounds;
    if (observation.measuredLaneMinutes !== null) {
      measuredDurations.push(observation.measuredLaneMinutes);
    }
    if (observation.parkCount === null) {
      allParkCountsKnown = false;
      laneParkUnknownTerms.push(`lane-park-count-unknown:${observation.laneId}`);
    } else {
      totalParks += observation.parkCount;
    }
  }

  const measuredDurationCount = measuredDurations.length;
  // The bucket median is the median of the available measured durations. A
  // lane without a measured duration keeps its own duration unknown (never
  // zero, never folded into the median as zero) and is disclosed through
  // `measuredDurationCount` against `laneCount`; it does not erase the
  // measured median of the lanes that did report one. Only a bucket with no
  // measured lane at all has an unknown lane time.
  const laneTimeMedianMinutes = measuredDurationCount > 0
    ? medianOf(measuredDurations)
    : null;
  const fixRoundRate = laneCount > 0 ? fixRounds / laneCount : null;
  const parkRateKnown = allParkCountsKnown;
  const parkRate = parkRateKnown ? totalParks / laneCount : null;

  let medianParkDelayMinutes: number | null = null;
  if (parkRateKnown) {
    if (totalParks === 0) {
      medianParkDelayMinutes = 0;
    } else {
      const delays: number[] = [];
      let everyParkedLaneHasDelay = true;
      for (const observation of observations) {
        if (observation.parkCount === null || observation.parkCount === 0) {
          continue;
        }
        if (observation.parkDelayMinutes === null || observation.parkDelayMinutes.length === 0) {
          everyParkedLaneHasDelay = false;
          continue;
        }
        delays.push(...observation.parkDelayMinutes);
      }
      if (everyParkedLaneHasDelay && delays.length > 0) {
        medianParkDelayMinutes = medianOf(delays);
      }
    }
  }

  const unknownTerms = [...sourceUnknownTerms];
  if (laneCount === 0) {
    unknownTerms.push(unknownTerm(label, 'history-missing'));
  } else {
    if (laneTimeMedianMinutes === null) {
      unknownTerms.push(unknownTerm(label, 'lane-time-unknown'));
    }
    if (!parkRateKnown) {
      unknownTerms.push(unknownTerm(label, 'park-rate-unknown'));
    } else if (totalParks > 0 && medianParkDelayMinutes === null) {
      unknownTerms.push(unknownTerm(label, 'park-delay-unknown'));
    }
  }
  unknownTerms.push(...laneParkUnknownTerms);

  const expectedMinutes = sourcesKnown
    && laneTimeMedianMinutes !== null
    && fixRoundRate !== null
    && parkRate !== null
    && (parkRate === 0 || medianParkDelayMinutes !== null)
    ? laneTimeMedianMinutes * (1 + fixRoundRate)
      + parkRate * (medianParkDelayMinutes ?? 0)
    : null;

  return {
    laneCount,
    measuredDurationCount,
    laneTimeMedianMinutes,
    fixRoundRate,
    parkRateKnown,
    parkRate,
    medianParkDelayMinutes,
    expectedMinutes,
    unknownTerms: uniqueTerms(unknownTerms),
  };
}

function compareCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Aggregates lane-history rates by planned tier and by derived package key. */
export function aggregateLaneHistoryRates(
  input: unknown,
  isProxy: IsProxy,
): LaneHistoryRatesResult {
  const snapshot = readSnapshot(input, isProxy, MAX_RATE_LANES);
  if (!snapshot.ok) {
    return snapshot;
  }
  const root = snapshot.value;
  const keyFailure = checkKeys(root, ROOT_LANE_KEYS, '');
  if (keyFailure !== null) {
    return keyFailure;
  }
  if (root.lanes === undefined) {
    return invalid('lanes');
  }
  const lanes = parseLanes(root.lanes);
  if (!lanes.ok) {
    return lanes;
  }
  const sources = parseSources(root.sources, 'sources');
  if (!sources.ok) {
    return sources;
  }

  const tierObservations = new Map<PlannedLaneTier, LaneObservation[]>();
  for (const tier of PLANNED_LANE_TIERS) {
    tierObservations.set(tier, []);
  }
  const packageObservations = new Map<string, LaneObservation[]>();
  for (const observation of lanes.value) {
    tierObservations.get(observation.tier)?.push(observation);
    for (const packageKey of observation.packageKeys) {
      const bucket = packageObservations.get(packageKey) ?? [];
      bucket.push(observation);
      packageObservations.set(packageKey, bucket);
    }
  }

  const byTierRecord = Object.create(null) as Record<PlannedLaneTier, LaneHistoryRateBucket>;
  const allUnknownTerms: string[] = [...sources.value.unknownTerms];
  for (const tier of PLANNED_LANE_TIERS) {
    const bucket = buildRateBucket(
      tierObservations.get(tier) ?? [],
      { kind: 'tier', value: String(tier) },
      sources.value.sourcesKnown,
      sources.value.unknownTerms,
    );
    byTierRecord[tier] = bucket;
    allUnknownTerms.push(...bucket.unknownTerms);
  }

  const byPackageRecord = Object.create(null) as Record<string, LaneHistoryRateBucket>;
  const packageKeys = [...packageObservations.keys()].sort(compareCodeUnit);
  for (const packageKey of packageKeys) {
    const bucket = buildRateBucket(
      packageObservations.get(packageKey) ?? [],
      { kind: 'package', value: packageKey },
      sources.value.sourcesKnown,
      sources.value.unknownTerms,
    );
    byPackageRecord[packageKey] = bucket;
    allUnknownTerms.push(...bucket.unknownTerms);
  }

  return {
    ok: true,
    sourcesKnown: sources.value.sourcesKnown,
    byTier: Object.freeze(byTierRecord),
    byPackage: Object.freeze(byPackageRecord),
    unknownTerms: uniqueTerms(allUnknownTerms),
  };
}

const UNIT_KEYS: readonly string[] = ['tier', 'packages', 'ownedPaths'];

/**
 * Reads the tier estimate for one ordering unit without reading a package
 * estimate. The unit is untrusted: it is read once through the snapshot
 * kernel (a Proxy is refused before any trap runs, a getter is never run and
 * an oversized list is refused before it is walked), and a unit that is not a
 * plain record with a planned tier and bounded string lists is a typed refusal.
 */
export function expectedMinutesForUnit(
  rates: LaneHistoryRatesResult,
  unit: {
    readonly tier: PlannedLaneTier;
    readonly packages?: readonly string[];
    readonly ownedPaths?: readonly string[];
  },
  isProxy: IsProxy,
): ExpectedMinutesForUnit | WorkOrderingRatesRefusal {
  const snapshot = readSnapshot(unit, isProxy, MAX_PACKAGE_TERMS);
  if (!snapshot.ok) {
    return snapshot;
  }
  const root = snapshot.value;
  const keyFailure = checkKeys(root, UNIT_KEYS, '');
  if (keyFailure !== null) {
    return keyFailure;
  }
  if (!isSafeIntegerInRange(root.tier, 0, 2) || !PLANNED_LANE_TIERS.includes(root.tier as PlannedLaneTier)) {
    return invalid('tier');
  }
  const tier = root.tier as PlannedLaneTier;
  const packageTerms: string[] = [];
  for (const key of ['packages', 'ownedPaths'] as const) {
    if (root[key] === undefined) {
      continue;
    }
    const parsed = parseStringArray(root[key], key, MAX_PACKAGE_TERMS);
    if (!parsed.ok) {
      return parsed;
    }
    packageTerms.push(...parsed.value);
  }
  const packageKeys = laneRunPackageKeys(packageTerms);
  if (!rates.ok) {
    return {
      expectedMinutes: null,
      known: false,
      tier,
      packageKeys,
      unknownTerms: ['lane-history-unavailable'],
    };
  }
  const bucket = rates.byTier[tier];
  if (bucket === undefined) {
    return {
      expectedMinutes: null,
      known: false,
      tier,
      packageKeys,
      unknownTerms: [`tier-history-missing:${String(tier)}`],
    };
  }
  return {
    expectedMinutes: bucket.expectedMinutes,
    known: bucket.expectedMinutes !== null,
    tier,
    packageKeys,
    unknownTerms: uniqueTerms(bucket.unknownTerms),
  };
}

// --- Pass-timing aggregation -----------------------------------------------

function unknownPassTiming(
  unknownTerms: readonly string[],
): PassTimingAggregation {
  return {
    ok: true,
    status: 'unknown',
    medianDurationMs: null,
    medianSlowestPhaseMs: null,
    medianSlowestPhaseSeconds: null,
    dominantSlowestPhase: null,
    unknownTerms: uniqueTerms(unknownTerms),
  };
}

/** Aggregates the most recent readable conductor pass timings. */
export function aggregatePassTimings(
  input: unknown,
  isProxy: IsProxy,
): PassTimingAggregationResult {
  const snapshot = readSnapshot(input, isProxy, MAX_PASS_TIMING_RECORDS);
  if (!snapshot.ok) {
    return snapshot;
  }
  const root = snapshot.value;
  const keyFailure = checkKeys(root, ROOT_PASS_TIMING_KEYS, '');
  if (keyFailure !== null) {
    return keyFailure;
  }
  if (!Array.isArray(root.timings)) {
    return invalid('timings');
  }
  if (root.timings.length > MAX_PASS_TIMING_RECORDS) {
    return tooLarge('timings');
  }

  let windowSize = DEFAULT_PASS_TIMING_WINDOW;
  if (root.windowSize !== undefined) {
    if (!isSafeIntegerInRange(root.windowSize, 1, MAX_PASS_TIMING_WINDOW)) {
      return invalid('windowSize');
    }
    windowSize = root.windowSize;
  }

  const sources = parseSources(root.sources, 'sources');
  if (!sources.ok) {
    return sources;
  }

  const recent = root.timings.slice(-windowSize);
  const unknownTerms: string[] = [];
  if (recent.length === 0) {
    unknownTerms.push('pass-timing-empty');
  }
  const readings: ConductorPassTiming[] = [];
  let missing = false;
  let unreadable = false;
  for (const entry of recent) {
    if (entry === null) {
      missing = true;
      continue;
    }
    const timing = readConductorPassTiming(entry, isProxy);
    if (timing === null) {
      unreadable = true;
      continue;
    }
    readings.push(timing);
  }
  if (missing) {
    unknownTerms.push('pass-timing-missing');
  }
  if (unreadable) {
    unknownTerms.push('pass-timing-unreadable');
  }
  unknownTerms.push(...sources.value.unknownTerms);
  if (!sources.value.sourcesKnown || recent.length === 0 || missing || unreadable) {
    return unknownPassTiming(unknownTerms);
  }

  // Every reading must carry one measured time per phase: a missing phase is
  // an unknown time, never a measured zero.
  const phaseTimes: number[][] = [];
  for (const timing of readings) {
    const times: number[] = [];
    for (let phaseIndex = 0; phaseIndex < CONDUCTOR_PASS_PHASES.length; phaseIndex += 1) {
      const entry = timing.phases[phaseIndex];
      if (entry === undefined || !isNonNegativeFinite(entry.ms)) {
        return unknownPassTiming([...unknownTerms, 'pass-timing-unreadable']);
      }
      times.push(entry.ms);
    }
    phaseTimes.push(times);
  }
  const durations = readings.map((timing) => timing.durationMs);
  const slowestMilliseconds = phaseTimes.map((times) => Math.max(...times));
  const medianDurationMs = medianOf(durations);
  const medianSlowestPhaseMs = medianOf(slowestMilliseconds);
  if (medianDurationMs === null || medianSlowestPhaseMs === null) {
    return unknownPassTiming([...unknownTerms, 'pass-timing-unreadable']);
  }

  const phaseMedians = CONDUCTOR_PASS_PHASES.map((phase, phaseIndex) => {
    return medianOf(phaseTimes.map((times) => times[phaseIndex] ?? 0)) ?? 0;
  });
  let dominantSlowestPhase: ConductorPassPhase | null = null;
  let dominantMilliseconds = 0;
  for (let index = 0; index < CONDUCTOR_PASS_PHASES.length; index += 1) {
    const milliseconds = phaseMedians[index] ?? 0;
    if (milliseconds > dominantMilliseconds) {
      dominantMilliseconds = milliseconds;
      dominantSlowestPhase = CONDUCTOR_PASS_PHASES[index] ?? null;
    }
  }

  return {
    ok: true,
    status: 'measured',
    medianDurationMs,
    medianSlowestPhaseMs,
    medianSlowestPhaseSeconds: medianSlowestPhaseMs / 1_000,
    dominantSlowestPhase,
    unknownTerms: uniqueTerms(unknownTerms),
  };
}

// --- Ordering throttle -----------------------------------------------------

interface ThrottleCandidate {
  readonly id: string;
  readonly costMinutes: number | null;
  readonly originalIndex: number;
}

function parsePolicy(value: unknown): ValidationResult<OrderingThrottleConfig> {
  if (value === undefined) {
    return { ok: true, value: DEFAULT_ORDERING_THROTTLE_POLICY };
  }
  if (!isPlainRecord(value)) {
    return invalid('policy');
  }
  const keyFailure = checkKeys(value, POLICY_KEYS, 'policy');
  if (keyFailure !== null) {
    return keyFailure;
  }
  const slowPassSeconds = value.slowPassSeconds === undefined
    ? DEFAULT_ORDERING_THROTTLE_POLICY.slowPassSeconds
    : value.slowPassSeconds;
  if (!isSafeIntegerInRange(
    slowPassSeconds,
    THROTTLE_POLICY_BOUNDS.slowPassSeconds.min,
    THROTTLE_POLICY_BOUNDS.slowPassSeconds.max,
  )) {
    return invalid('policy.slowPassSeconds');
  }
  const gateQueueDepth = value.gateQueueDepth === undefined
    ? DEFAULT_ORDERING_THROTTLE_POLICY.gateQueueDepth
    : value.gateQueueDepth;
  if (!isSafeIntegerInRange(
    gateQueueDepth,
    THROTTLE_POLICY_BOUNDS.gateQueueDepth.min,
    THROTTLE_POLICY_BOUNDS.gateQueueDepth.max,
  )) {
    return invalid('policy.gateQueueDepth');
  }
  const maxStartsWhenThrottled = value.maxStartsWhenThrottled === undefined
    ? DEFAULT_ORDERING_THROTTLE_POLICY.maxStartsWhenThrottled
    : value.maxStartsWhenThrottled;
  if (!isSafeIntegerInRange(
    maxStartsWhenThrottled,
    THROTTLE_POLICY_BOUNDS.maxStartsWhenThrottled.min,
    THROTTLE_POLICY_BOUNDS.maxStartsWhenThrottled.max,
  )) {
    return invalid('policy.maxStartsWhenThrottled');
  }
  return {
    ok: true,
    value: {
      slowPassSeconds,
      gateQueueDepth,
      maxStartsWhenThrottled,
    },
  };
}

function parseCandidates(value: unknown): ValidationResult<readonly ThrottleCandidate[]> {
  if (value === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(value)) {
    return invalid('candidates');
  }
  if (value.length > MAX_THROTTLE_CANDIDATES) {
    return tooLarge('candidates');
  }
  const candidates: ThrottleCandidate[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const candidatePath = `candidates[${index}]`;
    if (!isPlainRecord(item)) {
      return invalid(candidatePath);
    }
    const keyFailure = checkKeys(item, CANDIDATE_KEYS, candidatePath);
    if (keyFailure !== null) {
      return keyFailure;
    }
    if (!isBoundedString(item.id, MAX_ID_LENGTH)) {
      return invalid(pathChild(candidatePath, 'id'));
    }
    if (ids.has(item.id)) {
      return invalid('candidates.id');
    }
    ids.add(item.id);
    if (item.costMinutes !== null && !isNonNegativeFinite(item.costMinutes)) {
      return invalid(pathChild(candidatePath, 'costMinutes'));
    }
    candidates.push({
      id: item.id,
      costMinutes: item.costMinutes,
      originalIndex: index,
    });
  }
  return { ok: true, value: candidates };
}

function parseThrottlePassTiming(
  value: unknown,
): ValidationResult<{ readonly status: 'unknown' } | {
  readonly status: 'measured';
  readonly medianSlowestPhaseSeconds: number;
}> {
  if (value === null) {
    return { ok: true, value: { status: 'unknown' } };
  }
  if (!isPlainRecord(value)) {
    return invalid('passTiming');
  }
  if (value.status === 'unknown') {
    const keyFailure = checkKeys(value, ['status'], 'passTiming');
    if (keyFailure !== null) {
      return keyFailure;
    }
    return { ok: true, value: { status: 'unknown' } };
  }
  if (value.status === 'measured') {
    const keyFailure = checkKeys(
      value,
      ['status', 'medianSlowestPhaseSeconds'],
      'passTiming',
    );
    if (keyFailure !== null) {
      return keyFailure;
    }
    if (!isNonNegativeFinite(value.medianSlowestPhaseSeconds)) {
      return invalid('passTiming.medianSlowestPhaseSeconds');
    }
    return {
      ok: true,
      value: {
        status: 'measured',
        medianSlowestPhaseSeconds: value.medianSlowestPhaseSeconds,
      },
    };
  }
  return invalid('passTiming.status');
}

/** Evaluates the ordering throttle and selects at most the effective slots. */
export function evaluateOrderingThrottle(
  input: unknown,
  isProxy: IsProxy,
): OrderingThrottleResult | WorkOrderingRatesRefusal {
  const snapshot = readSnapshot(input, isProxy, MAX_THROTTLE_CANDIDATES);
  if (!snapshot.ok) {
    return snapshot;
  }
  const root = snapshot.value;
  const keyFailure = checkKeys(root, ROOT_THROTTLE_KEYS, '');
  if (keyFailure !== null) {
    return keyFailure;
  }
  if (!isSafeIntegerInRange(root.freeSlots, 0, MAX_FREE_SLOTS)) {
    return invalid('freeSlots');
  }
  const passTiming = parseThrottlePassTiming(root.passTiming);
  if (!passTiming.ok) {
    return passTiming;
  }
  if (
    root.gateQueueDepth !== null
    && !isSafeIntegerInRange(root.gateQueueDepth, 0, MAX_GATE_QUEUE_DEPTH)
  ) {
    return invalid('gateQueueDepth');
  }
  const policy = parsePolicy(root.policy);
  if (!policy.ok) {
    return policy;
  }
  const candidates = parseCandidates(root.candidates);
  if (!candidates.ok) {
    return candidates;
  }
  const sources = parseSources(root.sources, 'sources');
  if (!sources.ok) {
    return sources;
  }

  const passTimeKnown = passTiming.value.status === 'measured';
  const gateQueueKnown = root.gateQueueDepth !== null;
  const slowPassTriggered = passTiming.value.status === 'measured'
    && passTiming.value.medianSlowestPhaseSeconds > policy.value.slowPassSeconds;
  const gateQueueTriggered = root.gateQueueDepth !== null
    && root.gateQueueDepth >= policy.value.gateQueueDepth;
  const throttled = slowPassTriggered || gateQueueTriggered;

  const unknownTerms: string[] = [];
  if (!passTimeKnown) {
    unknownTerms.push('pass-timing-unknown');
  }
  if (!gateQueueKnown) {
    unknownTerms.push('gate-queue-unknown');
  }
  unknownTerms.push(...sources.value.unknownTerms);

  const reasonCodes: OrderingThrottleReasonCode[] = [];
  if (gateQueueTriggered) {
    reasonCodes.push('throttled-gate-queue');
  }
  if (slowPassTriggered) {
    reasonCodes.push('throttled-slow-pass');
  }

  const effectiveSlots = throttled
    ? Math.min(root.freeSlots, policy.value.maxStartsWhenThrottled)
    : root.freeSlots;
  const orderedCandidates = throttled
    ? [...candidates.value].sort((left, right) => {
        if (left.costMinutes === null && right.costMinutes === null) {
          return left.originalIndex - right.originalIndex || compareCodeUnit(left.id, right.id);
        }
        if (left.costMinutes === null) {
          return 1;
        }
        if (right.costMinutes === null) {
          return -1;
        }
        return left.costMinutes - right.costMinutes
          || left.originalIndex - right.originalIndex
          || compareCodeUnit(left.id, right.id);
      })
    : candidates.value;
  const selectedCandidateIds = orderedCandidates
    .slice(0, effectiveSlots)
    .map((candidate) => candidate.id);

  return {
    ok: true,
    freeSlots: root.freeSlots,
    effectiveSlots,
    throttled,
    slowPassTriggered,
    gateQueueTriggered,
    passTimeKnown,
    gateQueueKnown,
    unknownTerms: uniqueTerms(unknownTerms),
    reasonCodes,
    selectedCandidateIds,
    preferLowCost: throttled,
    policy: policy.value,
  };
}
