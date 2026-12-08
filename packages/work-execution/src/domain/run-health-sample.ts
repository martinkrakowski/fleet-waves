/**
 * One run-health sample: a point-in-time reading of a lane run (its state, how long it has been
 * there, whether its gate job and session are alive, whether its worktree is dirty, its seat and
 * cost). Every fact the sampler could not learn is `null`, never `false` or `0`: unknown is not a
 * negative reading. The reader is pure: it never throws, never echoes a value and never reads a
 * clock. Untrusted input is read ONCE through `snapshotPlainData` with bounded limits; every later
 * read uses the frozen snapshot.
 */

import { snapshotPlainData, type IsProxy, type PlainDataRefusalReason } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import { LANE_RUN_STATES, type LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** A run-health log file larger than this is compacted. */
export const RUN_HEALTH_COMPACT_BYTES = 65_536;
/** Compaction keeps the newest this many valid samples. */
export const RUN_HEALTH_COMPACT_LINES = 200;
/** A run-health log whose last write is older than this is pruned, whatever the run's state. */
export const RUN_HEALTH_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

export interface RunHealthSample {
  readonly runId: string;
  readonly atIso: string;
  readonly state: LaneRunStateValue;
  readonly step: string | null;
  readonly minutesInState: number | null;
  readonly lastProgressAtIso: string | null;
  readonly gateJobAlive: boolean | null;
  readonly sessionAlive: boolean | null;
  readonly worktreeDirty: boolean | null;
  readonly seat: string | null;
  readonly costUsd: number | null;
}

export type RunHealthSampleRead =
  | { readonly ok: true; readonly sample: RunHealthSample }
  | { readonly ok: false; readonly reason: 'malformed' | 'hostile' };

const SAMPLE_KEYS: readonly string[] = [
  'runId', 'atIso', 'state', 'step', 'minutesInState', 'lastProgressAtIso',
  'gateJobAlive', 'sessionAlive', 'worktreeDirty', 'seat', 'costUsd',
];

const SAMPLE_LIMITS = { maxDepth: 2, maxKeys: 16, maxArrayLength: 1024, maxNodes: 4096, maxStringLength: 1024 } as const;

const STEP_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEAT_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;
const MAX_MINUTES_IN_STATE = 1_000_000;
const MAX_COST_USD = 100_000;

// The limits are this module's own constants, so `invalid-limits` can only mean the injected
// detector threw on, or flagged, them first: a hostile detector, not a malformed sample.
const HOSTILE_REASONS: ReadonlySet<PlainDataRefusalReason> = new Set<PlainDataRefusalReason>([
  'proxy', 'accessor', 'not-enumerable', 'symbol-key', 'detector-threw', 'hostile', 'invalid-limits',
]);

const STATE_VALUES: readonly string[] = LANE_RUN_STATES;

function boundedNumber(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max && !Object.is(value, -0);
}

function nullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean';
}

/**
 * Never throws, never echoes: exactly the 11 keys, each with its declared type and range.
 * A Proxy, accessor, hidden key or throwing detector is `hostile`; every other refusal is `malformed`.
 */
export function readRunHealthSample(input: unknown, isProxy: IsProxy): RunHealthSampleRead {
  try {
    const snapshot = snapshotPlainData(input, isProxy, SAMPLE_LIMITS);
    if (!snapshot.ok) {
      return { ok: false, reason: HOSTILE_REASONS.has(snapshot.reason) ? 'hostile' : 'malformed' };
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { ok: false, reason: 'malformed' };
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== SAMPLE_KEYS.length || !SAMPLE_KEYS.every((key) => keys.includes(key))) {
      return { ok: false, reason: 'malformed' };
    }
    const { runId, atIso, state, step, minutesInState, lastProgressAtIso, gateJobAlive, sessionAlive, worktreeDirty, seat, costUsd } = record;
    if (
      typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)
      || !isZonedIsoDateTime(atIso)
      || typeof state !== 'string' || !STATE_VALUES.includes(state)
      || !(step === null || (typeof step === 'string' && STEP_PATTERN.test(step)))
      || !(minutesInState === null || boundedNumber(minutesInState, MAX_MINUTES_IN_STATE))
      || !(lastProgressAtIso === null || isZonedIsoDateTime(lastProgressAtIso))
      || !nullableBoolean(gateJobAlive)
      || !nullableBoolean(sessionAlive)
      || !nullableBoolean(worktreeDirty)
      || !(seat === null || (typeof seat === 'string' && SEAT_PATTERN.test(seat)))
      || !(costUsd === null || boundedNumber(costUsd, MAX_COST_USD))
    ) {
      return { ok: false, reason: 'malformed' };
    }
    return {
      ok: true,
      sample: {
        runId,
        atIso,
        state: state as LaneRunStateValue,
        step,
        minutesInState,
        lastProgressAtIso,
        gateJobAlive,
        sessionAlive,
        worktreeDirty,
        seat,
        costUsd,
      },
    };
  } catch {
    return { ok: false, reason: 'hostile' };
  }
}
