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

/** The rank of a host that declares none. */
const DEFAULT_HOST_RANK = 100;

/** One known execution host and its slot accounting. */
export interface HostPlacementCandidate {
  readonly hostId: string;
  readonly maxSlots: number;
  readonly usedSlots: number;
  readonly schedulable: boolean;
  /** Scheduling rank, an integer 0..1000, lower preferred; 100 when omitted. */
  readonly rank?: number;
}

/** The start request naming the run and an optional preferred host. */
export interface HostPlacementRequest {
  readonly runId: string;
  readonly preferredHostId?: string;
  /**
   * The host of the previous first reservation; the turn passes to the next
   * eligible host after it. Missing, blank or unknown starts at the first.
   */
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

/** Refusal decision returned by a validation helper; never echoes a value. */
type ValidationFailure = { readonly ok: false; readonly reason: string };

/** A helper's decision: a validated result or a typed refusal. */
type ValidationResult<T> = { readonly ok: true; readonly value: T } | ValidationFailure;

/**
 * Read and bound the hosts array before any request field is inspected.
 * Returns `undefined` only when it cannot decide; the caller fails closed.
 */
function readHostsArray(
  hosts: unknown,
): ValidationResult<NonNullable<ReturnType<typeof readBoundedDenseArray>>> | undefined {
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
  return { ok: true, value: bounded };
}

/** Snapshot the request through descriptors, without invoking any getter. */
function readRequestSnapshot(
  request: unknown,
): ValidationResult<Record<string, unknown>> | undefined {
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
  return { ok: true, value: requestSnapshot };
}

/** Check the request's own keys and allowed shape in the original read order. */
function checkRequestShape(
  request: unknown,
  requestSnapshot: Record<string, unknown>,
): ValidationFailure | undefined {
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
  return undefined;
}

/** Validate the request's field values in their original read order. */
function validateRequestFields(
  requestSnapshot: Record<string, unknown>,
):
  | ValidationResult<{
      readonly runId: string;
      readonly preferredHostId: string | null;
      readonly cursor: string | null;
    }>
  | undefined {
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
  return {
    ok: true,
    value: {
      runId,
      preferredHostId: preferredRaw === undefined ? null : preferredRaw,
      cursor: typeof cursorRaw === 'string' ? cursorRaw : null,
    },
  };
}

/** Read and validate one host entry in the original field read order. */
function validateHostEntry(
  rawHost: unknown,
  index: number,
  hostIds: Set<string>,
): ValidationResult<ValidatedHost> | undefined {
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
  const rank = hostSnapshot.rank === undefined ? DEFAULT_HOST_RANK : hostSnapshot.rank;
  if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 0 || rank > 1000) {
    return { ok: false, reason: `hosts[${index}].rank:invalid` };
  }
  return { ok: true, value: { hostId, maxSlots, usedSlots, schedulable, rank } };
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
  const boundedRead = readHostsArray(hosts);
  if (boundedRead === undefined) {
    return { ok: false, reason: 'hosts:invalid' };
  }
  if (!boundedRead.ok) {
    return boundedRead;
  }
  const bounded = boundedRead.value;

  const snapshotRead = readRequestSnapshot(request);
  if (snapshotRead === undefined) {
    return { ok: false, reason: 'request:invalid' };
  }
  if (!snapshotRead.ok) {
    return snapshotRead;
  }
  const requestSnapshot = snapshotRead.value;

  const shapeFailure = checkRequestShape(request, requestSnapshot);
  if (shapeFailure !== undefined) {
    return shapeFailure;
  }
  const fieldsRead = validateRequestFields(requestSnapshot);
  if (fieldsRead === undefined) {
    return { ok: false, reason: 'request:invalid' };
  }
  if (!fieldsRead.ok) {
    return fieldsRead;
  }
  const { runId, preferredHostId, cursor } = fieldsRead.value;

  const hostIds = new Set<string>();
  const validatedHosts: ValidatedHost[] = [];
  for (let index = 0; index < bounded.length; index += 1) {
    const hostRead = validateHostEntry(bounded.array[index], index, hostIds);
    if (hostRead === undefined) {
      return { ok: false, reason: `hosts[${index}]:invalid-record` };
    }
    if (!hostRead.ok) {
      return hostRead;
    }
    validatedHosts.push(hostRead.value);
  }

  return {
    ok: true,
    value: {
      runId,
      preferredHostId,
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

    const eligible = validatedHosts.filter(
      (host) => host.schedulable && host.usedSlots < host.maxSlots,
    );
    if (eligible.length === 0) {
      return { outcome: 'parked', reason: 'no-capacity' };
    }

    if (preferredHostId !== null) {
      const preferred = eligible.find((host) => host.hostId === preferredHostId);
      if (preferred !== undefined) {
        return { outcome: 'placed', hostId: preferred.hostId };
      }
    }

    // Round-robin over the lowest-rank eligible hosts in declared order,
    // starting after the cursor. A missing or unknown cursor has index -1, so
    // the scan starts at the first declared host.
    const minRank = Math.min(...eligible.map((host) => host.rank));
    const inTurn = (host: ValidatedHost): boolean =>
      host.schedulable && host.usedSlots < host.maxSlots && host.rank === minRank;
    const cursorIndex = validatedHosts.findIndex((host) => host.hostId === cursor);
    const rotated = [
      ...validatedHosts.slice(cursorIndex + 1),
      ...validatedHosts.slice(0, cursorIndex + 1),
    ];
    // `eligible` is non-empty, so some host holds the lowest rank.
    const next = rotated.find(inTurn) as ValidatedHost;
    return { outcome: 'placed', hostId: next.hostId };
  } catch {
    // A revoked or lying Proxy that throws anywhere along the read path is
    // mapped to the typed refusal; a Proxy that lies consistently in every
    // trap is the accepted residual.
    return refused('hosts:invalid');
  }
}
