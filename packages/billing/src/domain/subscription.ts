/**
 * Subscription: the pure subscription state aggregate for @fleet/billing
 * (FC14B). Structure only: nothing here bills, charges, or contacts anything.
 * Pure domain code: no Node, filesystem, subprocess, network or vendor
 * imports, no clock reads, no randomness, no I/O, no `console.*`, and nothing
 * throws on hostile input.
 *
 * No amounts, no payment method, and no provider customer id appear anywhere
 * in this module. `priceVersionId` references FC14A's record but FC14A is not
 * yet merged, so it is validated locally as a string identifier only — no
 * cross-unit import.
 *
 * Hostile-input posture: `parseSubscription`, `applySubscriptionEvent` and
 * `newRunsAllowed` treat their inputs as untrusted. Every object is copied
 * ONCE by the shared `snapshotPlainData` guard from `@fleet/shared`, which
 * reads own properties through their descriptors only (no getter, setter or
 * Proxy `get` trap ever runs, and no value can change between check and use)
 * and refuses accessors, non-enumerable and symbol keys, sparse arrays,
 * non-plain prototypes and, with a detector, Proxies; `readExactRecord` then
 * refuses missing, extra and prototype-polluting keys. Every refusal is the
 * typed reason `invalid-input` (or `illegal-transition` for a table miss); no
 * input value is ever echoed back.
 *
 * Cost bound: the snapshot's own-key enumeration is the minimum any correct
 * hidden-key refusal must do, O(own keys) capped at `maxKeys: 4` /
 * `maxNodes: 8`; beyond it every check is O(1) — exact key-set equality over
 * 4 keys, identifier checks over at most 63 characters, and one table lookup.
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";

/** Every lifecycle state a subscription can hold. */
export const SUBSCRIPTION_STATES = Object.freeze([
  "trialing",
  "active",
  "past-due",
  "suspended",
  "cancelled",
] as const);

export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

/** Every lifecycle event a subscription can receive. */
export const SUBSCRIPTION_EVENTS = Object.freeze([
  "start",
  "activate",
  "mark-past-due",
  "suspend",
  "resume",
  "cancel",
] as const);

export type SubscriptionEvent = (typeof SUBSCRIPTION_EVENTS)[number];

/**
 * A subscription: which organization, plan and price version it belongs to
 * and which lifecycle state it holds. `priceVersionId` references FC14A's
 * record; until FC14A merges it is validated locally as a string identifier.
 */
export interface Subscription {
  readonly organizationId: string;
  readonly planId: string;
  readonly priceVersionId: string;
  readonly state: SubscriptionState;
}

/** Refusal reasons: hostile input, or a transition the table does not allow. */
export type SubscriptionRefusalReason = "invalid-input" | "illegal-transition";

/** The typed result of `parseSubscription`. */
export type SubscriptionParse =
  | { readonly ok: true; readonly subscription: Subscription }
  | { readonly ok: false; readonly reason: "invalid-input" };

/** The typed result of `applySubscriptionEvent`. */
export type SubscriptionTransition =
  | { readonly ok: true; readonly subscription: Subscription }
  | { readonly ok: false; readonly reason: SubscriptionRefusalReason };

/**
 * The explicit transition table over `SubscriptionState` x `SubscriptionEvent`.
 * Deep-frozen: the outer table and every inner state row are frozen, so the
 * table cannot be mutated to smuggle an illegal transition. `start` is not an
 * allowed transition from any existing state, and `cancelled` is terminal.
 */
export const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionState, Readonly<Partial<Record<SubscriptionEvent, SubscriptionState>>>>
> = Object.freeze({
  trialing: Object.freeze({
    activate: "active",
    "mark-past-due": "past-due",
    suspend: "suspended",
    cancel: "cancelled",
  }),
  active: Object.freeze({
    "mark-past-due": "past-due",
    suspend: "suspended",
    cancel: "cancelled",
  }),
  "past-due": Object.freeze({
    resume: "active",
    suspend: "suspended",
    cancel: "cancelled",
  }),
  suspended: Object.freeze({
    resume: "active",
    cancel: "cancelled",
  }),
  cancelled: Object.freeze({}),
});

/** Identifier shape shared by `organizationId`, `planId` and `priceVersionId`. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The four own keys `parseSubscription` accepts, no more and no fewer. */
const SUBSCRIPTION_KEYS = ["organizationId", "planId", "priceVersionId", "state"] as const;

type ReadResult =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false };

/** A detector that detects nothing, used when the caller supplies none. */
const NO_DETECTOR: IsProxy = () => false;

/**
 * Snapshot an unknown value into a frozen plain record with exactly the
 * expected keys. `snapshotPlainData` copies the value once, reading every own
 * property through its descriptor, and refuses hidden (non-enumerable or
 * symbol) keys, accessors, non-plain prototypes and, with a detector,
 * Proxies; this function then requires the key set to be exactly
 * `expectedKeys` (which also refuses `__proto__`, `constructor` and
 * `prototype`, none of which is expected) and rejects non-object and array
 * roots.
 *
 * Cost bound: O(maxKeys + 1) for the snapshot's bounded enumeration (the
 * kernel counts enumerable own keys with an early exit at `maxKeys + 1`, so
 * an over-wide object is refused without materialising its key list), then
 * O(expectedKeys.length) for key-set equality. Never throws; every refusal is
 * a bare `{ ok: false }`.
 */
function readExactRecord(
  input: unknown,
  expectedKeys: readonly string[],
  maxDepth: number,
  isProxy: IsProxy | undefined,
): ReadResult {
  const snapshot = snapshotPlainData(input, isProxy ?? NO_DETECTOR, {
    maxDepth,
    maxKeys: expectedKeys.length,
    maxArrayLength: 0,
    maxNodes: 8,
    maxStringLength: 4096,
  });
  if (!snapshot.ok) {
    return { ok: false };
  }
  const value = snapshot.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  const keys = Object.keys(value);
  if (keys.length !== expectedKeys.length || !keys.every((key) => expectedKeys.includes(key))) {
    return { ok: false };
  }
  return { ok: true, value: value as Readonly<Record<string, unknown>> };
}

/**
 * Whether `value` is a well-formed identifier. Cost bound: O(1) — one type
 * check, one length bound and one bounded regular-expression match over at
 * most 63 characters.
 */
function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 63 && ID_PATTERN.test(value);
}

/** The two states from which new runs may start. */
const RUNNABLE_STATES: readonly SubscriptionState[] = ["trialing", "active"];

/**
 * Parse an unknown value into a `Subscription`. Every field is read through
 * its own data-property descriptor (see `readExactRecord`), so getters never
 * run and Proxies are refused or bounded; excess keys are refused by the
 * bounded census of `readExactRecord` before any descriptor is read.
 *
 * Cost bound: O(1) per the bounds documented on `readExactRecord` and
 * `isIdentifier`. Never throws, never echoes input values: every refusal is
 * `invalid-input`.
 */
export function parseSubscription(raw: unknown, isProxy?: IsProxy): SubscriptionParse {
  const read = readExactRecord(raw, SUBSCRIPTION_KEYS, 1, isProxy);
  if (!read.ok) {
    return { ok: false, reason: "invalid-input" };
  }
  const { organizationId, planId, priceVersionId, state } = read.value;
  if (!isIdentifier(organizationId) || !isIdentifier(planId) || !isIdentifier(priceVersionId)) {
    return { ok: false, reason: "invalid-input" };
  }
  if (!SUBSCRIPTION_STATES.includes(state as SubscriptionState)) {
    return { ok: false, reason: "invalid-input" };
  }
  const subscription: Subscription = {
    organizationId,
    planId,
    priceVersionId,
    state: state as SubscriptionState,
  };
  return { ok: true, subscription: Object.freeze(subscription) };
}

/**
 * Apply a lifecycle event to a parsed subscription's state. The input
 * subscription and event are treated as untrusted; the transition table is
 * consulted by O(1) lookup and an unknown pair is a typed
 * `illegal-transition` refusal that leaves the input untouched. On success a
 * NEW frozen subscription is returned with the next state.
 *
 * Cost bound: O(1) beyond the parse — one membership check over the fixed
 * six-event list and one table lookup. Never throws, never echoes input.
 */
export function applySubscriptionEvent(
  state: unknown,
  event: unknown,
  isProxy?: IsProxy,
): SubscriptionTransition {
  const parsed = parseSubscription(state, isProxy);
  if (!parsed.ok) {
    return { ok: false, reason: "invalid-input" };
  }
  if (typeof event !== "string" || !SUBSCRIPTION_EVENTS.includes(event as SubscriptionEvent)) {
    return { ok: false, reason: "invalid-input" };
  }
  const row = SUBSCRIPTION_TRANSITIONS[parsed.subscription.state];
  const nextState = Object.hasOwn(row, event) ? row[event as SubscriptionEvent] : undefined;
  if (nextState === undefined) {
    return { ok: false, reason: "illegal-transition" };
  }
  const next: Subscription = { ...parsed.subscription, state: nextState };
  return { ok: true, subscription: Object.freeze(next) };
}

/**
 * Whether new runs may start in the given state. A bare state string is
 * accepted directly; anything else is parsed as a subscription. Unknown or
 * hostile input is `false`, never a throw and never a pass.
 *
 * Cost bound: O(1) for the string path; O(1) per `parseSubscription` for the
 * parse path. Never throws, never invokes a getter.
 */
export function newRunsAllowed(state: unknown, isProxy?: IsProxy): boolean {
  if (typeof state === "string") {
    return RUNNABLE_STATES.includes(state as SubscriptionState);
  }
  const parsed = parseSubscription(state, isProxy);
  return parsed.ok && RUNNABLE_STATES.includes(parsed.subscription.state);
}
