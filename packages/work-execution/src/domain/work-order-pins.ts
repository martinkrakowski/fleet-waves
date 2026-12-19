/**
 * WO8B1a: the pure work-order pin domain — the pin kinds, the stored record,
 * the typed refusals, the two parsers, the expiry read and the
 * constraint-preserving evaluator.
 *
 * A pin is an owner order preference over the automatic work ordering: it
 * moves a work order to the front, fixes it before or after another one,
 * holds it back or locks a group of work orders into one relative order. A
 * pin never overrides a hard constraint (H1 dependencies, H2 overlap, H3
 * shared-file serialization or the capacity cap): a pin that contradicts one
 * stays stored and is reported `pin-blocked` with the constraint that blocks
 * it, so it takes effect as soon as the constraint clears. Pins always win
 * over the score among the units no hard constraint holds.
 *
 * A pin status carries signs: the closed list `WORK_ORDER_PIN_SIGNS` names
 * what an operator reads next to the status. A pin that names a unit the
 * candidate order does not contain carries `target-not-candidate`, a
 * `pin-first` that an active relative pin pushes behind another unit carries
 * `weakened-by-relative-pin` and a hold that waits for a hard block to clear
 * carries `hold-waits-for-block`. A sign adds information only: the ready
 * order and the held list are the same with and without the signs.
 *
 * Pure: no model calls, no clock, no I/O, never throws. Every failure path
 * returns a typed refusal, and no offending value is ever echoed into a
 * refusal — a refusal names the field only. Untrusted input is read exactly
 * once through `snapshotPlainData` with a caller-supplied `isProxy` detector,
 * so a Proxy is refused with zero traps invoked and an own getter never runs.
 * `Object.prototype` is never mutated: a prototype-polluting key is refused
 * by name through an exact key allowlist.
 *
 * Cost bound: one `O(N)` `snapshotPlainData` walk bounded by
 * `PIN_SNAPSHOT_LIMITS` for one pin (at most 4096 nodes, 500 array items, 16
 * keys per object, 4 levels deep, 256 characters per string) or by
 * `EVALUATION_SNAPSHOT_LIMITS` for the evaluation envelope (at most 40,960
 * nodes, the same item, key and string bounds, 5 levels deep), then `O(P + U)` pin
 * evaluation over at most `MAX_WORK_ORDER_PINS` (500) pins and
 * `MAX_ORDERING_UNITS` (500) units, every lookup a `Set` or `Map` index: no
 * nested scan over pin pairs and no nested scan over unit pairs. The ready
 * order is a topological sort over at most `U` units and `E` pin edges (`E`
 * bounded by `P * MAX_LOCK_ORDER_UNITS`) driven by a binary heap, so it costs
 * `O((U + E) log U)`. The cycle read is an explicit-stack depth-first walk
 * over the same edge map, so it costs `O(U + E)` and never recurses. The
 * signs cost one pass over the candidate units (`O(U)`), one over the pins
 * (`O(P)`) and one over the same edges (`O(E)`), so they stay inside the
 * same bound and never add a nested scan.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { containsAnySecretPattern } from './held-work-order.js';
import { MAX_ORDERING_UNITS } from './work-ordering.js';

// --- Bounds ---------------------------------------------------------------

/** The five pin kinds, the same union the work-ordering journal accepts. */
export const WORK_ORDER_PIN_KINDS = ['pin-first', 'pin-before', 'pin-after', 'hold', 'lock-order'] as const;

/** One pin kind. */
export type WorkOrderPinKind = (typeof WORK_ORDER_PIN_KINDS)[number];

/** The only actors that may create, overwrite or remove a pin. */
export const OWNER_PIN_ACTORS = ['owner', 'cli'] as const;

/** One owner pin actor. Every other actor (an agent, an empty actor) is refused. */
export type OwnerPinActor = (typeof OWNER_PIN_ACTORS)[number];

/** At most this many pins in one project. */
export const MAX_WORK_ORDER_PINS = 500;

/** At most this many work orders in one `lock-order` pin. */
export const MAX_LOCK_ORDER_UNITS = 64;

/** At most this many characters in a pin reason. */
export const MAX_PIN_REASON_LENGTH = 200;

/** At most this many characters in a pin id. */
export const MAX_PIN_ID_LENGTH = 128;

/** A pin id token: no path separator, no whitespace, no secret shape. */
export const PIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The hard constraints a pin may be blocked by. */
export const WORK_ORDER_PIN_CONSTRAINTS = ['H1', 'H2', 'H3', 'cap'] as const;

/** One hard constraint: the dependency rule, the overlap rule, the shared-file rule or the capacity cap. */
export type WorkOrderPinBlockingConstraint = (typeof WORK_ORDER_PIN_CONSTRAINTS)[number];

/**
 * The signs one pin status may carry. A sign says what the pin does in this
 * order; it never changes the order the evaluation produces.
 */
export const WORK_ORDER_PIN_SIGNS = [
  'target-not-candidate',
  'weakened-by-relative-pin',
  'hold-waits-for-block',
] as const;

/** One sign on a pin status. */
export type WorkOrderPinSign = (typeof WORK_ORDER_PIN_SIGNS)[number];

/**
 * The snapshot bounds every untrusted pin read passes through. The widest
 * shape is one pin record (ten keys, two levels deep) or one pin list (500
 * items), and the whole walk is capped at 4096 nodes, so a hostile oversized
 * input aborts at the cap instead of being walked in full.
 */
export const PIN_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: MAX_WORK_ORDER_PINS,
  maxNodes: 4096,
  maxStringLength: 256,
});

/**
 * The snapshot bounds of the evaluation envelope. The envelope holds up to
 * `MAX_WORK_ORDER_PINS` pins, each up to 75 nodes (the record, its ten fields
 * and up to `MAX_LOCK_ORDER_UNITS` locked ids), the candidate order and the hard
 * blocks (at most `MAX_ORDERING_UNITS` each): at most about 40,005 nodes, so the
 * walk is capped at 40,960. One pin or one parse input keeps the smaller
 * `PIN_SNAPSHOT_LIMITS`. A list over 500 items is refused before any item is read.
 */
export const EVALUATION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: MAX_WORK_ORDER_PINS,
  maxNodes: 40_960,
  maxStringLength: 256,
});

/** Longest unit id the evaluator reads from the candidate order. */
const MAX_ORDERING_UNIT_ID_LENGTH = 200;

/** Longest blocking detail code the evaluator reads. */
const MAX_BLOCKING_DETAIL_LENGTH = 64;

// --- Records --------------------------------------------------------------

/** One stored pin: the owner's order preference over the automatic ordering. */
export interface WorkOrderPinRecord {
  readonly pinId: string;
  readonly projectId: string;
  readonly pinKind: WorkOrderPinKind;
  readonly workOrderId: string;
  /** The other work order of a relative pin; `null` for every other kind. */
  readonly targetWorkOrderId: string | null;
  /** The locked work orders of a `lock-order` pin, in their locked order; empty for every other kind. */
  readonly lockedWorkOrderIds: readonly string[];
  readonly actor: OwnerPinActor;
  readonly createdAtIso: string;
  readonly expiresAtIso: string | null;
  readonly reason: string | null;
}

/** One hard-blocked unit: the unit and the constraint that holds it back. */
export interface WorkOrderPinHardBlock {
  readonly unitId: string;
  readonly constraint: WorkOrderPinBlockingConstraint;
  readonly detailCode: string;
}

/** What one pin does in one evaluation. */
export type WorkOrderPinStatusKind = 'active' | 'expired' | 'held' | 'pin-blocked';

/** One pin's status in one evaluation. */
export interface WorkOrderPinStatus {
  readonly pinId: string;
  readonly pinKind: WorkOrderPinKind;
  readonly workOrderId: string;
  readonly status: WorkOrderPinStatusKind;
  /** Set only for a `pin-blocked` pin: the constraint that blocks it. */
  readonly blockingConstraint?: WorkOrderPinBlockingConstraint;
  /**
   * The signs this status carries, frozen. Empty means the pin says nothing
   * beyond its status; a sign never changes the order the evaluation
   * produces.
   */
  readonly signs?: readonly WorkOrderPinSign[];
}

// --- Refusals -------------------------------------------------------------

/** Every way a pin read, a pin write or an evaluation can be refused. */
export type WorkOrderPinRefusalCode =
  | 'invalid-input'
  | 'hostile-input'
  | 'input-too-large'
  | 'too-many-pins'
  | 'unauthorized-actor'
  | 'invalid-pin-reason'
  | 'invalid-expiry'
  | 'pin-cycle'
  | 'unknown-clock';

/** One typed refusal: a fixed code and a fixed message that names the field only. */
export interface WorkOrderPinRefusal {
  readonly ok: false;
  readonly code: WorkOrderPinRefusalCode;
  readonly reason: string;
}

/** The result of reading or writing one pin. */
export type WorkOrderPinParseResult =
  | { readonly ok: true; readonly record: WorkOrderPinRecord }
  | WorkOrderPinRefusal;

/** The result of one evaluation: an order, or a typed refusal. */
export type WorkOrderPinEvaluation =
  | {
      readonly outcome: 'ordered';
      readonly readyUnitIds: readonly string[];
      readonly heldUnitIds: readonly string[];
      readonly pinStatuses: readonly WorkOrderPinStatus[];
    }
  | {
      readonly outcome: 'refused';
      readonly code: 'pin-cycle';
      readonly cycleUnitIds: readonly string[];
      readonly reason: string;
    }
  | {
      readonly outcome: 'refused';
      readonly code: Exclude<WorkOrderPinRefusalCode, 'pin-cycle'>;
      readonly reason: string;
    };

/** The untrusted envelope of one evaluation: the pins, the candidate order, the hard blocks and the clock. */
export interface WorkOrderPinEvaluationInput {
  readonly pins: readonly WorkOrderPinRecord[];
  readonly baseUnitIds: readonly string[];
  readonly hardBlockedUnitIds: readonly WorkOrderPinHardBlock[];
  readonly nowIso: string;
}

// --- Keys -----------------------------------------------------------------

/** Every key of a stored pin record; nothing else is read. */
const PIN_RECORD_KEYS: readonly string[] = [
  'pinId', 'projectId', 'pinKind', 'workOrderId', 'targetWorkOrderId',
  'lockedWorkOrderIds', 'actor', 'createdAtIso', 'expiresAtIso', 'reason',
];

/** The keys a pin write must carry. */
const PIN_INPUT_REQUIRED_KEYS: readonly string[] = ['pinId', 'projectId', 'pinKind', 'workOrderId'];

/** The keys a pin write may carry. */
const PIN_INPUT_OPTIONAL_KEYS: readonly string[] = [
  'targetWorkOrderId', 'lockedWorkOrderIds', 'expiresAtIso', 'reason',
];

/** Every key a pin write may carry. */
const PIN_INPUT_KEYS: readonly string[] = [...PIN_INPUT_REQUIRED_KEYS, ...PIN_INPUT_OPTIONAL_KEYS];

/** Every key of the evaluation envelope; nothing else is read. */
const EVALUATION_KEYS: readonly string[] = ['pins', 'baseUnitIds', 'hardBlockedUnitIds', 'nowIso'];

/** Every key of one hard block; nothing else is read. */
const HARD_BLOCK_KEYS: readonly string[] = ['unitId', 'constraint', 'detailCode'];

// --- Patterns -------------------------------------------------------------

/**
 * Whether the text carries a control character, a C1 character or a line
 * separator. The check reads the code points, so no pattern has to spell a
 * control character out.
 */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

// --- Helpers --------------------------------------------------------------

function refusal(code: WorkOrderPinRefusalCode, reason: string): WorkOrderPinRefusal {
  return { ok: false, code, reason };
}

/**
 * One evaluation refusal. The cycle code carries the units of the cycle; no
 * other code does, so a refusal that is not a cycle never names a unit.
 */
function refused(code: WorkOrderPinRefusalCode, reason: string): WorkOrderPinEvaluation {
  if (code === 'pin-cycle') {
    return { outcome: 'refused', code, cycleUnitIds: [], reason };
  }
  return { outcome: 'refused', code, reason };
}

/**
 * The caller's detector is asked about caller data only. This module's own
 * frozen limits object is trusted, so a detector that answers `true` for
 * every value (a detector that flags every value as a proxy) never turns a
 * valid read into an `invalid-limits` refusal: the limits never reach it.
 */
function detectorFor(isProxy: IsProxy): IsProxy {
  return (candidate: unknown) =>
    candidate === PIN_SNAPSHOT_LIMITS || candidate === EVALUATION_SNAPSHOT_LIMITS ? false : isProxy(candidate);
}

/**
 * The snapshot refusal reasons as pin refusal codes. A hostile runtime value
 * (a Proxy, an own accessor, a sparse array, a cycle) is `hostile-input`;
 * an oversized input is `input-too-large`; everything else (a wrong
 * primitive, a non-plain prototype) is malformed input.
 */
function mapSnapshotReason(reason: PlainDataRefusalReason): WorkOrderPinRefusalCode {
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
      // `not-plain`, `unsupported-type`, `non-finite-number`, `negative-zero`
      // and `invalid-limits`: malformed input, not a hostile runtime value.
      return 'invalid-input';
  }
}

/**
 * The evaluation's snapshot refusal as a pin refusal code. A pin list over
 * the bound is `too-many-pins`; every other oversized input (the candidate
 * order, the hard blocks, a long string) is `input-too-large`.
 */
function mapEvaluationSnapshotReason(
  reason: PlainDataRefusalReason,
  path: string | null,
): WorkOrderPinRefusalCode {
  if (reason === 'too-many-items' && path === 'pins') {
    return 'too-many-pins';
  }
  return mapSnapshotReason(reason);
}

/** Whether the snapshot value is a plain record (an object that is not an array). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether the record carries exactly the required keys and nothing else. The
 * snapshot's own keys are read, so a prototype-polluting key (`__proto__`,
 * `constructor`, `prototype`) is refused by name: none of them is allowed.
 */
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
): boolean {
  const own = Object.keys(value);
  for (const key of own) {
    if (!allowed.includes(key)) {
      return false;
    }
  }
  for (const key of required) {
    if (!own.includes(key)) {
      return false;
    }
  }
  return true;
}

/** A pin id token: bounded, no path separator, no whitespace, no secret shape. */
function isPinId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PIN_ID_LENGTH &&
    PIN_ID_PATTERN.test(value) &&
    !containsAnySecretPattern(value)
  );
}

/** A unit id of the candidate order: bounded plain text, no control character. */
function isUnitId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ORDERING_UNIT_ID_LENGTH &&
    !hasControlCharacter(value)
  );
}

/** Whether the value names one of the five pin kinds. */
function isWorkOrderPinKind(value: unknown): value is WorkOrderPinKind {
  return typeof value === 'string' && (WORK_ORDER_PIN_KINDS as readonly string[]).includes(value);
}

/** Whether the value names one of the two owner pin actors. */
function isOwnerPinActor(value: unknown): value is OwnerPinActor {
  return typeof value === 'string' && (OWNER_PIN_ACTORS as readonly string[]).includes(value);
}

/** Whether the value names one of the four hard constraints. */
function isBlockingConstraint(value: unknown): value is WorkOrderPinBlockingConstraint {
  return typeof value === 'string' && (WORK_ORDER_PIN_CONSTRAINTS as readonly string[]).includes(value);
}

/** One field read: the value, or the refusal that replaces it. */
type FieldRead<T> = { readonly ok: true; readonly value: T } | WorkOrderPinRefusal;

function readOptionalId(value: unknown, message: string): FieldRead<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!isPinId(value)) {
    return refusal('invalid-input', message);
  }
  return { ok: true, value };
}

function readLockedIds(value: unknown): FieldRead<readonly string[]> {
  if (value === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(value)) {
    return refusal('invalid-input', 'the locked work order ids must be an array');
  }
  if (value.length > MAX_LOCK_ORDER_UNITS) {
    return refusal('input-too-large', 'a lock-order pin locks at most the bounded number of work orders');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (!isPinId(item)) {
      return refusal('invalid-input', 'a locked work order id must be a plain token');
    }
    if (seen.has(item)) {
      return refusal('invalid-input', 'a lock-order pin locks every work order once');
    }
    seen.add(item);
    out.push(item);
  }
  return { ok: true, value: out };
}

function readExpiry(value: unknown): FieldRead<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return refusal('invalid-input', 'the pin expiry must be a zoned ISO time');
  }
  if (!isZonedIsoDateTime(value)) {
    return refusal('invalid-expiry', 'the pin expiry must be a zoned ISO time');
  }
  return { ok: true, value };
}

/**
 * The pin reason: bounded single-line plain text. A path-like or URL-like
 * text, a control character and a secret shape are all refused; an empty or
 * absent reason normalizes to `null`.
 */
function readReason(value: unknown): FieldRead<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return refusal('invalid-input', 'the pin reason must be text');
  }
  if (value.trim() === '') {
    return { ok: true, value: null };
  }
  if (value.length > MAX_PIN_REASON_LENGTH) {
    return refusal('invalid-pin-reason', 'the pin reason is longer than the bounded length');
  }
  if (hasControlCharacter(value)) {
    return refusal('invalid-pin-reason', 'the pin reason carries a control character');
  }
  if (value.includes('/') || value.includes('\\')) {
    return refusal('invalid-pin-reason', 'the pin reason must not look like a path or a URL');
  }
  if (containsAnySecretPattern(value)) {
    return refusal('invalid-pin-reason', 'the pin reason carries a secret shape');
  }
  return { ok: true, value };
}

/** The pin fields both the stored record and the pin write share. */
interface ValidatedPinFields {
  readonly pinId: string;
  readonly projectId: string;
  readonly pinKind: WorkOrderPinKind;
  readonly workOrderId: string;
  readonly targetWorkOrderId: string | null;
  readonly lockedWorkOrderIds: readonly string[];
  readonly expiresAtIso: string | null;
  readonly reason: string | null;
}

/**
 * The shared pin shape: the ids, the kind, the per-kind invariants, the
 * expiry and the reason. The per-kind rule is what makes a pin
 * unambiguous: a relative pin names exactly one other work order, a first or
 * hold pin names none, and a lock-order pin locks at least two work orders
 * and names none.
 */
function validatePinFields(value: Record<string, unknown>): FieldRead<ValidatedPinFields> {
  const pinId = value.pinId;
  if (!isPinId(pinId)) {
    return refusal('invalid-input', 'the pin id must be a plain token');
  }
  const projectId = value.projectId;
  if (!isPinId(projectId)) {
    return refusal('invalid-input', 'the project id must be a plain token');
  }
  const pinKind = value.pinKind;
  if (!isWorkOrderPinKind(pinKind)) {
    return refusal('invalid-input', 'the pin kind must be one of the five pin kinds');
  }
  const workOrderId = value.workOrderId;
  if (!isPinId(workOrderId)) {
    return refusal('invalid-input', 'the pinned work order id must be a plain token');
  }
  const target = readOptionalId(value.targetWorkOrderId, 'the target work order id must be a plain token');
  if (!target.ok) {
    return target;
  }
  const locked = readLockedIds(value.lockedWorkOrderIds);
  if (!locked.ok) {
    return locked;
  }
  const expiresAtIso = readExpiry(value.expiresAtIso);
  if (!expiresAtIso.ok) {
    return expiresAtIso;
  }
  const reason = readReason(value.reason);
  if (!reason.ok) {
    return reason;
  }
  if (pinKind === 'pin-before' || pinKind === 'pin-after') {
    if (target.value === null || target.value === workOrderId) {
      return refusal('invalid-input', 'a relative pin names one other work order');
    }
    if (locked.value.length !== 0) {
      return refusal('invalid-input', 'a relative pin locks no work order');
    }
  } else if (pinKind === 'pin-first' || pinKind === 'hold') {
    if (target.value !== null) {
      return refusal('invalid-input', 'a first or hold pin names no target work order');
    }
    if (locked.value.length !== 0) {
      return refusal('invalid-input', 'a first or hold pin locks no work order');
    }
  } else {
    if (target.value !== null) {
      return refusal('invalid-input', 'a lock-order pin names no target work order');
    }
    if (locked.value.length < 2) {
      return refusal('invalid-input', 'a lock-order pin locks at least two work orders');
    }
  }
  return {
    ok: true,
    value: {
      pinId,
      projectId,
      pinKind,
      workOrderId,
      targetWorkOrderId: target.value,
      lockedWorkOrderIds: locked.value,
      expiresAtIso: expiresAtIso.value,
      reason: reason.value,
    },
  };
}

// --- Parsers --------------------------------------------------------------

/**
 * Read one stored pin record. The value is read exactly once through
 * `snapshotPlainData` with the caller's `isProxy` as the detector (production:
 * `types.isProxy`), so a Proxy is refused with zero traps invoked and an own
 * getter never runs. The record must carry exactly the ten pin keys, the
 * actor must be an owner actor, the creation time must be a zoned ISO time
 * and the expiry, when present, must lie after the creation time. Never
 * throws and never echoes a value.
 */
export function parseWorkOrderPinRecord(raw: unknown, isProxy: IsProxy): WorkOrderPinParseResult {
  if (typeof isProxy !== 'function') {
    return refusal('invalid-input', 'the proxy detector must be a function');
  }
  const snapshot = snapshotPlainData(raw, detectorFor(isProxy), PIN_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return refusal(mapSnapshotReason(snapshot.reason), 'the pin record is not plain data');
  }
  const value = snapshot.value;
  if (!isPlainRecord(value)) {
    return refusal('invalid-input', 'a pin record must be a plain object');
  }
  if (!hasExactKeys(value, PIN_RECORD_KEYS, PIN_RECORD_KEYS)) {
    return refusal('invalid-input', 'a pin record must carry exactly the pin keys');
  }
  const fields = validatePinFields(value);
  if (!fields.ok) {
    return fields;
  }
  const stored = readStoredPinFields(value, fields.value);
  if (!stored.ok) {
    return stored;
  }
  const expiresAtIso = fields.value.expiresAtIso;
  if (expiresAtIso !== null && Date.parse(expiresAtIso) <= Date.parse(stored.record.createdAtIso)) {
    return refusal('invalid-expiry', 'the pin expiry must lie after the pin creation time');
  }
  return stored;
}

/**
 * Read one pin write. The body is read exactly once through
 * `snapshotPlainData` with the caller's `isProxy` as the detector, so a
 * Proxy is refused with zero traps invoked and an own getter never runs. The
 * body must carry the four pin keys and may carry the target, the locked
 * work orders, the expiry and the reason. The actor must be an owner actor
 * (`owner` or `cli`): an agent actor may read and list pins, never write
 * one. The creation time is the clock the caller supplies. Never throws and
 * never echoes a value.
 */
export function parsePinWorkOrderInput(
  raw: unknown,
  nowIso: string,
  actor: string,
  isProxy: IsProxy,
): WorkOrderPinParseResult {
  if (typeof isProxy !== 'function') {
    return refusal('invalid-input', 'the proxy detector must be a function');
  }
  if (!isZonedIsoDateTime(nowIso)) {
    return refusal('unknown-clock', 'the clock must be a zoned ISO time');
  }
  if (!isOwnerPinActor(actor)) {
    return refusal('unauthorized-actor', 'only an owner pin actor may write a pin');
  }
  const snapshot = snapshotPlainData(raw, detectorFor(isProxy), PIN_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return refusal(mapSnapshotReason(snapshot.reason), 'the pin write is not plain data');
  }
  const value = snapshot.value;
  if (!isPlainRecord(value)) {
    return refusal('invalid-input', 'a pin write must be a plain object');
  }
  if (!hasExactKeys(value, PIN_INPUT_REQUIRED_KEYS, PIN_INPUT_KEYS)) {
    return refusal('invalid-input', 'a pin write must carry exactly the pin keys');
  }
  const fields = validatePinFields(value);
  if (!fields.ok) {
    return fields;
  }
  const expiresAtIso = fields.value.expiresAtIso;
  if (expiresAtIso !== null && Date.parse(expiresAtIso) <= Date.parse(nowIso)) {
    return refusal('invalid-expiry', 'the pin expiry must lie after the clock');
  }
  return {
    ok: true,
    record: Object.freeze({
      ...fields.value,
      actor,
      createdAtIso: nowIso,
    }),
  };
}

/**
 * Whether the pin has expired at `nowIso`. A pin without an expiry never
 * expires. An unreadable clock is `unknown-clock` and an unreadable expiry
 * is `invalid-expiry`; neither is read as "not expired".
 *
 * The check takes no detector because it is called on parsed or
 * evaluator-snapshotted records only: a stored record read through
 * `parseWorkOrderPinRecord` or a pin of an evaluation snapshot. It is never
 * called on a caller object, whose own accessors would run here.
 */
export function isWorkOrderPinExpired(
  pin: WorkOrderPinRecord,
  nowIso: string,
): { readonly ok: true; readonly expired: boolean } | WorkOrderPinRefusal {
  if (!isZonedIsoDateTime(nowIso)) {
    return refusal('unknown-clock', 'the clock must be a zoned ISO time');
  }
  if (typeof pin !== 'object' || pin === null) {
    return refusal('invalid-input', 'the pin must be a pin record');
  }
  const expiresAtIso = pin.expiresAtIso;
  if (expiresAtIso === null || expiresAtIso === undefined) {
    return { ok: true, expired: false };
  }
  if (!isZonedIsoDateTime(expiresAtIso)) {
    return refusal('invalid-expiry', 'the pin expiry must be a zoned ISO time');
  }
  return { ok: true, expired: Date.parse(expiresAtIso) <= Date.parse(nowIso) };
}

// --- Evaluation -----------------------------------------------------------

/**
 * The priority queue of the ready order: the units are ranked by "pinned
 * first" and then by their place in the candidate order, and the smallest
 * rank leaves the queue first. A binary heap keeps the order at
 * `O(log U)` per unit, so the ready order never scans the units pairwise.
 */
class RankedUnitQueue {
  private readonly items: string[] = [];

  private readonly rank: ReadonlyMap<string, number>;

  constructor(rank: ReadonlyMap<string, number>) {
    this.rank = rank;
  }

  get size(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  push(unitId: string): void {
    this.items.push(unitId);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.rankOf(this.items[parent]) <= this.rankOf(this.items[index])) {
        break;
      }
      this.swap(parent, index);
      index = parent;
    }
  }

  pop(): string | undefined {
    if (this.items.length === 0) {
      return undefined;
    }
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.items.length && this.rankOf(this.items[left]) < this.rankOf(this.items[smallest])) {
          smallest = left;
        }
        if (right < this.items.length && this.rankOf(this.items[right]) < this.rankOf(this.items[smallest])) {
          smallest = right;
        }
        if (smallest === index) {
          break;
        }
        this.swap(index, smallest);
        index = smallest;
      }
    }
    return top;
  }

  private rankOf(unitId: string): number {
    return this.rank.get(unitId) ?? 0;
  }

  private swap(left: number, right: number): void {
    const held = this.items[left];
    this.items[left] = this.items[right];
    this.items[right] = held;
  }
}

function addRelativeEdge(edges: Map<string, string[]>, from: string, to: string): void {
  const held = edges.get(from);
  if (held === undefined) {
    edges.set(from, [to]);
    return;
  }
  held.push(to);
}

/** The relative order an active pin asks for, as edges from the earlier unit to the later one. */
function addRelativeEdges(edges: Map<string, string[]>, pin: WorkOrderPinRecord): void {
  if (pin.pinKind === 'pin-before' && pin.targetWorkOrderId !== null) {
    addRelativeEdge(edges, pin.workOrderId, pin.targetWorkOrderId);
  } else if (pin.pinKind === 'pin-after' && pin.targetWorkOrderId !== null) {
    addRelativeEdge(edges, pin.targetWorkOrderId, pin.workOrderId);
  } else if (pin.pinKind === 'lock-order') {
    for (let index = 1; index < pin.lockedWorkOrderIds.length; index += 1) {
      addRelativeEdge(edges, pin.lockedWorkOrderIds[index - 1], pin.lockedWorkOrderIds[index]);
    }
  }
}

/**
 * The units of the relative-order graph, the edges' own order first. The
 * walk is an explicit stack, so a deep graph never recurses.
 */
function findRelativeCycle(edges: Map<string, readonly string[]>): readonly string[] | null {
  const nodes: string[] = [];
  const seen = new Set<string>();
  for (const [from, targets] of edges) {
    if (!seen.has(from)) {
      seen.add(from);
      nodes.push(from);
    }
    for (const to of targets) {
      if (!seen.has(to)) {
        seen.add(to);
        nodes.push(to);
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  for (const start of nodes) {
    if (state.get(start) === 'done') {
      continue;
    }
    const path: string[] = [start];
    const stack: { readonly id: string; readonly targets: readonly string[]; index: number }[] = [
      { id: start, targets: edges.get(start) ?? [], index: 0 },
    ];
    state.set(start, 'visiting');
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.index >= frame.targets.length) {
        state.set(frame.id, 'done');
        stack.pop();
        path.pop();
        continue;
      }
      const next = frame.targets[frame.index];
      frame.index += 1;
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        const cycleStart = path.indexOf(next);
        return cycleStart === -1 ? [next] : path.slice(cycleStart);
      }
      if (nextState === 'done') {
        continue;
      }
      state.set(next, 'visiting');
      stack.push({ id: next, targets: edges.get(next) ?? [], index: 0 });
      path.push(next);
    }
  }
  return null;
}

/** The constraint that blocks the pin, or `null` when no hard constraint touches it. */
function blockingConstraintOf(
  pin: WorkOrderPinRecord,
  hardBlocks: ReadonlyMap<string, WorkOrderPinBlockingConstraint>,
): WorkOrderPinBlockingConstraint | null {
  const own = hardBlocks.get(pin.workOrderId);
  if (own !== undefined) {
    return own;
  }
  if (pin.targetWorkOrderId !== null) {
    const target = hardBlocks.get(pin.targetWorkOrderId);
    if (target !== undefined) {
      return target;
    }
  }
  for (const lockedId of pin.lockedWorkOrderIds) {
    const locked = hardBlocks.get(lockedId);
    if (locked !== undefined) {
      return locked;
    }
  }
  return null;
}

/**
 * Whether the pin names a unit the candidate order does not contain. The
 * pinned work order, the target of a relative pin and every locked work order
 * count: a pin that names a unit outside the order moves nothing in it, so it
 * stays active and carries the `target-not-candidate` sign.
 */
function namesUnitOutsideTheCandidates(
  pin: WorkOrderPinRecord,
  candidateUnitIds: ReadonlySet<string>,
): boolean {
  if (!candidateUnitIds.has(pin.workOrderId)) {
    return true;
  }
  if (pin.targetWorkOrderId !== null && !candidateUnitIds.has(pin.targetWorkOrderId)) {
    return true;
  }
  for (const lockedId of pin.lockedWorkOrderIds) {
    if (!candidateUnitIds.has(lockedId)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate the pins against the candidate order and the hard constraints.
 *
 * The envelope is untrusted: it is read exactly once through
 * `snapshotPlainData` with the caller's `isProxy` as the detector, so a
 * Proxy is refused with zero traps invoked and an own getter never runs. A
 * malformed envelope, a malformed pin or an unreadable clock is a typed
 * refusal; an active pin cycle is refused with `pin-cycle` and the units of
 * the cycle.
 *
 * The result keeps every pin: an expired pin is marked `expired` and exerts
 * no ordering effect, a pin a hard constraint blocks is marked `pin-blocked`
 * with that constraint and stays stored for when the constraint clears, and a
 * `hold` pin keeps its unit out of the ready order. Among the units no hard
 * constraint holds, the pins win over the score.
 *
 * Every status carries its signs: the closed list `WORK_ORDER_PIN_SIGNS`
 * names what the pin does in this order. A sign adds information only — the
 * ready order and the held list are the same as the unsigned evaluation.
 */
export function evaluateWorkOrderPins(
  input: WorkOrderPinEvaluationInput,
  isProxy: IsProxy,
): WorkOrderPinEvaluation {
  if (typeof isProxy !== 'function') {
    return refused('invalid-input', 'the proxy detector must be a function');
  }
  const snapshot = snapshotPlainData(input, detectorFor(isProxy), EVALUATION_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return refused(
      mapEvaluationSnapshotReason(snapshot.reason, snapshot.path),
      'the evaluation input is not plain data',
    );
  }
  const value = snapshot.value;
  if (!isPlainRecord(value)) {
    return refused('invalid-input', 'the evaluation input must be a plain object');
  }
  if (!hasExactKeys(value, EVALUATION_KEYS, EVALUATION_KEYS)) {
    return refused('invalid-input', 'the evaluation input must carry exactly the evaluation keys');
  }
  const nowIso = value.nowIso;
  if (!isZonedIsoDateTime(nowIso)) {
    return refused('unknown-clock', 'the clock must be a zoned ISO time');
  }
  const pinsValue = value.pins;
  if (!Array.isArray(pinsValue)) {
    return refused('invalid-input', 'the pins must be an array');
  }
  if (pinsValue.length > MAX_WORK_ORDER_PINS) {
    return refused('too-many-pins', 'at most the bounded number of pins are evaluated');
  }
  const baseUnitIdsValue = value.baseUnitIds;
  if (!Array.isArray(baseUnitIdsValue)) {
    return refused('invalid-input', 'the candidate order must be an array');
  }
  if (baseUnitIdsValue.length > MAX_ORDERING_UNITS) {
    return refused('input-too-large', 'the candidate order holds at most the bounded number of units');
  }
  const hardBlockedValue = value.hardBlockedUnitIds;
  if (!Array.isArray(hardBlockedValue)) {
    return refused('invalid-input', 'the hard blocks must be an array');
  }
  if (hardBlockedValue.length > MAX_ORDERING_UNITS) {
    return refused('input-too-large', 'the hard blocks hold at most the bounded number of units');
  }

  const pins: WorkOrderPinRecord[] = [];
  const pinIds = new Set<string>();
  for (const item of pinsValue) {
    const read = readStoredPin(item);
    if (!read.ok) {
      return refused(read.code, read.reason);
    }
    if (pinIds.has(read.record.pinId)) {
      return refused('invalid-input', 'every pin id appears once');
    }
    pinIds.add(read.record.pinId);
    pins.push(read.record);
  }

  const hardBlocks = new Map<string, WorkOrderPinBlockingConstraint>();
  for (const item of hardBlockedValue) {
    if (!isPlainRecord(item)) {
      return refused('invalid-input', 'a hard block must be a plain object');
    }
    if (!hasExactKeys(item, HARD_BLOCK_KEYS, HARD_BLOCK_KEYS)) {
      return refused('invalid-input', 'a hard block must carry exactly the unit, constraint and detail keys');
    }
    const unitId = item.unitId;
    if (!isUnitId(unitId)) {
      return refused('invalid-input', 'the blocked unit id must be plain text');
    }
    const constraint = item.constraint;
    if (!isBlockingConstraint(constraint)) {
      return refused('invalid-input', 'the blocking constraint must be H1, H2, H3 or cap');
    }
    const detailCode = item.detailCode;
    if (!isDetailCode(detailCode)) {
      return refused('invalid-input', 'the blocking detail code must be plain text');
    }
    if (!hardBlocks.has(unitId)) {
      hardBlocks.set(unitId, constraint);
    }
  }

  const statusDrafts: { readonly status: WorkOrderPinStatus; readonly signs: WorkOrderPinSign[] }[] = [];
  const heldUnitIds = new Set<string>();
  const pinnedFirstUnitIds = new Set<string>();
  const edges = new Map<string, string[]>();
  // The candidate units of this order, as a set. It is built from the
  // snapshotted candidate order, never from the caller's object.
  const candidateUnitIds = new Set<string>();
  for (const unitId of baseUnitIdsValue) {
    if (typeof unitId === 'string') {
      candidateUnitIds.add(unitId);
    }
  }
  for (const pin of pins) {
    const expiry = isWorkOrderPinExpired(pin, nowIso);
    if (!expiry.ok) {
      return refused(expiry.code, expiry.reason);
    }
    if (expiry.expired) {
      statusDrafts.push({
        status: {
          pinId: pin.pinId,
          pinKind: pin.pinKind,
          workOrderId: pin.workOrderId,
          status: 'expired',
        },
        signs: [],
      });
      continue;
    }
    const blocking = blockingConstraintOf(pin, hardBlocks);
    if (blocking !== null) {
      const signs: WorkOrderPinSign[] = [];
      if (pin.pinKind === 'hold') {
        // The hold waits for the block: it is not in the held list now and it
        // holds as soon as the block is gone.
        signs.push('hold-waits-for-block');
      }
      statusDrafts.push({
        status: {
          pinId: pin.pinId,
          pinKind: pin.pinKind,
          workOrderId: pin.workOrderId,
          status: 'pin-blocked',
          blockingConstraint: blocking,
        },
        signs,
      });
      continue;
    }
    if (pin.pinKind === 'hold') {
      statusDrafts.push({
        status: {
          pinId: pin.pinId,
          pinKind: pin.pinKind,
          workOrderId: pin.workOrderId,
          status: 'held',
        },
        signs: [],
      });
      heldUnitIds.add(pin.workOrderId);
      continue;
    }
    const signs: WorkOrderPinSign[] = [];
    if (namesUnitOutsideTheCandidates(pin, candidateUnitIds)) {
      // The pin names a unit this order does not contain: it stays active and
      // moves nothing here.
      signs.push('target-not-candidate');
    }
    statusDrafts.push({
      status: {
        pinId: pin.pinId,
        pinKind: pin.pinKind,
        workOrderId: pin.workOrderId,
        status: 'active',
      },
      signs,
    });
    if (pin.pinKind === 'pin-first') {
      pinnedFirstUnitIds.add(pin.workOrderId);
    }
    addRelativeEdges(edges, pin);
  }

  const cycle = findRelativeCycle(edges);
  if (cycle !== null) {
    return {
      outcome: 'refused',
      code: 'pin-cycle',
      cycleUnitIds: cycle,
      reason: 'the active pins order the work orders in a cycle',
    };
  }

  const eligible: string[] = [];
  const eligibleIndex = new Map<string, number>();
  const seenUnits = new Set<string>();
  for (const unitId of baseUnitIdsValue) {
    if (!isUnitId(unitId)) {
      return refused('invalid-input', 'a candidate unit id must be plain text');
    }
    if (seenUnits.has(unitId)) {
      continue;
    }
    seenUnits.add(unitId);
    if (heldUnitIds.has(unitId) || hardBlocks.has(unitId)) {
      continue;
    }
    eligibleIndex.set(unitId, eligible.length);
    eligible.push(unitId);
  }

  // The units an active relative pin pushes behind another unit. An active
  // `pin-first` on such a unit is weakened: the relative pin wins over the
  // front the pin asked for. Only the units of the ready order count, so a
  // relative pin that names a unit outside it weakens nothing.
  const weakenedUnitIds = new Set<string>();
  for (const [from, targets] of edges) {
    if (!eligibleIndex.has(from)) {
      continue;
    }
    for (const to of targets) {
      if (eligibleIndex.has(to)) {
        weakenedUnitIds.add(to);
      }
    }
  }
  for (const draft of statusDrafts) {
    if (draft.status.status === 'active'
      && draft.status.pinKind === 'pin-first'
      && weakenedUnitIds.has(draft.status.workOrderId)) {
      draft.signs.push('weakened-by-relative-pin');
    }
  }

  const indegree = new Map<string, number>();
  for (const unitId of eligible) {
    indegree.set(unitId, 0);
  }
  const successors = new Map<string, string[]>();
  for (const [from, targets] of edges) {
    for (const to of targets) {
      if (!indegree.has(from) || !indegree.has(to)) {
        continue;
      }
      const held = successors.get(from);
      if (held === undefined) {
        successors.set(from, [to]);
      } else {
        held.push(to);
      }
      indegree.set(to, (indegree.get(to) ?? 0) + 1);
    }
  }

  const span = eligible.length + 1;
  const rank = new Map<string, number>();
  for (const unitId of eligible) {
    const place = eligibleIndex.get(unitId) ?? 0;
    rank.set(unitId, (pinnedFirstUnitIds.has(unitId) ? 0 : 1) * span + place);
  }
  const queue = new RankedUnitQueue(rank);
  for (const unitId of eligible) {
    if ((indegree.get(unitId) ?? 0) === 0) {
      queue.push(unitId);
    }
  }
  const readyUnitIds: string[] = [];
  while (!queue.isEmpty()) {
    const unitId = queue.pop();
    if (unitId === undefined) {
      break;
    }
    readyUnitIds.push(unitId);
    for (const next of successors.get(unitId) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }
  if (readyUnitIds.length !== eligible.length) {
    const placed = new Set(readyUnitIds);
    return {
      outcome: 'refused',
      code: 'pin-cycle',
      cycleUnitIds: eligible.filter((unitId) => !placed.has(unitId)),
      reason: 'the active pins order the work orders in a cycle',
    };
  }

  const heldList: string[] = [];
  const heldSeen = new Set<string>();
  for (const unitId of baseUnitIdsValue) {
    if (heldUnitIds.has(unitId) && !heldSeen.has(unitId)) {
      heldSeen.add(unitId);
      heldList.push(unitId);
    }
  }
  for (const unitId of heldUnitIds) {
    if (!heldSeen.has(unitId)) {
      heldSeen.add(unitId);
      heldList.push(unitId);
    }
  }

  return {
    outcome: 'ordered',
    readyUnitIds,
    heldUnitIds: heldList,
    pinStatuses: statusDrafts.map((draft) => ({
      ...draft.status,
      signs: Object.freeze(draft.signs.slice()),
    })),
  };
}

/** Whether the blocking detail code is bounded plain text. */
function isDetailCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BLOCKING_DETAIL_LENGTH &&
    !hasControlCharacter(value)
  );
}

/**
 * Read one stored pin inside the evaluation envelope. The envelope is
 * already a plain snapshot, so the pin is read from the snapshot only. The
 * expiry must be a zoned ISO time; an expiry at or before the creation time
 * is not refused here but read as already expired.
 */
function readStoredPin(value: unknown): WorkOrderPinParseResult {
  if (!isPlainRecord(value)) {
    return refusal('invalid-input', 'a pin must be a plain object');
  }
  if (!hasExactKeys(value, PIN_RECORD_KEYS, PIN_RECORD_KEYS)) {
    return refusal('invalid-input', 'a pin must carry exactly the pin keys');
  }
  const fields = validatePinFields(value);
  if (!fields.ok) {
    return fields;
  }
  return readStoredPinFields(value, fields.value);
}

/**
 * The owner fields every stored pin carries: the actor and the creation
 * time. A pin held by an actor outside `OWNER_PIN_ACTORS` is refused, and a
 * creation time that is not a zoned ISO time is an unknown clock.
 */
function readStoredPinFields(
  value: Record<string, unknown>,
  fields: ValidatedPinFields,
): WorkOrderPinParseResult {
  const actor = value.actor;
  if (!isOwnerPinActor(actor)) {
    return refusal('unauthorized-actor', 'only an owner pin actor may hold a pin');
  }
  const createdAtIso = value.createdAtIso;
  if (!isZonedIsoDateTime(createdAtIso)) {
    return refusal('unknown-clock', 'the pin creation time must be a zoned ISO time');
  }
  return {
    ok: true,
    record: Object.freeze({
      ...fields,
      actor,
      createdAtIso,
    }),
  };
}
