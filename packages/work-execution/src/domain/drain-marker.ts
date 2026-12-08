/**
 * The drain marker: one record per scope that says the scope is draining, which
 * lifecycle operation drains it and why. The reader is pure: it never throws,
 * never echoes a value and never reads a clock. An unreadable marker is a
 * drain (fail closed), so `unknown` is never treated as clear.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { isLifecycleOperationId, isLifecycleReason, isLifecycleScope, type LifecycleScope } from './lifecycle-operation.js';
import { readExactPlainRecord } from './plain-record-reads.js';

export const DRAIN_MARKER_RECORD_VERSION = 1 as const;

export interface DrainMarkerRecord {
  readonly version: typeof DRAIN_MARKER_RECORD_VERSION;
  readonly scope: LifecycleScope;
  readonly operationId: string;
  /** When the marker was written; a zoned ISO time. */
  readonly writtenAtIso: string;
  readonly reason: string;
}

export type DrainMarkerReadError = 'untrusted-input' | 'invalid-record';

export type DrainMarkerRead =
  | { readonly ok: true; readonly record: DrainMarkerRecord }
  | { readonly ok: false; readonly error: DrainMarkerReadError };

const DRAIN_MARKER_KEYS: readonly string[] = ['version', 'scope', 'operationId', 'writtenAtIso', 'reason'];

const UNTRUSTED_INPUT: DrainMarkerRead = Object.freeze({ ok: false, error: 'untrusted-input' });
const INVALID_RECORD: DrainMarkerRead = Object.freeze({ ok: false, error: 'invalid-record' });

/**
 * Never throws, never echoes. The first operation is `snapshotPlainData`, so a
 * Proxy at any depth or an accessor is `untrusted-input` before any reflection
 * runs; the exact five keys are then read from the frozen snapshot. Cost:
 * bounded by the snapshot limits, then O(5) keys.
 */
export function readDrainMarkerRecord(input: unknown, isProxy: IsProxy): DrainMarkerRead {
  try {
    const snapshot = snapshotPlainData(input, isProxy);
    if (!snapshot.ok) {
      return UNTRUSTED_INPUT;
    }
    const fields = readExactPlainRecord(snapshot.value, DRAIN_MARKER_KEYS);
    if (fields === null) {
      return INVALID_RECORD;
    }
    const { version, scope, operationId, writtenAtIso, reason } = fields;
    if (
      version !== DRAIN_MARKER_RECORD_VERSION ||
      !isLifecycleScope(scope) ||
      !isLifecycleOperationId(operationId) ||
      !isZonedIsoDateTime(writtenAtIso) ||
      !isLifecycleReason(reason)
    ) {
      return INVALID_RECORD;
    }
    return {
      ok: true,
      record: Object.freeze({ version: DRAIN_MARKER_RECORD_VERSION, scope, operationId, writtenAtIso, reason }),
    };
  } catch {
    return INVALID_RECORD;
  }
}

/** What admission reads. `unknown` is a drain (fail closed). */
export type DrainMarkerState =
  | { readonly state: 'clear'; readonly record: null }
  | { readonly state: 'draining'; readonly record: DrainMarkerRecord }
  | { readonly state: 'unknown' };

/** True for `draining` and `unknown`; only `clear` is false. */
export function isDrainActive(state: DrainMarkerState): boolean {
  return state.state === 'draining' || state.state === 'unknown';
}
