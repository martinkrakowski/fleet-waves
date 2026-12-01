/**
 * The drain marker (LCY2A23): one record per scope that says a drain
 * operation is in progress, plus the three-state view the callers read. The
 * reader is pure: it never throws, never echoes a value and never reads a
 * clock. Untrusted input is read once through the shared snapshot, so no
 * getter, no array hole and no Proxy trap — transparent or throwing — ever
 * runs. No ports or adapters here (LCY2A24).
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { readExactPlainRecord } from './plain-record-reads.js';
import {
  isLifecycleOperationId,
  isLifecycleReason,
  isLifecycleScope,
  type LifecycleScope,
} from './lifecycle-operation.js';

/** The record version this reader accepts. */
export const DRAIN_MARKER_RECORD_VERSION = 1 as const;

/** The drain marker itself: which operation is draining, when and why. */
export interface DrainMarkerRecord {
  readonly version: typeof DRAIN_MARKER_RECORD_VERSION;
  readonly scope: LifecycleScope;
  /** The ULID of the lifecycle operation the marker belongs to. */
  readonly operationId: string;
  /** When the marker was written; a zoned ISO time, normalised with toISOString(). */
  readonly writtenAtIso: string;
  readonly reason: string;
}

export type DrainMarkerRead =
  | { readonly ok: true; readonly record: DrainMarkerRecord }
  | { readonly ok: false; readonly error: string };

const DRAIN_MARKER_KEYS: readonly string[] = [
  'version',
  'scope',
  'operationId',
  'writtenAtIso',
  'reason',
];

/**
 * Never throws, never echoes: the FIRST operation on `input` is the shared
 * snapshot with the injected detector, so a Proxy — transparent or throwing —
 * is refused as `untrusted-input` before any reflection runs and with zero
 * trap calls at any depth. Only the snapshot value is then validated with the
 * descriptor-based `readExactPlainRecord` and the validators shared with the
 * lifecycle operation record. Cost: `snapshotPlainData`'s default limits
 * bound the work.
 */
export function readDrainMarkerRecord(input: unknown, isProxy: IsProxy): DrainMarkerRead {
  try {
    const snap = snapshotPlainData(input, isProxy);
    if (!snap.ok) {
      return { ok: false, error: 'untrusted-input' };
    }
    const raw = readExactPlainRecord(snap.value, DRAIN_MARKER_KEYS);
    if (raw === null) {
      return {
        ok: false,
        error: 'DrainMarker must be a record with exactly version, scope, operationId, writtenAtIso and reason',
      };
    }
    if (raw['version'] !== DRAIN_MARKER_RECORD_VERSION) {
      return { ok: false, error: 'DrainMarker version must be 1' };
    }
    if (!isLifecycleScope(raw['scope'])) {
      return {
        ok: false,
        error: 'DrainMarker scope must be installation, conductor, train, host:<name> or container:<name>',
      };
    }
    if (!isLifecycleOperationId(raw['operationId'])) {
      return { ok: false, error: 'DrainMarker operationId must be a ULID' };
    }
    if (!isZonedIsoDateTime(raw['writtenAtIso'])) {
      return { ok: false, error: 'DrainMarker writtenAtIso must be an ISO-8601 time with a zone' };
    }
    if (!isLifecycleReason(raw['reason'])) {
      return {
        ok: false,
        error:
          'DrainMarker reason must be a trimmed non-empty string of at most 256 characters without control characters',
      };
    }
    return {
      ok: true,
      record: {
        version: DRAIN_MARKER_RECORD_VERSION,
        scope: raw['scope'],
        operationId: raw['operationId'] as string,
        writtenAtIso: raw['writtenAtIso'] as string,
        reason: raw['reason'] as string,
      },
    };
  } catch {
    return { ok: false, error: 'DrainMarker input could not be read' };
  }
}

/** What the callers read: no marker, an in-progress drain, or an unreadable marker. */
export type DrainMarkerState =
  | { readonly state: 'clear'; readonly record: null }
  | { readonly state: 'draining'; readonly record: DrainMarkerRecord }
  | { readonly state: 'unknown' };

/** True for `draining` and `unknown`; `unknown` is never treated as clear. */
export function isDrainActive(state: DrainMarkerState): boolean {
  return state.state === 'draining' || state.state === 'unknown';
}
