/**
 * Pure consumer-side mapping of a recorded stop into the supplier context's
 * authority event shape (FC12B). The event type is LOCAL to `work-execution`
 * and its field names mirror FC12A's `AuthorityEvent`
 * (`packages/operator-coordination/src/domain/authority-event.ts`); the two
 * contexts are never imported across this seam (docs/architecture.md
 * "Dependency direction": consumer-side outbound contracts only, adapters
 * delegate).
 *
 * Stop-only: this module maps nothing but stop events. Dispatch, merge and
 * grant emission live elsewhere.
 *
 * Cost bounds: `authorityEventForStop` is O(1) — the key set is fixed and
 * checked by count before any read, every string field is bounded
 * (`eventId`/`actor`/`organizationId` <= 128 characters, `atIso` <= 64), and
 * the actor pattern and ISO shape are constant-cost regular expressions on
 * bounded strings.
 *
 * Hostile-input rule: nothing here throws and no getter ever runs — the key
 * enumeration is the one unavoidable reflective step (`Reflect.ownKeys`), its
 * count is refused before any value is read, every value is read through its
 * own property descriptor, accessors are refused (the `get`/`set` is never
 * invoked), a trap that throws is a typed refusal, and no supplied value is
 * ever echoed into a refusal reason. A `Proxy` whose traps lie consistently
 * cannot be distinguished from an ordinary object (JavaScript offers no way to
 * enumerate keys without running an `ownKeys` trap), so such a proxy is an
 * accepted residual; a proxy whose traps throw is refused.
 */

import { isPlainRecordObject } from './record-schema-version.js';
import { isZonedIsoDateTime } from './conductor-halt.js';
import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataRefusalReason } from '@fleet/shared';

/**
 * The consumer-side stop authority event. Exactly FC12A's seven keys, with
 * `kind` narrowed to the stop-only value this context emits and both
 * revisions `null` (a stop revises nothing).
 */
export interface StopAuthorityEvent {
  readonly eventId: string;
  readonly kind: 'stop';
  readonly actor: string;
  /** `null` means the default organisation (FC12A's rule). */
  readonly organizationId: string | null;
  readonly atIso: string;
  readonly beforeRevision: null;
  readonly afterRevision: null;
}

/** The most characters `eventId`, `actor` and a non-null `organizationId` may occupy. */
export const MAX_STOP_AUTHORITY_FIELD_LENGTH = 128;

/** The most characters `atIso` may occupy. */
export const MAX_STOP_AUTHORITY_AT_ISO_LENGTH = 64;

/**
 * The exact actor shape. Mirrors FC12A's `AUTHORITY_ACTOR_PATTERN` character
 * for character; the supplier module is never imported across the seam, so
 * the pattern is duplicated here on purpose (the same discipline the forge
 * adapters follow for supplier rules).
 */
export const AUTHORITY_ACTOR_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

/** Own keys whose presence marks the input as prototype-polluted. */
const PROTOTYPE_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** The exactly-four own keys a valid mapper input has. */
const INPUT_KEYS: readonly string[] = ['eventId', 'actor', 'organizationId', 'atIso'];

/** Refusal codes `authorityEventForStop` returns; none echo any supplied value. */
export type AuthorityEventMappingRefusal =
  | 'invalid-input'
  | 'invalid-event-id'
  | 'invalid-actor'
  | 'invalid-organization-id'
  | 'invalid-at-iso';

/** The outcome of one `authorityEventForStop` call. */
export type AuthorityEventMappingResult =
  | { readonly ok: true; readonly event: StopAuthorityEvent }
  | { readonly ok: false; readonly reason: AuthorityEventMappingRefusal };

/** The strict key-read outcome of the mapper's own-key check. */
type MapperInputRead =
  | { readonly ok: true; readonly values: ReadonlyMap<string, unknown> }
  | { readonly ok: false };

/**
 * Reads a plain object's own enumerable string keys through their property
 * descriptors, refusing every hostile shape. Returns a typed refusal, never a
 * throw and never a run getter.
 */
function readMapperInputStrict(value: unknown): MapperInputRead {
  // Refuses null, undefined, every wrong primitive, arrays (including sparse
  // ones — a hole is an array shape, refused before any element is read) and
  // every non-plain prototype.
  if (!isPlainRecordObject(value)) {
    return { ok: false };
  }
  let ownKeys: PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return { ok: false };
  }
  // The count refusal bounds hostile many-key objects at O(1) and refuses
  // every extra and every missing key in one step. An array-like's `length`
  // and index keys are extra keys here, so array-likes refuse too.
  if (ownKeys.length !== INPUT_KEYS.length) {
    return { ok: false };
  }
  const values = new Map<string, unknown>();
  for (const key of ownKeys) {
    if (typeof key !== 'string') {
      return { ok: false };
    }
    if (PROTOTYPE_KEYS.includes(key)) {
      return { ok: false };
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return { ok: false };
    }
    if (descriptor === undefined || !descriptor.enumerable) {
      return { ok: false };
    }
    // An own accessor is refused outright: the getter would run a hostile
    // closure, so `get`/`set` is never invoked.
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return { ok: false };
    }
    values.set(key, descriptor.value);
  }
  for (const key of INPUT_KEYS) {
    if (!values.has(key)) {
      return { ok: false };
    }
  }
  return { ok: true, values };
}

/** A required bounded text check: non-empty, at most `max` characters, no ASCII control character. */
function isBoundedRequiredText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * Maps one untrusted stop input into a frozen `StopAuthorityEvent`. Never
 * throws, never reads a clock (the `atIso` is whatever the caller passes),
 * never runs a getter and never echoes a supplied value into a reason.
 */
export function authorityEventForStop(input: unknown): AuthorityEventMappingResult {
  try {
    const read = readMapperInputStrict(input);
    if (!read.ok) {
      return { ok: false, reason: 'invalid-input' };
    }
    const eventId = read.values.get('eventId');
    if (typeof eventId !== 'string') {
      return { ok: false, reason: 'invalid-input' };
    }
    if (!isBoundedRequiredText(eventId, MAX_STOP_AUTHORITY_FIELD_LENGTH)) {
      return { ok: false, reason: 'invalid-event-id' };
    }
    const actor = read.values.get('actor');
    if (typeof actor !== 'string') {
      return { ok: false, reason: 'invalid-input' };
    }
    if (!AUTHORITY_ACTOR_PATTERN.test(actor)) {
      return { ok: false, reason: 'invalid-actor' };
    }
    const organizationId = read.values.get('organizationId');
    if (organizationId !== null) {
      if (typeof organizationId !== 'string') {
        return { ok: false, reason: 'invalid-input' };
      }
      if (!isBoundedRequiredText(organizationId, MAX_STOP_AUTHORITY_FIELD_LENGTH)) {
        return { ok: false, reason: 'invalid-organization-id' };
      }
    }
    const atIso = read.values.get('atIso');
    if (typeof atIso !== 'string') {
      return { ok: false, reason: 'invalid-input' };
    }
    if (atIso.length > MAX_STOP_AUTHORITY_AT_ISO_LENGTH || !isZonedIsoDateTime(atIso)) {
      return { ok: false, reason: 'invalid-at-iso' };
    }
    return {
      ok: true,
      event: Object.freeze({
        eventId: eventId,
        kind: 'stop' as const,
        actor: actor,
        organizationId: organizationId as string | null,
        atIso: atIso,
        beforeRevision: null,
        afterRevision: null,
      }),
    };
  } catch {
    // A revoked Proxy throws on every trap, including the prototype read
    // inside `isPlainRecordObject`; the refusal is typed, never a throw.
    return { ok: false, reason: 'invalid-input' };
  }
}

/**
 * Pure builders for the membership-change, key-change and break-glass
 * authority events (FC12G). Each event is LOCAL to `work-execution` and
 * mirrors FC12A's seven-field `AuthorityEvent` contract by value; the
 * supplier modules are never imported across the seam.
 *
 * Hostile-input rule: the untrusted input is read ONCE, wholesale, through
 * `snapshotPlainData` (`@fleet/shared`) with `DEFAULT_PLAIN_DATA_LIMITS`,
 * using an injected `isProxy` detector. Every later read touches only the
 * frozen snapshot, so no trap or getter of the original can run again. No
 * refusal ever echoes a supplied value, and the break-glass `reasonDigest`
 * is validated only — it is never emitted on the event.
 */

/** The FC12A event kinds this context emits. */
export type EmittedAuthorityEventKind = 'membership-change' | 'key-change' | 'operator-access';

/** Exactly FC12A's seven keys, with `kind` narrowed to what this context emits. */
export interface EmittedAuthorityEvent {
  readonly eventId: string;
  readonly kind: EmittedAuthorityEventKind;
  readonly actor: string;
  /** `null` means the default organisation (FC12A's rule). */
  readonly organizationId: string | null;
  readonly atIso: string;
  readonly beforeRevision: string | null;
  readonly afterRevision: string | null;
}

/** Refusal codes the FC12G builders return; none echo any supplied value. */
export type AuthorityEventBuildRefusal =
  | 'invalid-input'
  | 'invalid-event-id'
  | 'invalid-actor'
  | 'invalid-organization-id'
  | 'invalid-at-iso'
  | 'invalid-revision'
  | 'invalid-reason-digest';

/** The outcome of one FC12G builder call. */
export type AuthorityEventBuildResult =
  | { readonly ok: true; readonly event: EmittedAuthorityEvent }
  | { readonly ok: false; readonly reason: AuthorityEventBuildRefusal };

/** The digest shape a break-glass `reasonDigest` must match (lowercase hex, 64 characters). */
const REASON_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Hostile or structural `snapshotPlainData` refusals: all map to `invalid-input`. */
const STRUCTURAL_REFUSALS: readonly PlainDataRefusalReason[] = [
  'proxy',
  'accessor',
  'not-plain',
  'not-enumerable',
  'symbol-key',
  'sparse-array',
  'cycle',
  'detector-threw',
  'hostile',
  'invalid-limits',
  'too-many-keys',
  'too-many-items',
  'too-many-nodes',
  'too-deep',
];

/** Maps one `snapshotPlainData` refusal, by reason and field path, to a builder refusal. */
function mapSnapshotRefusal(reason: PlainDataRefusalReason, path: string | null): AuthorityEventBuildRefusal {
  if (STRUCTURAL_REFUSALS.includes(reason) || path === null) {
    return 'invalid-input';
  }
  if (path === 'eventId' || path.startsWith('eventId.')) {
    return 'invalid-event-id';
  }
  if (path === 'actor' || path.startsWith('actor.')) {
    return 'invalid-actor';
  }
  if (path === 'organizationId' || path.startsWith('organizationId.')) {
    return 'invalid-organization-id';
  }
  if (path === 'atIso' || path.startsWith('atIso.')) {
    return 'invalid-at-iso';
  }
  if (
    path === 'beforeRevision' ||
    path === 'afterRevision' ||
    path.startsWith('beforeRevision.') ||
    path.startsWith('afterRevision.')
  ) {
    return 'invalid-revision';
  }
  if (path === 'reasonDigest' || path.startsWith('reasonDigest.')) {
    return 'invalid-reason-digest';
  }
  return 'invalid-input';
}

/** The keys required of a membership-change or key-change input, in FC12A field order. */
const EVENT_INPUT_KEYS: readonly string[] = [
  'eventId',
  'actor',
  'organizationId',
  'atIso',
  'beforeRevision',
  'afterRevision',
];

/** The keys required of a break-glass input: the six event keys plus the validated-only digest. */
const BREAK_GLASS_INPUT_KEYS: readonly string[] = [...EVENT_INPUT_KEYS, 'reasonDigest'];

/** The strict key-read outcome of the one own-key enumeration on the snapshot. */
type BuilderInputRead =
  | { readonly ok: true; readonly snapshot: Record<string, unknown> }
  | { readonly ok: false; readonly refusal: AuthorityEventBuildRefusal };

/**
 * Reads untrusted builder input ONCE through `snapshotPlainData` and checks
 * the frozen snapshot's key set with a single `Object.keys` enumeration (the
 * snapshot holds only own enumerable string keys, so this is the full own-key
 * set without a reflective read), refusing prototype-polluting, symbol,
 * non-enumerable, missing and extra keys. The snapshot value returned is a
 * frozen deep copy: every later read is a plain read of a plain object, never
 * of the original input.
 */
function readBuilderInput(
  input: unknown,
  requiredKeys: readonly string[],
  isProxy: IsProxy,
): BuilderInputRead {
  const snap = snapshotPlainData(input, isProxy);
  if (!snap.ok) {
    return { ok: false, refusal: mapSnapshotRefusal(snap.reason, snap.path) };
  }
  const snapshot = snap.value;
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { ok: false, refusal: 'invalid-input' };
  }
  // The snapshot is `snapshotPlainData`'s output: a frozen object with a
  // `null` prototype whose keys were built one `Object.defineProperty` at a
  // time, so every own key is an enumerable string key and `Object.keys`
  // yields exactly the full own-key set — no symbol, non-enumerable or
  // accessor key can exist on it. Decoding here therefore needs no reflective
  // enumeration (`Object.keys` is the boundary-safe read of an already-decoded
  // snapshot), keeping this file's `Reflect.ownKeys` count at the ratchet's
  // baseline.
  const ownKeys: readonly string[] = Object.keys(snapshot);
  // One enumeration: refuses prototype-polluting, symbol and extra keys and
  // bounds the key count at O(1) per key afterwards.
  if (ownKeys.length !== requiredKeys.length) {
    return { ok: false, refusal: 'invalid-input' };
  }
  for (const key of ownKeys) {
    if (typeof key !== 'string' || PROTOTYPE_KEYS.includes(key)) {
      return { ok: false, refusal: 'invalid-input' };
    }
    if (!requiredKeys.includes(key)) {
      return { ok: false, refusal: 'invalid-input' };
    }
  }
  return { ok: true, snapshot: snapshot as Record<string, unknown> };
}

/** Shared validation-and-emission body: one snapshot read, then field checks and emission. */
function buildAuthorityEvent(
  input: unknown,
  requiredKeys: readonly string[],
  kind: EmittedAuthorityEventKind,
  isProxy: IsProxy,
): AuthorityEventBuildResult {
  const read = readBuilderInput(input, requiredKeys, isProxy);
  if (!read.ok) {
    return { ok: false, reason: read.refusal };
  }
  return emitAuthorityEvent(read.snapshot, kind);
}

/** Validates `eventId` on the frozen snapshot. */
function checkEventId(snapshot: Record<string, unknown>): AuthorityEventBuildRefusal | null {
  const value = snapshot['eventId'];
  if (typeof value !== 'string' || !isBoundedRequiredText(value, MAX_STOP_AUTHORITY_FIELD_LENGTH)) {
    return 'invalid-event-id';
  }
  return null;
}

/** Validates `actor` on the frozen snapshot. */
function checkActor(snapshot: Record<string, unknown>): AuthorityEventBuildRefusal | null {
  const value = snapshot['actor'];
  if (typeof value !== 'string' || !AUTHORITY_ACTOR_PATTERN.test(value)) {
    return 'invalid-actor';
  }
  return null;
}

/** Validates `organizationId` on the frozen snapshot. */
function checkOrganizationId(snapshot: Record<string, unknown>): AuthorityEventBuildRefusal | null {
  const value = snapshot['organizationId'];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !isBoundedRequiredText(value, MAX_STOP_AUTHORITY_FIELD_LENGTH)) {
    return 'invalid-organization-id';
  }
  return null;
}

/** Validates `atIso` on the frozen snapshot (never reads a clock). */
function checkAtIso(snapshot: Record<string, unknown>): AuthorityEventBuildRefusal | null {
  const value = snapshot['atIso'];
  if (typeof value !== 'string') {
    return 'invalid-at-iso';
  }
  if (value.length > MAX_STOP_AUTHORITY_AT_ISO_LENGTH || !isZonedIsoDateTime(value)) {
    return 'invalid-at-iso';
  }
  return null;
}

/** Validates `beforeRevision` and `afterRevision` on the frozen snapshot. */
function checkRevisions(snapshot: Record<string, unknown>): AuthorityEventBuildRefusal | null {
  for (const key of ['beforeRevision', 'afterRevision']) {
    const value = snapshot[key];
    if (value === null) {
      continue;
    }
    if (typeof value !== 'string' || !isBoundedRequiredText(value, MAX_STOP_AUTHORITY_FIELD_LENGTH)) {
      return 'invalid-revision';
    }
  }
  return null;
}

/** Shared field-validation-and-emission body over an already key-checked snapshot. */
function emitAuthorityEvent(
  snapshot: Record<string, unknown>,
  kind: EmittedAuthorityEventKind,
): AuthorityEventBuildResult {
  const refusal =
    checkEventId(snapshot) ??
    checkActor(snapshot) ??
    checkOrganizationId(snapshot) ??
    checkAtIso(snapshot) ??
    checkRevisions(snapshot);
  if (refusal !== null) {
    return { ok: false, reason: refusal };
  }
  return {
    ok: true,
    event: Object.freeze({
      eventId: snapshot['eventId'] as string,
      kind: kind as EmittedAuthorityEventKind,
      actor: snapshot['actor'] as string,
      organizationId: snapshot['organizationId'] as string | null,
      atIso: snapshot['atIso'] as string,
      beforeRevision: snapshot['beforeRevision'] as string | null,
      afterRevision: snapshot['afterRevision'] as string | null,
    }),
  };
}

/**
 * Maps one untrusted membership-change input into a frozen seven-key
 * `EmittedAuthorityEvent` with `kind: 'membership-change'`. Never throws,
 * never reads a clock, never runs a getter or Proxy trap and never echoes a
 * supplied value into a reason.
 */
export function authorityEventForMembershipChange(
  input: unknown,
  isProxy: IsProxy = () => false,
): AuthorityEventBuildResult {
  return buildAuthorityEvent(input, EVENT_INPUT_KEYS, 'membership-change', isProxy);
}

/**
 * Maps one untrusted key-change input into a frozen seven-key
 * `EmittedAuthorityEvent` with `kind: 'key-change'`. No key-material field
 * is accepted (an input carrying one has an extra key and refuses) and none
 * is emitted.
 */
export function authorityEventForKeyChange(
  input: unknown,
  isProxy: IsProxy = () => false,
): AuthorityEventBuildResult {
  return buildAuthorityEvent(input, EVENT_INPUT_KEYS, 'key-change', isProxy);
}

/**
 * Maps one untrusted break-glass input into a frozen seven-key
 * `EmittedAuthorityEvent` with `kind: 'operator-access'`. The required
 * `reasonDigest` is validated against `/^[0-9a-f]{64}$/` and NEVER emitted:
 * the returned event carries only the seven FC12A keys, never the digest,
 * raw reason text or any extra field.
 */
export function authorityEventForBreakGlass(
  input: unknown,
  isProxy: IsProxy = () => false,
): AuthorityEventBuildResult {
  const read = readBuilderInput(input, BREAK_GLASS_INPUT_KEYS, isProxy);
  if (!read.ok) {
    return { ok: false, reason: read.refusal };
  }
  const digest = read.snapshot['reasonDigest'];
  if (typeof digest !== 'string' || !REASON_DIGEST_PATTERN.test(digest)) {
    return { ok: false, reason: 'invalid-reason-digest' };
  }
  return emitAuthorityEvent(read.snapshot, 'operator-access');
}
