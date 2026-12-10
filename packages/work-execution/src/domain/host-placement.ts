/**
 * FC8C: pure host placement decider. Given known execution hosts and a start
 * request, either choose an eligible host with a free slot (`placed`), park
 * the run as `no-capacity` (`parked`, holding no slot or reservation), or
 * refuse malformed or hostile input (`refused` with a field-naming reason
 * that never echoes a value). Domain-only: no port, no adapter, no
 * persistence, no clock read, no randomness, no I/O. Hostile inputs are read
 * through the shared descriptor-based readers, so no getter and no Proxy
 * `get` trap ever runs.
 */

import {
  readBoundedDenseArray,
  readPlainRecordWithOptionalKeys,
  snapshotPlainDataRecord,
} from './plain-record-reads.js';

/** Hard cap on how many hosts a single placement request may carry. */
export const MAX_PLACEMENT_HOSTS = 1000;

/** Rank assumed for a host that declares none; lower ranks are preferred. */
const DEFAULT_HOST_RANK = 100;

/** One known execution host and its slot accounting. */
export interface HostPlacementCandidate {
  readonly hostId: string;
  readonly maxSlots: number;
  readonly usedSlots: number;
  readonly schedulable: boolean;
  /** Integer 0..1000; lower is preferred. Defaults to 100 when omitted. */
  readonly rank?: number;
}

/** The start request naming the run and an optional preferred host. */
export interface HostPlacementRequest {
  readonly runId: string;
  readonly preferredHostId?: string;
  /** The host of the previous first reservation; the round-robin starts after it. */
  readonly cursor?: string | null;
}

/** Typed outcome: placed on a host, parked for no capacity, or refused. */
export type HostPlacementDecision =
  | { readonly outcome: 'placed'; readonly hostId: string }
  | { readonly outcome: 'parked'; readonly reason: 'no-capacity' }
  | { readonly outcome: 'refused'; readonly reason: string };

/** A non-empty trimmed string. */
function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

/**
 * O(1) pre-gate: the raw array's `length` when it is a genuine array whose
 * own plain data `length` is a finite number `> cap` (including
 * `>= 2**32 - 1`), else null when the array is invalid for the gate's own
 * reasons. Reads only the `length` descriptor — no key enumeration, no
 * per-element copy — so the too-many-entries refusal can be issued before
 * `readBoundedDenseArray` copies anything.
 */
function peekOverlongArrayLength(value: unknown, cap: number): boolean {
  let isArray: boolean;
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    isArray = Array.isArray(value);
    lengthDescriptor = isArray ? Object.getOwnPropertyDescriptor(value, 'length') : undefined;
  } catch {
    return false;
  }
  if (
    !isArray ||
    lengthDescriptor === undefined ||
    lengthDescriptor.get !== undefined ||
    lengthDescriptor.set !== undefined ||
    typeof lengthDescriptor.value !== 'number'
  ) {
    return false;
  }
  const length = lengthDescriptor.value;
  return Number.isFinite(length) && length > cap;
}

/** Refusal outcome. */
function refused(reason: string): HostPlacementDecision {
  return { outcome: 'refused', reason };
}

/** Internal validated shape of one host candidate. */
interface ValidatedHost {
  readonly hostId: string;
  readonly maxSlots: number;
  readonly usedSlots: number;
  readonly schedulable: boolean;
  readonly rank: number;
}

/** Everything validation proved about the input. */
interface ValidatedInput {
  readonly runId: string;
  readonly preferredHostId: string | null;
  readonly cursor: string | null;
  readonly hosts: readonly ValidatedHost[];
}

/**
 * Validate the whole hostile input through descriptor-based readers. Returns
 * the refusal reason on failure, or the validated internal shape. Never
 * invokes a getter or a Proxy `get` trap; any trap throw is caught by the
 * caller and mapped to the typed refusal of the outermost path.
 */
function validateHostPlacement(
  hosts: unknown,
  request: unknown,
): { readonly ok: true; readonly value: ValidatedInput } | { readonly ok: false; readonly reason: string } {
  // O(1) length pre-gate before any key enumeration: a genuine array whose
  // own plain data `length` exceeds the cap (including `>= 2**32 - 1`) is
  // refused as too-many-entries without copying anything. A Proxy throwing
  // on the `length` descriptor read is refused as invalid hosts.
  let overlong: boolean;
  try {
    overlong = peekOverlongArrayLength(hosts, MAX_PLACEMENT_HOSTS);
  } catch {
    return { ok: false, reason: 'hosts:invalid' };
  }
  if (overlong) {
    return { ok: false, reason: 'hosts:too-many-entries' };
  }
  let bounded: ReturnType<typeof readBoundedDenseArray>;
  try {
    bounded = readBoundedDenseArray(hosts, MAX_PLACEMENT_HOSTS);
  } catch {
    return { ok: false, reason: 'hosts:invalid' };
  }
  if (bounded === null) {
    return { ok: false, reason: 'hosts:invalid' };
  }

  let requestSnapshot: ReturnType<typeof snapshotPlainDataRecord>;
  try {
    requestSnapshot = snapshotPlainDataRecord(request);
  } catch {
    return { ok: false, reason: 'request:invalid' };
  }
  if (requestSnapshot === null) {
    // A non-plain request, an enumerable getter, or a prototype-polluting
    // key: refused without ever invoking the getter.
    return { ok: false, reason: 'request:invalid' };
  }
  if (!Object.hasOwn(requestSnapshot, 'runId')) {
    return { ok: false, reason: 'request.runId:invalid' };
  }
  let requestRecord: ReturnType<typeof readPlainRecordWithOptionalKeys>;
  try {
    requestRecord = readPlainRecordWithOptionalKeys(request, ['runId'], ['preferredHostId', 'cursor']);
  } catch {
    return { ok: false, reason: 'request:invalid' };
  }
  if (requestRecord === null) {
    // A symbol key or an unknown extra key.
    return { ok: false, reason: 'request:invalid' };
  }
  const runId = requestSnapshot.runId;
  if (!isNonEmptyTrimmedString(runId)) {
    return { ok: false, reason: 'request.runId:invalid' };
  }
  const preferredRaw = requestSnapshot.preferredHostId;
  if (preferredRaw !== undefined && !isNonEmptyTrimmedString(preferredRaw)) {
    return { ok: false, reason: 'request.preferredHostId:invalid' };
  }
  const cursorRaw = requestSnapshot.cursor;
  if (cursorRaw !== undefined && cursorRaw !== null && typeof cursorRaw !== 'string') {
    return { ok: false, reason: 'request.cursor:invalid' };
  }
  // A missing, null, or blank cursor is the same as no cursor; an unknown
  // cursor is resolved during selection, so neither is refused here.
  const cursor = typeof cursorRaw === 'string' && cursorRaw.trim() !== '' ? cursorRaw : null;

  const hostIds = new Set<string>();
  const validatedHosts: ValidatedHost[] = [];
  for (let index = 0; index < bounded.length; index += 1) {
    const rawHost = bounded.array[index];
    let hostSnapshot: ReturnType<typeof snapshotPlainDataRecord>;
    let hostRecord: ReturnType<typeof readPlainRecordWithOptionalKeys>;
    try {
      hostRecord = readPlainRecordWithOptionalKeys(
        rawHost,
        ['hostId', 'maxSlots', 'usedSlots', 'schedulable'],
        ['rank'],
      );
      hostSnapshot = snapshotPlainDataRecord(rawHost);
    } catch {
      // A revoked or lying Proxy throwing on any reflection read of this
      // entry is mapped to the per-index refusal.
      return { ok: false, reason: `hosts[${index}]:invalid-record` };
    }
    if (hostRecord === null || hostSnapshot === null) {
      // A malformed shape or an enumerable getter (never invoked).
      return { ok: false, reason: `hosts[${index}]:invalid-record` };
    }
    const hostId = hostSnapshot.hostId;
    if (!isNonEmptyTrimmedString(hostId)) {
      return { ok: false, reason: `hosts[${index}].hostId:invalid` };
    }
    if (hostIds.has(hostId)) {
      return { ok: false, reason: 'hosts.hostId:duplicate' };
    }
    hostIds.add(hostId);
    const rawMaxSlots = hostSnapshot.maxSlots;
    if (typeof rawMaxSlots !== 'number' || !Number.isSafeInteger(rawMaxSlots) || rawMaxSlots < 0) {
      return { ok: false, reason: `hosts[${index}].maxSlots:invalid` };
    }
    const maxSlots: number = rawMaxSlots;
    const rawUsedSlots = hostSnapshot.usedSlots;
    if (typeof rawUsedSlots !== 'number' || !Number.isSafeInteger(rawUsedSlots) || rawUsedSlots < 0) {
      return { ok: false, reason: `hosts[${index}].usedSlots:invalid` };
    }
    const usedSlots: number = rawUsedSlots;
    if (usedSlots > maxSlots) {
      return { ok: false, reason: `hosts[${index}].usedSlots:exceeds-maxSlots` };
    }
    const schedulable = hostSnapshot.schedulable;
    if (typeof schedulable !== 'boolean') {
      return { ok: false, reason: `hosts[${index}].schedulable:invalid` };
    }
    const rawRank = hostSnapshot.rank === undefined ? DEFAULT_HOST_RANK : hostSnapshot.rank;
    if (typeof rawRank !== 'number' || !Number.isInteger(rawRank) || rawRank < 0 || rawRank > 1000) {
      return { ok: false, reason: `hosts[${index}].rank:invalid` };
    }
    validatedHosts.push({
      hostId,
      maxSlots,
      usedSlots,
      schedulable,
      rank: rawRank,
    });
  }

  return {
    ok: true,
    value: {
      runId,
      preferredHostId: preferredRaw === undefined ? null : preferredRaw,
      cursor,
      hosts: validatedHosts,
    },
  };
}

/**
 * Decide the host placement for one start request. Hostile inputs are
 * refused with a typed reason naming the field and failure kind (never
 * echoing a value); no getter or Proxy `get` trap ever runs; neither input
 * is ever mutated. The decision is O(n) over the hosts n <=
 * MAX_PLACEMENT_HOSTS, plus the accepted O(K) engine bound for the
 * `Reflect.ownKeys` calls inside the shared readers.
 */
export function decideHostPlacement(hosts: unknown, request: unknown): HostPlacementDecision {
  try {
    const validated = validateHostPlacement(hosts, request);
    if (!validated.ok) {
      return refused(validated.reason);
    }
    const { hosts: validatedHosts, preferredHostId, cursor } = validated.value;

    const isEligible = (host: ValidatedHost): boolean => host.schedulable && host.usedSlots < host.maxSlots;
    const eligible = validatedHosts.filter(isEligible);
    if (eligible.length === 0) {
      return { outcome: 'parked', reason: 'no-capacity' };
    }

    if (preferredHostId !== null) {
      const preferred = eligible.find((host) => host.hostId === preferredHostId);
      if (preferred !== undefined) {
        return { outcome: 'placed', hostId: preferred.hostId };
      }
    }

    // Round-robin over the lowest-rank eligible hosts, in declared order. The
    // pool keeps the declaration order of `hosts`, never hostId order.
    const minRank = Math.min(...eligible.map((host) => host.rank));
    const pool = validatedHosts.filter((host) => isEligible(host) && host.rank === minRank);
    const cursorIndex = cursor === null ? -1 : validatedHosts.findIndex((host) => host.hostId === cursor);
    if (cursorIndex === -1) {
      return { outcome: 'placed', hostId: pool[0].hostId };
    }
    for (let offset = 1; offset <= validatedHosts.length; offset += 1) {
      const host = validatedHosts[(cursorIndex + offset) % validatedHosts.length];
      if (isEligible(host) && host.rank === minRank) {
        return { outcome: 'placed', hostId: host.hostId };
      }
    }
    return { outcome: 'placed', hostId: pool[0].hostId };
  } catch {
    // A revoked or lying Proxy that throws anywhere along the read path is
    // mapped to the typed refusal; a Proxy that lies consistently in every
    // trap is the accepted residual.
    return refused('hosts:invalid');
  }
}
