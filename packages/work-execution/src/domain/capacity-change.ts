/**
 * WUO8: the pure detector of a capacity change — the capacity the last plan assumed against the
 * capacity now. On 2026-12-15 solstice returned at 15:04 and the orchestrator still believed it was
 * drained at 17:20; this unit is the detector for that. It notices and it does nothing else: no
 * attention item is raised here, no file is written, no installation is read.
 *
 * Pure: no I/O, no clock, no randomness, never throws, never mutates its input. The untrusted input
 * is read exactly once, through `snapshotPlainData`; every later read is of that frozen snapshot, so
 * no getter and no Proxy trap runs. Every refusal is the fixed typed result
 * `{ ok: false, reason: 'invalid-input' }`: no input string, key or value is ever echoed.
 *
 * Cost: `O(H log H)` for `H <= 64` hosts per snapshot, the bound being enforced by the snapshot limits
 * before any scan.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';

/** The hosts one capacity snapshot may name. */
export const CAPACITY_MAX_HOSTS = 64;

/** The lanes one host may offer. */
export const CAPACITY_MAX_LANES = 64;

/** The fixed codes a capacity notice carries; no notice carries free text. */
export type CapacityNoticeCode =
  | 'host-added'
  | 'host-drained'
  | 'host-removed'
  | 'host-undrained'
  | 'lanes-changed';

/**
 * One changed host. `from` and `to` are the eligibility for `host-drained` and `host-undrained`, and
 * the `maxLanes` for `lanes-changed`, `host-added` and `host-removed`; the side a host is absent from
 * is null.
 */
export interface CapacityNotice {
  readonly host: string;
  readonly code: CapacityNoticeCode;
  readonly from: boolean | number | null;
  readonly to: boolean | number | null;
}

/** The notices of one capacity change and the free slots before and after it. */
export interface CapacityChange {
  readonly notices: readonly CapacityNotice[];
  /** The free slots the last plan assumed: the `maxLanes` of the eligible hosts of `previous`. */
  readonly slotsBefore: number;
  /** The free slots now: the `maxLanes` of the eligible hosts of `current`. */
  readonly slotsAfter: number;
}

/** The typed outcome: the change, or the one refusal code. */
export type CapacityChangeResult =
  | { readonly ok: true; readonly change: CapacityChange }
  | { readonly ok: false; readonly reason: 'invalid-input' };

/** What one host of one capacity snapshot declares. */
interface HostCapacity {
  readonly name: string;
  readonly eligible: boolean;
  readonly maxLanes: number;
}

/**
 * The bounds of the one snapshot: an envelope of two snapshots of at most 64 hosts each, every host
 * three keys, a host name no longer than 256 characters, and a shape no deeper than the envelope,
 * the snapshot, the host array and the host record.
 */
const CAPACITY_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: CAPACITY_MAX_HOSTS,
  maxNodes: 4096,
  maxStringLength: 256,
});

/** The one refusal: a fixed code, never an echo of the input. */
const INVALID: CapacityChangeResult = Object.freeze({ ok: false, reason: 'invalid-input' });

const ENVELOPE_KEYS: readonly string[] = ['previous', 'current'];
const SNAPSHOT_KEYS: readonly string[] = ['hosts'];
const HOST_KEYS: readonly string[] = ['name', 'eligible', 'maxLanes'];

/**
 * What one host declares, or null when the host is malformed: a name that is not a non-empty string,
 * an eligibility that is not a boolean, or a lane count that is not an integer in `0..64`.
 */
function readHostCapacity(value: unknown): HostCapacity | null {
  const record = readExactPlainRecord(value, HOST_KEYS);
  if (record === null) {
    return null;
  }
  const { name, eligible, maxLanes } = record;
  if (typeof name !== 'string' || name.length === 0 || typeof eligible !== 'boolean') {
    return null;
  }
  if (
    typeof maxLanes !== 'number'
    || !Number.isInteger(maxLanes)
    || maxLanes < 0
    || maxLanes > CAPACITY_MAX_LANES
  ) {
    return null;
  }
  return { name, eligible, maxLanes };
}

/**
 * The hosts of one capacity snapshot keyed by name, or null when the snapshot is malformed: a host
 * that does not declare exactly the three fields, or a name two hosts of one snapshot share.
 */
function readHostTable(value: unknown): ReadonlyMap<string, HostCapacity> | null {
  const snapshot = readExactPlainRecord(value, SNAPSHOT_KEYS);
  if (snapshot === null) {
    return null;
  }
  const hosts = readBoundedDenseArray(snapshot.hosts, CAPACITY_MAX_HOSTS);
  if (hosts === null) {
    return null;
  }
  const table = new Map<string, HostCapacity>();
  for (const item of hosts.array) {
    const capacity = readHostCapacity(item);
    if (capacity === null || table.has(capacity.name)) {
      return null;
    }
    table.set(capacity.name, capacity);
  }
  return table;
}

/**
 * The notice for a host both snapshots name, or null when its capacity did not change. An eligibility
 * change is the notice: a host that was drained and is eligible again is one undrain, not a drain and
 * a lane change.
 */
function noticeForChangedHost(host: string, before: HostCapacity, after: HostCapacity): CapacityNotice | null {
  if (before.eligible !== after.eligible) {
    return {
      host,
      code: after.eligible ? 'host-undrained' : 'host-drained',
      from: before.eligible,
      to: after.eligible,
    };
  }
  if (before.maxLanes !== after.maxLanes) {
    return { host, code: 'lanes-changed', from: before.maxLanes, to: after.maxLanes };
  }
  return null;
}

/** Notices are ordered by host name and then by code, both in code-unit order. */
function compareNotices(left: CapacityNotice, right: CapacityNotice): number {
  if (left.host !== right.host) {
    return left.host < right.host ? -1 : 1;
  }
  if (left.code !== right.code) {
    return left.code < right.code ? -1 : 1;
  }
  return 0;
}

/** The free slots a snapshot assumes: the `maxLanes` of every eligible host. */
function assumedFreeSlots(table: ReadonlyMap<string, HostCapacity>): number {
  let slots = 0;
  for (const host of table.values()) {
    if (host.eligible) {
      slots += host.maxLanes;
    }
  }
  return slots;
}

/**
 * The notices of the change from the capacity the last plan assumed to the capacity now, and the free
 * slots before and after it. The input is `{ previous, current }`, each `{ hosts }` where `hosts` is an
 * array of `{ name, eligible, maxLanes }` (`eligible` a boolean, `maxLanes` an integer in `0..64`, at
 * most 64 uniquely named hosts per snapshot). An empty `previous.hosts` is no earlier plan, not a
 * refusal: every current host is reported as `host-added`.
 *
 * Refuses with `{ ok: false, reason: 'invalid-input' }` and never throws: `null`, `undefined`, a
 * non-record, a wrong type, an extra, missing or prototype-polluting key, an array hole, a Proxy, an
 * accessor, an enormous array, a duplicate host name, more than 64 hosts, or no `isProxy` detector.
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the domain
 * may not import it); without one the input cannot be shown to hold no Proxy, so it is refused.
 */
export function detectCapacityChange(input: unknown, isProxy?: IsProxy): CapacityChangeResult {
  try {
    if (typeof isProxy !== 'function') {
      return INVALID;
    }
    const snapshot = snapshotPlainData(input, isProxy, CAPACITY_LIMITS);
    if (!snapshot.ok) {
      return INVALID;
    }
    const envelope = readExactPlainRecord(snapshot.value, ENVELOPE_KEYS);
    if (envelope === null) {
      return INVALID;
    }
    const previous = readHostTable(envelope.previous);
    const current = readHostTable(envelope.current);
    if (previous === null || current === null) {
      return INVALID;
    }
    const notices: CapacityNotice[] = [];
    for (const [name, before] of previous) {
      const after = current.get(name);
      if (after === undefined) {
        notices.push(Object.freeze({ host: name, code: 'host-removed', from: before.maxLanes, to: null }));
        continue;
      }
      const notice = noticeForChangedHost(name, before, after);
      if (notice !== null) {
        notices.push(Object.freeze(notice));
      }
    }
    for (const [name, after] of current) {
      if (!previous.has(name)) {
        notices.push(Object.freeze({ host: name, code: 'host-added', from: null, to: after.maxLanes }));
      }
    }
    notices.sort(compareNotices);
    const change: CapacityChange = Object.freeze({
      notices: Object.freeze(notices),
      slotsBefore: assumedFreeSlots(previous),
      slotsAfter: assumedFreeSlots(current),
    });
    return Object.freeze({ ok: true, change });
  } catch {
    return INVALID;
  }
}
