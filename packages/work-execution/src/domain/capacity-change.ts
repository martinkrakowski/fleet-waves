/**
 * Capacity-change notices: the capacity the last plan assumed (`previous`) against the capacity now
 * (`current`), reduced to one fixed-code notice per host that differs and the assumed free slots
 * before and after. Pure and deterministic: no I/O, no clock, no input mutation, never throws. Untrusted
 * input is read once through the shared snapshot, and every refusal is the fixed `invalid-input` code;
 * no input string or key is echoed. Cost: `O(H log H)` for `H <= 64` hosts per snapshot, the bound being
 * enforced by the snapshot limits before any scan.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

export const CAPACITY_MAX_HOSTS = 64;
export const CAPACITY_MAX_LANES = 64;

export type CapacityNoticeCode =
  | 'host-added'
  | 'host-drained'
  | 'host-removed'
  | 'host-undrained'
  | 'lanes-changed';

/**
 * One changed host. `from` and `to` are the eligibility for `host-drained` and `host-undrained`, and the
 * `maxLanes` for `lanes-changed`; `host-added` is `null` to `maxLanes` and `host-removed` `maxLanes` to `null`.
 */
export interface CapacityNotice {
  readonly host: string;
  readonly code: CapacityNoticeCode;
  readonly from: boolean | number | null;
  readonly to: boolean | number | null;
}

export interface CapacityChange {
  readonly notices: readonly CapacityNotice[];
  /** Sum of `maxLanes` over the eligible hosts of `previous`. */
  readonly slotsBefore: number;
  /** Sum of `maxLanes` over the eligible hosts of `current`. */
  readonly slotsAfter: number;
}

export type CapacityChangeResult =
  | { readonly ok: true; readonly change: CapacityChange }
  | { readonly ok: false; readonly reason: 'invalid-input' };

interface HostCapacity {
  readonly eligible: boolean;
  readonly maxLanes: number;
}

type HostTable = ReadonlyMap<string, HostCapacity>;

const CAPACITY_LIMITS: PlainDataLimits = {
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: CAPACITY_MAX_HOSTS,
  maxNodes: 4096,
  maxStringLength: 256,
};

const INVALID_INPUT: CapacityChangeResult = Object.freeze({ ok: false, reason: 'invalid-input' });
const ENVELOPE_KEYS: readonly string[] = ['previous', 'current'];
const SNAPSHOT_KEYS: readonly string[] = ['hosts'];
const HOST_KEYS: readonly string[] = ['name', 'eligible', 'maxLanes'];

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `record` has exactly the own keys in `keys`. */
function hasExactKeys(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/** The hosts of one snapshot keyed by name, or null when anything about it is malformed or duplicated. */
function readHostTable(value: unknown): HostTable | null {
  if (!isRecord(value) || !hasExactKeys(value, SNAPSHOT_KEYS)) {
    return null;
  }
  const hosts = value.hosts;
  if (!Array.isArray(hosts) || hosts.length > CAPACITY_MAX_HOSTS) {
    return null;
  }
  const table = new Map<string, HostCapacity>();
  for (const host of hosts as readonly unknown[]) {
    if (!isRecord(host) || !hasExactKeys(host, HOST_KEYS)) {
      return null;
    }
    const { name, eligible, maxLanes } = host;
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      typeof eligible !== 'boolean' ||
      typeof maxLanes !== 'number' ||
      !Number.isInteger(maxLanes) ||
      maxLanes < 0 ||
      maxLanes > CAPACITY_MAX_LANES ||
      table.has(name)
    ) {
      return null;
    }
    table.set(name, { eligible, maxLanes });
  }
  return table;
}

function eligibleSlots(table: HostTable): number {
  let slots = 0;
  for (const host of table.values()) {
    if (host.eligible) {
      slots += host.maxLanes;
    }
  }
  return slots;
}

/** The one notice for a host present in both snapshots, or null when nothing changed. */
function noticeForPair(host: string, before: HostCapacity, after: HostCapacity): CapacityNotice | null {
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

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function compareNotices(left: CapacityNotice, right: CapacityNotice): number {
  return compareText(left.host, right.host) || compareText(left.code, right.code);
}

function buildNotices(previous: HostTable, current: HostTable): CapacityNotice[] {
  const notices: CapacityNotice[] = [];
  for (const [host, before] of previous) {
    const after = current.get(host);
    if (after === undefined) {
      notices.push({ host, code: 'host-removed', from: before.maxLanes, to: null });
      continue;
    }
    const notice = noticeForPair(host, before, after);
    if (notice !== null) {
      notices.push(notice);
    }
  }
  for (const [host, after] of current) {
    if (!previous.has(host)) {
      notices.push({ host, code: 'host-added', from: null, to: after.maxLanes });
    }
  }
  return notices.sort(compareNotices);
}

/**
 * Compares the capacity the last plan assumed with the capacity now. Input is `{ previous, current }`, each
 * `{ hosts: [{ name, eligible, maxLanes }] }` (`eligible` a boolean, `maxLanes` an integer 0..64, at most 64
 * uniquely named hosts per snapshot). An empty `previous.hosts` is not a refusal: every current host is
 * `host-added`. Refuses with `{ ok: false, reason: 'invalid-input' }` and never throws: `null`, `undefined`,
 * a non-record, a wrong type, an extra or missing or prototype-polluting key, an array hole, a Proxy, an
 * accessor, an enormous array, a duplicate host name, more than 64 hosts, or no `isProxy` detector.
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the domain may
 * not import it); without one the input cannot be shown to hold no Proxy, so it is refused.
 */
export function detectCapacityChange(input: unknown, isProxy?: IsProxy): CapacityChangeResult {
  try {
    if (typeof isProxy !== 'function') {
      return INVALID_INPUT;
    }
    const snapshot = snapshotPlainData(input, isProxy, CAPACITY_LIMITS);
    if (!snapshot.ok) {
      return INVALID_INPUT;
    }
    const envelope = snapshot.value;
    if (!isRecord(envelope) || !hasExactKeys(envelope, ENVELOPE_KEYS)) {
      return INVALID_INPUT;
    }
    const previous = readHostTable(envelope.previous);
    const current = readHostTable(envelope.current);
    if (previous === null || current === null) {
      return INVALID_INPUT;
    }
    return {
      ok: true,
      change: {
        notices: buildNotices(previous, current),
        slotsBefore: eligibleSlots(previous),
        slotsAfter: eligibleSlots(current),
      },
    };
  } catch {
    return INVALID_INPUT;
  }
}
