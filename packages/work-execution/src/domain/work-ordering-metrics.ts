/**
 * WO9: the pure domain calculations of the automatic work-ordering shadow
 * evaluation (work-board plan sections 7, 9 and D11). Two calculators, both
 * pure and both free of any model call, clock read, filesystem or network
 * access:
 *
 * - `deriveWorkOrderingComparison` compares one recorded work-ordering
 *   suggestion against the lane starts that followed it: how many of the
 *   started units were in the suggestion's wave 1 (the agreement rate), and
 *   how many idle slot-minutes the order left behind (measured) against how
 *   many the same wave-1 order would have left (replayed).
 * - `deriveWorkOrderingMetricsReport` reads the recorded comparisons and the
 *   execution facts into one report: conducted merges per day against the
 *   trailing baseline, measured and replayed idle slot-minutes, the wave-1
 *   agreement rate, the guard rails (park rate, fix rounds per lane, overlap
 *   waits per lane), the pin override counts, and whether Phase 3 may switch
 *   from shadow to live.
 *
 * Unknown is never zero. A source that was not read leaves the affected
 * metric `null`, names itself in `unknownTerms` and keeps the Phase 3 gate
 * `eligible: null` — never `true` and never `false`. An absent idle
 * observation is `null` minutes, never `0`. An absent agreement sample is
 * `null`, never `0` and never `NaN`.
 *
 * Pure: never throws, never echoes an offending input value or a path, and
 * reads every untrusted input exactly once through `snapshotPlainData` with
 * the caller-supplied `isProxy` detector, so a Proxy is refused with zero
 * traps invoked and an own getter never runs.
 *
 * Cost bound: one bounded `snapshotPlainData` pass (`O(nodes)`, capped at
 * `maxNodes` = 200_000 nodes, `maxDepth` 8, `maxKeys` 32 per object,
 * `maxArrayLength` 5_000 and `maxStringLength` 1_024), then own-key
 * validation and field validation over the frozen snapshot, then linear
 * `O(U + J + R)` passes over the bounded arrays (at most 5_000 journal
 * entries, 5_000 runs, 500 starts and 2_000 idle observations) with
 * `Set`/`Map` lookups: no nested pair scan, no recursion, no quadratic
 * behaviour.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';
import { isZonedIsoDateTime } from './conductor-halt.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many journal entries one metrics report reads. */
export const MAX_METRICS_JOURNAL_ENTRIES = 5_000;

/** At most this many lane runs one metrics report reads. */
export const MAX_METRICS_RUNS = 5_000;

/** At most this many lane starts one comparison reads. */
export const MAX_METRICS_STARTS = 500;

/** At most this many idle observations one comparison reads. */
export const MAX_METRICS_IDLE_OBSERVATIONS = 2_000;

/** The longest record, project, work-order, comparison or run id this unit reads. */
export const MAX_METRICS_ID_LENGTH = 128;

/**
 * The snapshot limits every input is read through. The depth covers the
 * request, its one nested object and the entry rows; the array length covers
 * the bounded journal, run, start and observation arrays; `maxNodes` bounds
 * the whole walk, so a hostile oversized input aborts at the cap instead of
 * being walked in full.
 */
export const WORK_ORDERING_METRICS_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 5_000,
  maxNodes: 200_000,
  maxStringLength: 1_024,
});

/** The gate criteria of the Phase 3 shadow-to-live switch. */
export interface OrderingGateThresholds {
  /** The lowest wave-1 agreement rate that still opens the gate. */
  readonly minAgreementRate: number;
  /** The shortest shadow window (in days) that still opens the gate. */
  readonly minShadowDays: number;
  /** How much worse the park rate may be than the baseline. */
  readonly maxParkRateDelta: number;
  /** How much worse the fix rounds per lane may be than the baseline. */
  readonly maxFixRoundsDelta: number;
  /** How much worse the overlap waits per lane may be than the baseline. */
  readonly maxOverlapWaitsDelta: number;
}

/** The gate criteria the report uses when the request names none. */
export const DEFAULT_ORDERING_GATE_THRESHOLDS: OrderingGateThresholds = Object.freeze({
  minAgreementRate: 0.7,
  minShadowDays: 7,
  maxParkRateDelta: 0,
  maxFixRoundsDelta: 0,
  maxOverlapWaitsDelta: 0,
});

/** The threshold keys a request may name; anything else is refused. */
export const ORDERING_GATE_THRESHOLD_KEYS: readonly string[] = [
  'minAgreementRate',
  'minShadowDays',
  'maxParkRateDelta',
  'maxFixRoundsDelta',
  'maxOverlapWaitsDelta',
];

// --- Refusals -------------------------------------------------------------

export type WorkOrderingMetricsRefusalReason = 'invalid-input' | 'hostile-input' | 'input-too-large';

export interface WorkOrderingMetricsRefusal {
  readonly ok: false;
  readonly reason: WorkOrderingMetricsRefusalReason;
  /** Where the refusal happened; never an offending value. */
  readonly path: string | null;
}

// --- The comparison -------------------------------------------------------

/**
 * One idle observation: how long a window lasted, how many slots were free
 * in it and how many ready units were admissible for them.
 */
export interface OrderingIdleObservation {
  readonly durationMinutes: number;
  readonly freeSlots: number;
  readonly readyAdmissibleCount: number;
}

/** The comparison entry one recorded suggestion earns. */
export interface WorkOrderingComparisonRecord {
  readonly kind: 'comparison';
  readonly recordId: string;
  readonly projectId: string;
  readonly recordedAtIso: string;
  readonly suggestionId: string;
  /** The units that started after the suggestion, in code-unit order. */
  readonly startedWorkOrderIds: readonly string[];
  readonly inWave1Count: number;
  readonly totalStartedCount: number;
  /** The measured idle slot-minutes; null when no idle observation exists. */
  readonly idleSlotMinutes: number | null;
}

export type WorkOrderingComparisonResult =
  | {
      readonly ok: true;
      readonly comparison: WorkOrderingComparisonRecord;
      /** The wave-1 share of the started units; null when nothing started. */
      readonly agreementRate: number | null;
      /** The wave-1 replay of the same idle window; null when no idle observation exists. */
      readonly replayedIdleSlotMinutes: number | null;
    }
  | WorkOrderingMetricsRefusal;

// --- The metrics report ---------------------------------------------------

/** The five stores the metrics report reads. */
export type WorkOrderingMetricsSource = 'journal' | 'runs' | 'runJournal' | 'workOrders' | 'traces';

/** Whether one store was read; `not-read` never reads as zero. */
export type WorkOrderingMetricsSourceStatus = 'read' | 'not-read';

/** The merges per day of the window and of its trailing baseline. */
export interface WorkOrderingMetricsPrimary {
  readonly mergedCount: number | null;
  readonly mergesPerDay: number | null;
  readonly baselineMergedCount: number | null;
  readonly baselineMergesPerDay: number | null;
  readonly deltaMergesPerDay: number | null;
  readonly windowDays: number;
  readonly baselineDays: number;
}

/** The measured and replayed idle slot-minutes of the window. */
export interface WorkOrderingMetricsIdleSlots {
  readonly actualIdleSlotMinutes: number | null;
  readonly replayedIdleSlotMinutes: number | null;
  readonly comparisonCount: number | null;
  readonly measuredIdleCount: number | null;
  readonly unknownIdleCount: number | null;
}

/** The wave-1 agreement of the window. */
export interface WorkOrderingMetricsAgreement {
  readonly inWave1Count: number | null;
  readonly totalStartedCount: number | null;
  readonly agreementRate: number | null;
  readonly comparisonCount: number | null;
}

/** The guard rails of the window against its trailing baseline. */
export interface WorkOrderingMetricsGuardRails {
  readonly laneCount: number | null;
  readonly parkRate: number | null;
  readonly baselineParkRate: number | null;
  readonly fixRoundsPerLane: number | null;
  readonly baselineFixRoundsPerLane: number | null;
  readonly overlapWaitsPerLane: number | null;
  readonly baselineOverlapWaitsPerLane: number | null;
  /** Null while any guard-rail source is unreadable or a lane count is zero. */
  readonly anyWorse: boolean | null;
}

/** The pin overrides of the window. */
export interface WorkOrderingMetricsPinOverrides {
  readonly pinChangesCount: number | null;
  readonly startAttributionsTotal: number | null;
  readonly startAttributionsPinned: number | null;
  readonly startAttributionsComputed: number | null;
}

/** Why the Phase 3 gate did not open; empty when it did. */
export type OrderingGateReason =
  | 'shadow-window-too-short'
  | 'agreement-below-threshold'
  | 'idle-slots-not-improved'
  | 'guard-rail-park-rate-worse'
  | 'guard-rail-fix-rounds-worse'
  | 'guard-rail-overlap-waits-worse';

/** Whether Phase 3 may switch from shadow to live. */
export interface WorkOrderingMetricsPhase3Gate {
  /** Null while any criterion is unknown; never true while a source is unreadable. */
  readonly eligible: boolean | null;
  readonly reasons: readonly string[];
}

/** The read-only shadow/live metrics report of one project. */
export interface WorkOrderingMetricsReport {
  readonly projectId: string;
  /** True when at least one source was not read. */
  readonly incomplete: boolean;
  /** Every term this report could not evaluate, e.g. `source-not-read:journal`. */
  readonly unknownTerms: readonly string[];
  readonly primary: WorkOrderingMetricsPrimary;
  readonly idleSlots: WorkOrderingMetricsIdleSlots;
  readonly agreement: WorkOrderingMetricsAgreement;
  readonly guardRails: WorkOrderingMetricsGuardRails;
  readonly pinOverrides: WorkOrderingMetricsPinOverrides;
  readonly phase3Gate: WorkOrderingMetricsPhase3Gate;
}

export type WorkOrderingMetricsReportResult =
  | { readonly ok: true; readonly report: WorkOrderingMetricsReport }
  | WorkOrderingMetricsRefusal;

// --- Strict validation helpers --------------------------------------------

/** An id the journal and the stores accept: printable, bounded, no spaces. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const COMPARISON_ROOT_KEYS: readonly string[] = [
  'recordId', 'projectId', 'nowIso', 'suggestion', 'starts', 'idleObservations',
];
const SUGGESTION_KEYS: readonly string[] = ['recordId', 'projectId', 'recordedAtIso', 'waves'];
const WAVE_KEYS: readonly string[] = ['workOrderId', 'wave', 'position'];
const START_KEYS: readonly string[] = ['workOrderId', 'startedAtIso'];
const IDLE_OBSERVATION_KEYS: readonly string[] = ['durationMinutes', 'freeSlots', 'readyAdmissibleCount'];

const METRICS_ROOT_KEYS: readonly string[] = [
  'projectId', 'fromIso', 'toIso', 'baselineFromIso', 'baselineToIso',
  'sources', 'journalEntries', 'runs', 'replayedIdleEstimates', 'thresholds',
];
const SOURCE_KEYS: readonly string[] = ['journal', 'runs', 'runJournal', 'workOrders', 'traces'];
const RUN_KEYS: readonly string[] = [
  'runId', 'workOrderId', 'createdAtIso', 'terminalState', 'endedAtIso', 'parkCount', 'fixRounds', 'overlapWaits',
];
const REPLAYED_ESTIMATE_KEYS: readonly string[] = ['comparisonId', 'replayedIdleSlotMinutes'];
const SOURCE_STATUSES: readonly string[] = ['read', 'not-read'];
const TERMINAL_STATES: readonly string[] = ['merged', 'stopped'];
const START_ATTRIBUTION_BASES: readonly string[] = ['computed', 'pinned'];
const METRICS_ENTRY_KINDS: readonly string[] = [
  'suggestion', 'comparison', 'pin-change', 'mode-change', 'start-attribution',
];
const METRICS_ENTRY_KEYS: Record<string, readonly string[]> = {
  suggestion: ['kind', 'recordId', 'recordedAtIso'],
  comparison: ['kind', 'recordId', 'recordedAtIso', 'suggestionId', 'inWave1Count', 'totalStartedCount', 'idleSlotMinutes'],
  'pin-change': ['kind', 'recordId', 'recordedAtIso'],
  'mode-change': ['kind', 'recordId', 'recordedAtIso'],
  'start-attribution': ['kind', 'recordId', 'recordedAtIso', 'basis'],
};

const MILLISECONDS_PER_DAY = 86_400_000;

/**
 * Bounds for every number read from the input. With at most 5,000 entries and
 * 2,000 observations, no sum or product of bounded values can leave the finite
 * range; a derived value that still is not finite is treated as unknown.
 */
const MAX_METRICS_COUNT = 1_000_000;
const MAX_METRICS_MINUTES = 10_000_000;

/**
 * The one place a list's ids are made unique. A list whose duplicate would be
 * counted twice by an aggregate (journal entries, runs, replay estimates) is
 * `refuse`d with the path of the second occurrence; a list the brief says is
 * counted once (starts, wave-1 work orders) is `count-once`. Linear in the
 * list length.
 */
function uniqueIds(
  ids: readonly string[],
  policy: 'refuse' | 'count-once',
  pathOf: (index: number) => string,
): { readonly ok: true; readonly ids: readonly string[] } | WorkOrderingMetricsRefusal {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index] as string;
    if (seen.has(id)) {
      if (policy === 'refuse') {
        return invalid(pathOf(index));
      }
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return { ok: true, ids: unique };
}

function finiteOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

function invalid(path: string | null): WorkOrderingMetricsRefusal {
  return { ok: false, reason: 'invalid-input', path };
}

function tooLarge(path: string | null): WorkOrderingMetricsRefusal {
  return { ok: false, reason: 'input-too-large', path };
}

function hostile(path: string | null): WorkOrderingMetricsRefusal {
  return { ok: false, reason: 'hostile-input', path };
}

/** How a snapshot refusal reads as this module's refusal. */
function mapSnapshotReason(reason: PlainDataRefusalReason): WorkOrderingMetricsRefusalReason {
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
      // `not-plain`, `unsupported-type`, `non-finite-number`, `negative-zero`,
      // `invalid-limits`: malformed input, not a hostile runtime value.
      return 'invalid-input';
  }
}

/** The one snapshot pass every input goes through. */
function snapshotInput(
  input: unknown,
  isProxy: IsProxy,
): { readonly ok: true; readonly value: unknown } | WorkOrderingMetricsRefusal {
  try {
    const snapshot = snapshotPlainData(input, isProxy, WORK_ORDERING_METRICS_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return { ok: false, reason: mapSnapshotReason(snapshot.reason), path: snapshot.path };
    }
    return { ok: true, value: snapshot.value };
  } catch {
    return hostile(null);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The record's own keys against the allowed ones. The snapshot carries only
 * own enumerable string keys, so a polluted prototype never supplies one; an
 * unknown or polluting key is refused and its name is the only thing echoed.
 */
function checkKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): WorkOrderingMetricsRefusal | null {
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.includes(key) || !allowed.includes(key)) {
      return invalid(`${path}.${key}`);
    }
  }
  return null;
}

function readId(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { readonly ok: true; readonly value: string } | WorkOrderingMetricsRefusal {
  const value = record[key];
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value };
}

function readIso(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { readonly ok: true; readonly value: string; readonly ms: number } | WorkOrderingMetricsRefusal {
  const value = record[key];
  if (!isZonedIsoDateTime(value)) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value, ms: Date.parse(value) };
}

function readCount(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { readonly ok: true; readonly value: number } | WorkOrderingMetricsRefusal {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_METRICS_COUNT) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value };
}

function readNonNegativeNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { readonly ok: true; readonly value: number } | WorkOrderingMetricsRefusal {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_METRICS_MINUTES) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value };
}

function readMember(
  record: Record<string, unknown>,
  key: string,
  members: readonly string[],
  path: string,
): { readonly ok: true; readonly value: string } | WorkOrderingMetricsRefusal {
  const value = record[key];
  if (typeof value !== 'string' || !members.includes(value)) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value };
}

/** Code-unit order, so the started ids read the same on every host. */
function byCodeUnit(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

// --- The comparison --------------------------------------------------------

interface ParsedStart {
  readonly workOrderId: string;
  readonly startedAtMs: number;
}

interface ParsedIdleObservation {
  readonly durationMinutes: number;
  readonly freeSlots: number;
  readonly readyAdmissibleCount: number;
}

/**
 * Compare the latest recorded suggestion against the lane starts that
 * followed it.
 *
 * A start counts when it happened strictly after the suggestion was recorded
 * and at or before `nowIso`; a start before the suggestion (or after `nowIso`)
 * is not a start of that suggestion. The started units are deduplicated by
 * work-order id and listed in code-unit order.
 *
 * The measured idle slot-minutes are the sum of `durationMinutes * freeSlots`
 * over the observations where slots were free and a ready unit was admissible
 * for them. The replayed idle slot-minutes are the same window replayed in
 * wave-1 order: the wave-1 units would have taken `min(freeSlots, wave1Count)`
 * slots, so `max(0, freeSlots - min(freeSlots, wave1Count))` slots would have
 * stayed idle per observation. Both totals are `null` when no observation
 * exists at all, never `0`.
 */
export function deriveWorkOrderingComparison(input: unknown, isProxy: IsProxy): WorkOrderingComparisonResult {
  try {
    const snapshot = snapshotInput(input, isProxy);
    if (!snapshot.ok) {
      return snapshot;
    }
    if (!isPlainRecord(snapshot.value)) {
      return invalid(null);
    }
    const root = snapshot.value;
    const rootKeys = checkKeys(root, COMPARISON_ROOT_KEYS, '');
    if (rootKeys !== null) {
      return rootKeys;
    }

    const recordId = readId(root, 'recordId', '');
    if (!recordId.ok) {
      return recordId;
    }
    const projectId = readId(root, 'projectId', '');
    if (!projectId.ok) {
      return projectId;
    }
    const nowIso = readIso(root, 'nowIso', '');
    if (!nowIso.ok) {
      return nowIso;
    }

    const suggestionValue = root['suggestion'];
    if (!isPlainRecord(suggestionValue)) {
      return invalid('.suggestion');
    }
    const suggestionKeys = checkKeys(suggestionValue, SUGGESTION_KEYS, 'suggestion');
    if (suggestionKeys !== null) {
      return suggestionKeys;
    }
    const suggestionId = readId(suggestionValue, 'recordId', 'suggestion');
    if (!suggestionId.ok) {
      return suggestionId;
    }
    const suggestionProjectId = readId(suggestionValue, 'projectId', 'suggestion');
    if (!suggestionProjectId.ok) {
      return suggestionProjectId;
    }
    if (suggestionProjectId.value !== projectId.value) {
      return invalid('suggestion.projectId');
    }
    const suggestionRecordedAt = readIso(suggestionValue, 'recordedAtIso', 'suggestion');
    if (!suggestionRecordedAt.ok) {
      return suggestionRecordedAt;
    }

    const wavesValue = suggestionValue['waves'];
    if (!Array.isArray(wavesValue)) {
      return invalid('suggestion.waves');
    }
    if (wavesValue.length > MAX_METRICS_STARTS) {
      return tooLarge('suggestion.waves');
    }
    const wave1Ids: string[] = [];
    let wave1Count = 0;
    for (let index = 0; index < wavesValue.length; index += 1) {
      const path = `suggestion.waves[${index}]`;
      const wave = wavesValue[index];
      if (!isPlainRecord(wave)) {
        return invalid(`.${path}`);
      }
      const waveKeys = checkKeys(wave, WAVE_KEYS, path);
      if (waveKeys !== null) {
        return waveKeys;
      }
      const workOrderId = readId(wave, 'workOrderId', path);
      if (!workOrderId.ok) {
        return workOrderId;
      }
      const waveNumber = readCount(wave, 'wave', path);
      if (!waveNumber.ok) {
        return waveNumber;
      }
      if (waveNumber.value < 1) {
        return invalid(`${path}.wave`);
      }
      const position = readCount(wave, 'position', path);
      if (!position.ok) {
        return position;
      }
      if (position.value < 1) {
        return invalid(`${path}.position`);
      }
      if (waveNumber.value === 1) {
        wave1Ids.push(workOrderId.value);
      }
    }
    // Unique ids: a work order listed twice in wave 1 is one unit.
    const wave1Unique = uniqueIds(wave1Ids, 'count-once', () => 'suggestion.waves');
    if (!wave1Unique.ok) {
      return wave1Unique;
    }
    const wave1WorkOrderIds = new Set(wave1Unique.ids);
    wave1Count = wave1WorkOrderIds.size;

    const startsValue = root['starts'];
    if (!Array.isArray(startsValue)) {
      return invalid('.starts');
    }
    if (startsValue.length > MAX_METRICS_STARTS) {
      return tooLarge('.starts');
    }
    const starts: ParsedStart[] = [];
    for (let index = 0; index < startsValue.length; index += 1) {
      const path = `starts[${index}]`;
      const start = startsValue[index];
      if (!isPlainRecord(start)) {
        return invalid(`.${path}`);
      }
      const startKeys = checkKeys(start, START_KEYS, path);
      if (startKeys !== null) {
        return startKeys;
      }
      const workOrderId = readId(start, 'workOrderId', path);
      if (!workOrderId.ok) {
        return workOrderId;
      }
      const startedAt = readIso(start, 'startedAtIso', path);
      if (!startedAt.ok) {
        return startedAt;
      }
      starts.push({ workOrderId: workOrderId.value, startedAtMs: startedAt.ms });
    }

    const idleValue = root['idleObservations'];
    let idleObservations: readonly ParsedIdleObservation[] | null = null;
    if (idleValue !== undefined && idleValue !== null) {
      if (!Array.isArray(idleValue)) {
        return invalid('.idleObservations');
      }
      if (idleValue.length > MAX_METRICS_IDLE_OBSERVATIONS) {
        return tooLarge('.idleObservations');
      }
      const parsed: ParsedIdleObservation[] = [];
      for (let index = 0; index < idleValue.length; index += 1) {
        const path = `idleObservations[${index}]`;
        const observation = idleValue[index];
        if (!isPlainRecord(observation)) {
          return invalid(`.${path}`);
        }
        const observationKeys = checkKeys(observation, IDLE_OBSERVATION_KEYS, path);
        if (observationKeys !== null) {
          return observationKeys;
        }
        const durationMinutes = readNonNegativeNumber(observation, 'durationMinutes', path);
        if (!durationMinutes.ok) {
          return durationMinutes;
        }
        const freeSlots = readCount(observation, 'freeSlots', path);
        if (!freeSlots.ok) {
          return freeSlots;
        }
        const readyAdmissibleCount = readCount(observation, 'readyAdmissibleCount', path);
        if (!readyAdmissibleCount.ok) {
          return readyAdmissibleCount;
        }
        parsed.push({
          durationMinutes: durationMinutes.value,
          freeSlots: freeSlots.value,
          readyAdmissibleCount: readyAdmissibleCount.value,
        });
      }
      idleObservations = parsed;
    }

    const windowStarts = starts.filter(
      (start) => suggestionRecordedAt.ms < start.startedAtMs && start.startedAtMs <= nowIso.ms,
    );
    const uniqueStarts = uniqueIds(
      windowStarts.map((start) => start.workOrderId),
      'count-once',
      () => 'starts',
    );
    if (!uniqueStarts.ok) {
      return uniqueStarts;
    }
    const startedWorkOrderIds: string[] = [...uniqueStarts.ids];
    let inWave1Count = 0;
    for (const id of startedWorkOrderIds) {
      if (wave1WorkOrderIds.has(id)) {
        inWave1Count += 1;
      }
    }
    startedWorkOrderIds.sort(byCodeUnit);
    const totalStartedCount = startedWorkOrderIds.length;
    const agreementRate = totalStartedCount > 0 ? inWave1Count / totalStartedCount : null;

    let idleSlotMinutes: number | null = null;
    let replayedIdleSlotMinutes: number | null = null;
    // No observation is no measurement: an empty list is unknown, never zero.
    if (idleObservations !== null && idleObservations.length > 0) {
      let measured = 0;
      let replayed = 0;
      for (const observation of idleObservations) {
        if (observation.freeSlots > 0 && observation.readyAdmissibleCount > 0) {
          measured += observation.durationMinutes * observation.freeSlots;
        }
        const taken = Math.min(observation.freeSlots, wave1Count);
        replayed += Math.max(0, observation.freeSlots - taken) * observation.durationMinutes;
      }
      idleSlotMinutes = measured;
      replayedIdleSlotMinutes = replayed;
    }

    const comparison: WorkOrderingComparisonRecord = {
      kind: 'comparison',
      recordId: recordId.value,
      projectId: projectId.value,
      recordedAtIso: nowIso.value,
      suggestionId: suggestionId.value,
      startedWorkOrderIds: Object.freeze(startedWorkOrderIds),
      inWave1Count,
      totalStartedCount,
      idleSlotMinutes,
    };
    return { ok: true, comparison, agreementRate, replayedIdleSlotMinutes };
  } catch {
    return hostile(null);
  }
}

// --- The metrics report ----------------------------------------------------

interface ParsedMetricsEntry {
  readonly kind: string;
  readonly recordId: string;
  readonly recordedAtMs: number;
  readonly suggestionId: string | null;
  readonly inWave1Count: number;
  readonly totalStartedCount: number;
  readonly idleSlotMinutes: number | null;
  readonly basis: string | null;
}

interface ParsedMetricsRun {
  readonly runId: string;
  readonly workOrderId: string;
  readonly createdAtMs: number;
  readonly terminalState: 'merged' | 'stopped' | null;
  readonly endedAtMs: number | null;
  readonly parkCount: number;
  readonly fixRounds: number;
  readonly overlapWaits: number;
}

interface ParsedSourceStatuses {
  readonly journal: WorkOrderingMetricsSourceStatus;
  readonly runs: WorkOrderingMetricsSourceStatus;
  readonly runJournal: WorkOrderingMetricsSourceStatus;
  readonly workOrders: WorkOrderingMetricsSourceStatus;
  readonly traces: WorkOrderingMetricsSourceStatus;
}

function inWindow(ms: number, fromMs: number, toMs: number): boolean {
  return ms >= fromMs && ms <= toMs;
}

/**
 * The read-only shadow/live metrics report of one project.
 *
 * The window is `[fromIso, toIso]`; the baseline window is
 * `[baselineFromIso, baselineToIso]` and ends at or before the window's
 * start. A run belongs to the window of its terminal event (its end) or, when
 * it has not ended, to the window of its start.
 *
 * Every metric that depends on a store is `null` while that store was not
 * read: the counts and rates of the primary block need `runs`, `runJournal`
 * and `workOrders`, the guard rails need those three and `traces`, and the
 * idle, agreement and pin-override blocks need `journal`. A source that was
 * not read is named in `unknownTerms` as `source-not-read:<source>` and makes
 * the report `incomplete`.
 *
 * The measured idle slot-minutes are the sum of the comparisons' own
 * `idleSlotMinutes`. The replayed idle slot-minutes are the sum of the
 * replayed estimates the caller supplied for this window's comparisons: the
 * replay is an estimate, and an estimate nobody made is unknown, so without
 * one the replayed total is `null`, never `0`.
 *
 * The Phase 3 gate is `eligible: null` while the report is incomplete or any
 * of its criteria is unknown. It is `false` with the reason codes of the
 * criteria that failed, and `true` with no reasons only when every source
 * was read and every criterion passed.
 */
export function deriveWorkOrderingMetricsReport(input: unknown, isProxy: IsProxy): WorkOrderingMetricsReportResult {
  try {
    const snapshot = snapshotInput(input, isProxy);
    if (!snapshot.ok) {
      return snapshot;
    }
    if (!isPlainRecord(snapshot.value)) {
      return invalid(null);
    }
    const root = snapshot.value;
    const rootKeys = checkKeys(root, METRICS_ROOT_KEYS, '');
    if (rootKeys !== null) {
      return rootKeys;
    }

    const projectId = readId(root, 'projectId', '');
    if (!projectId.ok) {
      return projectId;
    }
    const fromIso = readIso(root, 'fromIso', '');
    if (!fromIso.ok) {
      return fromIso;
    }
    const toIso = readIso(root, 'toIso', '');
    if (!toIso.ok) {
      return toIso;
    }
    if (fromIso.ms >= toIso.ms) {
      return invalid('.toIso');
    }
    const baselineFromIso = readIso(root, 'baselineFromIso', '');
    if (!baselineFromIso.ok) {
      return baselineFromIso;
    }
    const baselineToIso = readIso(root, 'baselineToIso', '');
    if (!baselineToIso.ok) {
      return baselineToIso;
    }
    if (baselineFromIso.ms >= baselineToIso.ms) {
      return invalid('.baselineToIso');
    }
    if (baselineToIso.ms > fromIso.ms) {
      return invalid('.baselineToIso');
    }

    const sourcesValue = root['sources'];
    if (!isPlainRecord(sourcesValue)) {
      return invalid('.sources');
    }
    const sourcesKeys = checkKeys(sourcesValue, SOURCE_KEYS, 'sources');
    if (sourcesKeys !== null) {
      return sourcesKeys;
    }
    const journalStatus = readMember(sourcesValue, 'journal', SOURCE_STATUSES, 'sources');
    if (!journalStatus.ok) {
      return journalStatus;
    }
    const runsStatus = readMember(sourcesValue, 'runs', SOURCE_STATUSES, 'sources');
    if (!runsStatus.ok) {
      return runsStatus;
    }
    const runJournalStatus = readMember(sourcesValue, 'runJournal', SOURCE_STATUSES, 'sources');
    if (!runJournalStatus.ok) {
      return runJournalStatus;
    }
    const workOrdersStatus = readMember(sourcesValue, 'workOrders', SOURCE_STATUSES, 'sources');
    if (!workOrdersStatus.ok) {
      return workOrdersStatus;
    }
    const tracesStatus = readMember(sourcesValue, 'traces', SOURCE_STATUSES, 'sources');
    if (!tracesStatus.ok) {
      return tracesStatus;
    }
    const sources: ParsedSourceStatuses = {
      journal: journalStatus.value as WorkOrderingMetricsSourceStatus,
      runs: runsStatus.value as WorkOrderingMetricsSourceStatus,
      runJournal: runJournalStatus.value as WorkOrderingMetricsSourceStatus,
      workOrders: workOrdersStatus.value as WorkOrderingMetricsSourceStatus,
      traces: tracesStatus.value as WorkOrderingMetricsSourceStatus,
    };

    const entriesValue = root['journalEntries'];
    if (!Array.isArray(entriesValue)) {
      return invalid('.journalEntries');
    }
    if (entriesValue.length > MAX_METRICS_JOURNAL_ENTRIES) {
      return tooLarge('.journalEntries');
    }
    const entries: ParsedMetricsEntry[] = [];
    for (let index = 0; index < entriesValue.length; index += 1) {
      const path = `journalEntries[${index}]`;
      const entry = entriesValue[index];
      if (!isPlainRecord(entry)) {
        return invalid(`.${path}`);
      }
      const kind = readMember(entry, 'kind', METRICS_ENTRY_KINDS, path);
      if (!kind.ok) {
        return kind;
      }
      const entryKeys = checkKeys(entry, METRICS_ENTRY_KEYS[kind.value] ?? [], path);
      if (entryKeys !== null) {
        return entryKeys;
      }
      const recordId = readId(entry, 'recordId', path);
      if (!recordId.ok) {
        return recordId;
      }
      const recordedAt = readIso(entry, 'recordedAtIso', path);
      if (!recordedAt.ok) {
        return recordedAt;
      }
      let suggestionId: string | null = null;
      let inWave1Count = 0;
      let totalStartedCount = 0;
      let idleSlotMinutes: number | null = null;
      let basis: string | null = null;
      if (kind.value === 'comparison') {
        const comparisonSuggestion = readId(entry, 'suggestionId', path);
        if (!comparisonSuggestion.ok) {
          return comparisonSuggestion;
        }
        suggestionId = comparisonSuggestion.value;
        const wave1 = readCount(entry, 'inWave1Count', path);
        if (!wave1.ok) {
          return wave1;
        }
        inWave1Count = wave1.value;
        const started = readCount(entry, 'totalStartedCount', path);
        if (!started.ok) {
          return started;
        }
        totalStartedCount = started.value;
        if (inWave1Count > totalStartedCount) {
          return invalid(`${path}.inWave1Count`);
        }
        const idleValue = entry['idleSlotMinutes'];
        if (idleValue !== null) {
          const idle = readNonNegativeNumber(entry, 'idleSlotMinutes', path);
          if (!idle.ok) {
            return idle;
          }
          idleSlotMinutes = idle.value;
        }
      }
      if (kind.value === 'start-attribution') {
        const attributionBasis = readMember(entry, 'basis', START_ATTRIBUTION_BASES, path);
        if (!attributionBasis.ok) {
          return attributionBasis;
        }
        basis = attributionBasis.value;
      }
      entries.push({
        kind: kind.value,
        recordId: recordId.value,
        recordedAtMs: recordedAt.ms,
        suggestionId,
        inWave1Count,
        totalStartedCount,
        idleSlotMinutes,
        basis,
      });
    }

    const uniqueEntries = uniqueIds(
      entries.map((entry) => entry.recordId),
      'refuse',
      (index) => `journalEntries[${index}].recordId`,
    );
    if (!uniqueEntries.ok) {
      return uniqueEntries;
    }

    const runsValue = root['runs'];
    if (!Array.isArray(runsValue)) {
      return invalid('.runs');
    }
    if (runsValue.length > MAX_METRICS_RUNS) {
      return tooLarge('.runs');
    }
    const runs: ParsedMetricsRun[] = [];
    for (let index = 0; index < runsValue.length; index += 1) {
      const path = `runs[${index}]`;
      const run = runsValue[index];
      if (!isPlainRecord(run)) {
        return invalid(`.${path}`);
      }
      const runKeys = checkKeys(run, RUN_KEYS, path);
      if (runKeys !== null) {
        return runKeys;
      }
      const runId = readId(run, 'runId', path);
      if (!runId.ok) {
        return runId;
      }
      const workOrderId = readId(run, 'workOrderId', path);
      if (!workOrderId.ok) {
        return workOrderId;
      }
      const createdAt = readIso(run, 'createdAtIso', path);
      if (!createdAt.ok) {
        return createdAt;
      }
      const terminalStateValue = run['terminalState'];
      let terminalState: 'merged' | 'stopped' | null = null;
      if (terminalStateValue !== null) {
        const state = readMember(run, 'terminalState', TERMINAL_STATES, path);
        if (!state.ok) {
          return state;
        }
        terminalState = state.value as 'merged' | 'stopped';
      }
      const endedAtValue = run['endedAtIso'];
      let endedAtMs: number | null = null;
      if (endedAtValue !== null) {
        const endedAt = readIso(run, 'endedAtIso', path);
        if (!endedAt.ok) {
          return endedAt;
        }
        endedAtMs = endedAt.ms;
      }
      const parkCount = readCount(run, 'parkCount', path);
      if (!parkCount.ok) {
        return parkCount;
      }
      const fixRounds = readCount(run, 'fixRounds', path);
      if (!fixRounds.ok) {
        return fixRounds;
      }
      const overlapWaits = readCount(run, 'overlapWaits', path);
      if (!overlapWaits.ok) {
        return overlapWaits;
      }
      runs.push({
        runId: runId.value,
        workOrderId: workOrderId.value,
        createdAtMs: createdAt.ms,
        terminalState,
        endedAtMs,
        parkCount: parkCount.value,
        fixRounds: fixRounds.value,
        overlapWaits: overlapWaits.value,
      });
    }

    const uniqueRuns = uniqueIds(
      runs.map((run) => run.runId),
      'refuse',
      (index) => `runs[${index}].runId`,
    );
    if (!uniqueRuns.ok) {
      return uniqueRuns;
    }

    const replayedValue = root['replayedIdleEstimates'];
    const replayedEstimates: { readonly comparisonId: string; readonly replayedIdleSlotMinutes: number }[] = [];
    if (replayedValue !== undefined) {
      if (!Array.isArray(replayedValue)) {
        return invalid('.replayedIdleEstimates');
      }
      for (let index = 0; index < replayedValue.length; index += 1) {
        const path = `replayedIdleEstimates[${index}]`;
        const estimate = replayedValue[index];
        if (!isPlainRecord(estimate)) {
          return invalid(`.${path}`);
        }
        const estimateKeys = checkKeys(estimate, REPLAYED_ESTIMATE_KEYS, path);
        if (estimateKeys !== null) {
          return estimateKeys;
        }
        const comparisonId = readId(estimate, 'comparisonId', path);
        if (!comparisonId.ok) {
          return comparisonId;
        }
        const minutes = readNonNegativeNumber(estimate, 'replayedIdleSlotMinutes', path);
        if (!minutes.ok) {
          return minutes;
        }
        replayedEstimates.push({
          comparisonId: comparisonId.value,
          replayedIdleSlotMinutes: minutes.value,
        });
      }
    }

    const uniqueEstimates = uniqueIds(
      replayedEstimates.map((estimate) => estimate.comparisonId),
      'refuse',
      (index) => `replayedIdleEstimates[${index}].comparisonId`,
    );
    if (!uniqueEstimates.ok) {
      return uniqueEstimates;
    }

    const thresholdsValue = root['thresholds'];
    let thresholds: OrderingGateThresholds = DEFAULT_ORDERING_GATE_THRESHOLDS;
    if (thresholdsValue !== undefined) {
      if (!isPlainRecord(thresholdsValue)) {
        return invalid('.thresholds');
      }
      const thresholdKeys = checkKeys(thresholdsValue, ORDERING_GATE_THRESHOLD_KEYS, 'thresholds');
      if (thresholdKeys !== null) {
        return thresholdKeys;
      }
      const agreement = thresholdsValue['minAgreementRate'];
      const shadowDays = thresholdsValue['minShadowDays'];
      const parkDelta = thresholdsValue['maxParkRateDelta'];
      const fixDelta = thresholdsValue['maxFixRoundsDelta'];
      const overlapDelta = thresholdsValue['maxOverlapWaitsDelta'];
      if (agreement !== undefined) {
        const read = readNonNegativeNumber(thresholdsValue, 'minAgreementRate', 'thresholds');
        if (!read.ok) {
          return read;
        }
        if (read.value > 1) {
          return invalid('thresholds.minAgreementRate');
        }
      }
      if (shadowDays !== undefined) {
        const read = readNonNegativeNumber(thresholdsValue, 'minShadowDays', 'thresholds');
        if (!read.ok) {
          return read;
        }
      }
      if (parkDelta !== undefined) {
        const read = readNonNegativeNumber(thresholdsValue, 'maxParkRateDelta', 'thresholds');
        if (!read.ok) {
          return read;
        }
      }
      if (fixDelta !== undefined) {
        const read = readNonNegativeNumber(thresholdsValue, 'maxFixRoundsDelta', 'thresholds');
        if (!read.ok) {
          return read;
        }
      }
      if (overlapDelta !== undefined) {
        const read = readNonNegativeNumber(thresholdsValue, 'maxOverlapWaitsDelta', 'thresholds');
        if (!read.ok) {
          return read;
        }
      }
      thresholds = {
        minAgreementRate: agreement === undefined ? DEFAULT_ORDERING_GATE_THRESHOLDS.minAgreementRate : (agreement as number),
        minShadowDays: shadowDays === undefined ? DEFAULT_ORDERING_GATE_THRESHOLDS.minShadowDays : (shadowDays as number),
        maxParkRateDelta: parkDelta === undefined ? DEFAULT_ORDERING_GATE_THRESHOLDS.maxParkRateDelta : (parkDelta as number),
        maxFixRoundsDelta: fixDelta === undefined ? DEFAULT_ORDERING_GATE_THRESHOLDS.maxFixRoundsDelta : (fixDelta as number),
        maxOverlapWaitsDelta: overlapDelta === undefined
          ? DEFAULT_ORDERING_GATE_THRESHOLDS.maxOverlapWaitsDelta
          : (overlapDelta as number),
      };
    }

    const unknownTerms: string[] = [];
    for (const source of ['journal', 'runs', 'runJournal', 'workOrders', 'traces'] as const) {
      if (sources[source] === 'not-read') {
        unknownTerms.push(`source-not-read:${source}`);
      }
    }
    const incomplete = unknownTerms.length > 0;

    const windowDays = (toIso.ms - fromIso.ms) / MILLISECONDS_PER_DAY;
    const baselineDays = (baselineToIso.ms - baselineFromIso.ms) / MILLISECONDS_PER_DAY;

    const primaryReadable = sources.runs === 'read' && sources.runJournal === 'read' && sources.workOrders === 'read';
    const guardRailsReadable = primaryReadable && sources.traces === 'read';
    const journalReadable = sources.journal === 'read';

    const windowRuns = runs.filter((run) =>
      inWindow(run.endedAtMs ?? run.createdAtMs, fromIso.ms, toIso.ms),
    );
    const baselineRuns = runs.filter((run) =>
      inWindow(run.endedAtMs ?? run.createdAtMs, baselineFromIso.ms, baselineToIso.ms),
    );

    let mergedCount: number | null = null;
    let mergesPerDay: number | null = null;
    let baselineMergedCount: number | null = null;
    let baselineMergesPerDay: number | null = null;
    let deltaMergesPerDay: number | null = null;
    if (primaryReadable) {
      mergedCount = windowRuns.filter((run) => run.terminalState === 'merged').length;
      mergesPerDay = mergedCount / windowDays;
      baselineMergedCount = baselineRuns.filter((run) => run.terminalState === 'merged').length;
      baselineMergesPerDay = baselineMergedCount / baselineDays;
      deltaMergesPerDay = mergesPerDay - baselineMergesPerDay;
    }

    const windowEntries = entries.filter((entry) => inWindow(entry.recordedAtMs, fromIso.ms, toIso.ms));
    const windowComparisons = windowEntries.filter((entry) => entry.kind === 'comparison');
    const measuredEntries = windowComparisons.filter((entry) => entry.idleSlotMinutes !== null);
    const unknownIdleEntries = windowComparisons.filter((entry) => entry.idleSlotMinutes === null);

    let actualIdleSlotMinutes: number | null = null;
    let replayedIdleSlotMinutes: number | null = null;
    let comparisonCount: number | null = null;
    let measuredIdleCount: number | null = null;
    let unknownIdleCount: number | null = null;
    let inWave1Count: number | null = null;
    let totalStartedCount: number | null = null;
    let agreementRate: number | null = null;
    let agreementComparisonCount: number | null = null;
    let pinChangesCount: number | null = null;
    let startAttributionsTotal: number | null = null;
    let startAttributionsPinned: number | null = null;
    let startAttributionsComputed: number | null = null;
    if (journalReadable) {
      comparisonCount = windowComparisons.length;
      measuredIdleCount = measuredEntries.length;
      unknownIdleCount = unknownIdleEntries.length;
      if (measuredIdleCount > 0) {
        let measured = 0;
        for (const entry of measuredEntries) {
          measured += entry.idleSlotMinutes ?? 0;
        }
        actualIdleSlotMinutes = finiteOrNull(measured);
        // The replay is an estimate, and an estimate nobody made is unknown:
        // the total is known only when every measured comparison has one, and
        // otherwise stays null, never a partial sum and never zero.
        const estimateById = new Map(replayedEstimates.map((e) => [e.comparisonId, e.replayedIdleSlotMinutes]));
        let replayed = 0;
        let allKnown = true;
        for (const entry of measuredEntries) {
          const estimate = estimateById.get(entry.recordId);
          if (estimate === undefined) {
            allKnown = false;
            break;
          }
          replayed += estimate;
        }
        replayedIdleSlotMinutes = allKnown ? finiteOrNull(replayed) : null;
      }
      agreementComparisonCount = windowComparisons.length;
      let wave1 = 0;
      let started = 0;
      for (const entry of windowComparisons) {
        wave1 += entry.inWave1Count;
        started += entry.totalStartedCount;
      }
      inWave1Count = wave1;
      totalStartedCount = started;
      agreementRate = started > 0 ? wave1 / started : null;
      pinChangesCount = windowEntries.filter((entry) => entry.kind === 'pin-change').length;
      const attributions = windowEntries.filter((entry) => entry.kind === 'start-attribution');
      startAttributionsTotal = attributions.length;
      startAttributionsPinned = attributions.filter((entry) => entry.basis === 'pinned').length;
      startAttributionsComputed = attributions.filter((entry) => entry.basis === 'computed').length;
    }

    let laneCount: number | null = null;
    let parkRate: number | null = null;
    let baselineParkRate: number | null = null;
    let fixRoundsPerLane: number | null = null;
    let baselineFixRoundsPerLane: number | null = null;
    let overlapWaitsPerLane: number | null = null;
    let baselineOverlapWaitsPerLane: number | null = null;
    let anyWorse: boolean | null = null;
    if (guardRailsReadable) {
      laneCount = windowRuns.length;
      const baselineLaneCount = baselineRuns.length;
      if (laneCount > 0) {
        let parks = 0;
        let fixRounds = 0;
        let overlapWaits = 0;
        for (const run of windowRuns) {
          parks += run.parkCount;
          fixRounds += run.fixRounds;
          overlapWaits += run.overlapWaits;
        }
        parkRate = parks / laneCount;
        fixRoundsPerLane = fixRounds / laneCount;
        overlapWaitsPerLane = overlapWaits / laneCount;
      }
      if (baselineLaneCount > 0) {
        let parks = 0;
        let fixRounds = 0;
        let overlapWaits = 0;
        for (const run of baselineRuns) {
          parks += run.parkCount;
          fixRounds += run.fixRounds;
          overlapWaits += run.overlapWaits;
        }
        baselineParkRate = parks / baselineLaneCount;
        baselineFixRoundsPerLane = fixRounds / baselineLaneCount;
        baselineOverlapWaitsPerLane = overlapWaits / baselineLaneCount;
      }
      if (laneCount > 0 && baselineLaneCount > 0 && parkRate !== null && baselineParkRate !== null
        && fixRoundsPerLane !== null && baselineFixRoundsPerLane !== null
        && overlapWaitsPerLane !== null && baselineOverlapWaitsPerLane !== null) {
        anyWorse =
          parkRate > baselineParkRate + thresholds.maxParkRateDelta
          || fixRoundsPerLane > baselineFixRoundsPerLane + thresholds.maxFixRoundsDelta
          || overlapWaitsPerLane > baselineOverlapWaitsPerLane + thresholds.maxOverlapWaitsDelta;
      }
    }

    const reasons: string[] = [];
    let eligible: boolean | null = null;
    // Unknown never counts as fulfilled: a comparison with an unknown idle
    // total, or any non-finite derived value, leaves the gate undecided.
    if (!incomplete
      && unknownIdleCount === 0
      && agreementRate !== null
      && Number.isFinite(agreementRate)
      && actualIdleSlotMinutes !== null
      && replayedIdleSlotMinutes !== null
      && anyWorse !== null) {
      if (windowDays < thresholds.minShadowDays) {
        reasons.push('shadow-window-too-short');
      }
      if (agreementRate < thresholds.minAgreementRate) {
        reasons.push('agreement-below-threshold');
      }
      if (replayedIdleSlotMinutes > actualIdleSlotMinutes) {
        reasons.push('idle-slots-not-improved');
      }
      if (anyWorse === true) {
        if (parkRate !== null && baselineParkRate !== null
          && parkRate > baselineParkRate + thresholds.maxParkRateDelta) {
          reasons.push('guard-rail-park-rate-worse');
        }
        if (fixRoundsPerLane !== null && baselineFixRoundsPerLane !== null
          && fixRoundsPerLane > baselineFixRoundsPerLane + thresholds.maxFixRoundsDelta) {
          reasons.push('guard-rail-fix-rounds-worse');
        }
        if (overlapWaitsPerLane !== null && baselineOverlapWaitsPerLane !== null
          && overlapWaitsPerLane > baselineOverlapWaitsPerLane + thresholds.maxOverlapWaitsDelta) {
          reasons.push('guard-rail-overlap-waits-worse');
        }
      }
      eligible = reasons.length === 0;
    }

    const report: WorkOrderingMetricsReport = {
      projectId: projectId.value,
      incomplete,
      unknownTerms: Object.freeze(unknownTerms),
      primary: {
        mergedCount,
        mergesPerDay,
        baselineMergedCount,
        baselineMergesPerDay,
        deltaMergesPerDay,
        windowDays,
        baselineDays,
      },
      idleSlots: {
        actualIdleSlotMinutes,
        replayedIdleSlotMinutes,
        comparisonCount,
        measuredIdleCount,
        unknownIdleCount,
      },
      agreement: {
        inWave1Count,
        totalStartedCount,
        agreementRate,
        comparisonCount: agreementComparisonCount,
      },
      guardRails: {
        laneCount,
        parkRate,
        baselineParkRate,
        fixRoundsPerLane,
        baselineFixRoundsPerLane,
        overlapWaitsPerLane,
        baselineOverlapWaitsPerLane,
        anyWorse,
      },
      pinOverrides: {
        pinChangesCount,
        startAttributionsTotal,
        startAttributionsPinned,
        startAttributionsComputed,
      },
      phase3Gate: { eligible, reasons: Object.freeze(reasons) },
    };
    return { ok: true, report };
  } catch {
    return hostile(null);
  }
}
