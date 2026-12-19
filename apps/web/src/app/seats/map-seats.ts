/**
 * Pure mapping from the seat read routes' wire envelopes to the Seats view's
 * records. Every payload is untrusted: only own data properties are read
 * (never getters — `Object.getOwnPropertyDescriptor` first), non-plain
 * objects, arrays where objects are expected (and the reverse), and
 * prototype-polluting keys are refused, and list lengths are capped. One
 * malformed field refuses the whole envelope so the page reports the read as
 * unexpected instead of trusting a shape it cannot read. Unknown extra
 * fields are ignored (the API may add fields).
 */

export type SeatBilling = "metered" | "plan" | "unknown" | "mismatch";
export type SeatCostClass = "free" | "plan-quota" | "paid";
export type SeatChainRole =
  | "first-pass"
  | "fix"
  | "review"
  | "high-risk-reviewer";

export const SEAT_CHAIN_ROLES: readonly SeatChainRole[] = [
  "first-pass",
  "fix",
  "review",
  "high-risk-reviewer",
];

/** Bound on the number of seat definitions one catalog may carry. */
export const MAX_SEATS = 256;
/** Bound on the number of steps one role chain may carry. */
export const MAX_CHAINS = 16;
/** Bound on the other lists (unhealthy ids, fallback chain, skipped seats). */
export const MAX_SEAT_LIST = 256;

export interface SeatRecordView {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  readonly variant: string | null;
  readonly agent: string | null;
  readonly costClass: SeatCostClass;
  readonly billing: SeatBilling;
  readonly health: "healthy" | "unhealthy";
}

export interface SeatChainView {
  readonly role: SeatChainRole;
  readonly seatIds: readonly string[];
}

export interface SeatPolicyView {
  readonly rotate: readonly string[];
  readonly cooldownMinutes: number;
  readonly observationCooldownMinutes: number;
}

export type SeatCatalogView =
  | {
      readonly outcome: "ok";
      readonly seats: readonly SeatRecordView[];
      readonly chains: readonly SeatChainView[];
      readonly unhealthySeatIds: readonly string[];
      readonly policy: SeatPolicyView;
    }
  | { readonly outcome: "absent" }
  | { readonly outcome: "unknown" };

export interface SeatFallbackView {
  readonly id: string;
  readonly on: string | null;
  readonly costClass: SeatCostClass;
  readonly billing: SeatBilling;
}

export interface SkippedSeatView {
  readonly id: string;
  readonly reason: string;
  readonly untilIso: string | null;
  readonly observationId: string | null;
}

export interface SeatTicketView {
  readonly read: number;
  readonly revision: number;
  readonly advisory: true;
}

export type SeatNextView = {
  readonly outcome: "selected" | "pinned" | "exhausted";
  readonly asOfIso: string;
  readonly pinReason: string | null;
  readonly seat: SeatRecordView | null;
  readonly fallbackChain: readonly SeatFallbackView[];
  readonly skipped: readonly SkippedSeatView[];
  readonly ticket: SeatTicketView | null;
  readonly busyUnknown: boolean | null;
  readonly startingSeatLine: string | null;
};

const BANNED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEALTHS: readonly ("healthy" | "unhealthy")[] = ["healthy", "unhealthy"];

function parseHealth(value: string): "healthy" | "unhealthy" | null {
  return HEALTHS.includes(value as "healthy" | "unhealthy")
    ? (value as "healthy" | "unhealthy")
    : null;
}
const BILLINGS = new Set<SeatBilling>([
  "metered",
  "plan",
  "unknown",
  "mismatch",
]);
const COST_CLASSES = new Set<SeatCostClass>(["free", "plan-quota", "paid"]);
const ABSENT = Symbol("field absent");
const REFUSED = Symbol("field refused");

type Field<T> = T | typeof ABSENT | typeof REFUSED;

function isAbsent<T>(value: Field<T>): value is typeof ABSENT {
  return value === ABSENT;
}

function isRefused<T>(value: Field<T>): value is typeof REFUSED {
  return value === REFUSED;
}

function isMissing<T>(value: Field<T>): value is typeof ABSENT | typeof REFUSED {
  return value === ABSENT || value === REFUSED;
}

/**
 * A plain object with a `Object.prototype` (or null) prototype and no
 * prototype-polluting own key. Arrays and class instances are refused.
 */
function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return null;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (BANNED_KEYS.has(key)) {
      return null;
    }
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one own data property without ever invoking it: an accessor
 * (getter/setter) property is a refusal, an absent key is `ABSENT`.
 */
function ownProperty(
  record: Record<string, unknown>,
  key: string,
): { readonly found: boolean; readonly value: unknown } | null {
  if (BANNED_KEYS.has(key)) {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    return { found: false, value: undefined };
  }
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return null;
  }
  return { found: true, value: descriptor.value };
}

/**
 * Reads one array element by its own index property without ever invoking
 * it: an accessor element is a refusal, and so is a hole — a JSON array
 * cannot have one, so a missing index means the shape is not trusted.
 */
function arrayElement(
  value: readonly unknown[],
  index: number,
): { readonly value: unknown } | null {
  const descriptor = Object.getOwnPropertyDescriptor(value, index);
  if (descriptor === undefined) {
    return null;
  }
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return null;
  }
  return { value: descriptor.value };
}

function readString(
  record: Record<string, unknown>,
  key: string,
): Field<string> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found || typeof property.value !== "string") {
    return ABSENT;
  }
  return property.value;
}

function readNullableString(
  record: Record<string, unknown>,
  key: string,
): Field<string | null> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found) {
    return ABSENT;
  }
  if (property.value === null) {
    return null;
  }
  return typeof property.value === "string" ? property.value : ABSENT;
}

/** An optional nullable string: present but the wrong type is a refusal. */
function readOptionalNullableString(
  record: Record<string, unknown>,
  key: string,
): Field<string | null> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found) {
    return ABSENT;
  }
  if (property.value === null) {
    return null;
  }
  return typeof property.value === "string" ? property.value : REFUSED;
}

/** An optional nullable non-negative integer: wrong type is a refusal. */
function readOptionalNullableInteger(
  record: Record<string, unknown>,
  key: string,
): Field<number | null> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found) {
    return ABSENT;
  }
  if (property.value === null) {
    return null;
  }
  const value = property.value;
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : REFUSED;
}

/** An optional boolean: present but the wrong type is a refusal. */
function readOptionalBoolean(
  record: Record<string, unknown>,
  key: string,
): Field<boolean> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found) {
    return ABSENT;
  }
  return typeof property.value === "boolean" ? property.value : REFUSED;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
): Field<boolean> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found || typeof property.value !== "boolean") {
    return ABSENT;
  }
  return property.value;
}

function readNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): Field<number> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  const value = property.value;
  if (
    !property.found ||
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    return ABSENT;
  }
  return value;
}

function readRecord(
  record: Record<string, unknown>,
  key: string,
): Field<Record<string, unknown>> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found) {
    return ABSENT;
  }
  const value = plainRecord(property.value);
  return value === null ? ABSENT : value;
}

function readArray(
  record: Record<string, unknown>,
  key: string,
  bound: number,
): Field<readonly unknown[]> {
  const property = ownProperty(record, key);
  if (property === null) {
    return REFUSED;
  }
  if (!property.found || !Array.isArray(property.value)) {
    return ABSENT;
  }
  if (property.value.length > bound) {
    return REFUSED;
  }
  return property.value;
}

function parseBilling(value: unknown): SeatBilling | null {
  return typeof value === "string" && BILLINGS.has(value as SeatBilling)
    ? (value as SeatBilling)
    : null;
}

function parseCostClass(value: unknown): SeatCostClass | null {
  return typeof value === "string" && COST_CLASSES.has(value as SeatCostClass)
    ? (value as SeatCostClass)
    : null;
}

function parseSeatRecord(value: unknown): SeatRecordView | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const id = readString(record, "id");
  const tool = readString(record, "tool");
  const model = readString(record, "model");
  const variant = readNullableString(record, "variant");
  const agent = readNullableString(record, "agent");
  const health = readString(record, "health");
  if (
    isRefused(id) ||
    isAbsent(id) ||
    isRefused(tool) ||
    isAbsent(tool) ||
    isRefused(model) ||
    isAbsent(model) ||
    isRefused(variant) ||
    isAbsent(variant) ||
    isRefused(agent) ||
    isAbsent(agent) ||
    isRefused(health) ||
    isAbsent(health)
  ) {
    return null;
  }
  const healthValue = parseHealth(health);
  if (healthValue === null) {
    return null;
  }
  const costClassProperty = ownProperty(record, "costClass");
  if (costClassProperty === null || !costClassProperty.found) {
    return null;
  }
  const costClass = parseCostClass(costClassProperty.value);
  if (costClass === null) {
    return null;
  }
  const billingProperty = ownProperty(record, "billing");
  if (billingProperty === null || !billingProperty.found) {
    return null;
  }
  const billing = parseBilling(billingProperty.value);
  if (billing === null) {
    return null;
  }
  return {
    id,
    tool,
    model,
    variant,
    agent,
    costClass,
    billing,
    health: healthValue,
  };
}

function parseChainSteps(
  role: SeatChainRole,
  value: unknown,
): SeatChainView | null {
  if (!Array.isArray(value) || value.length > MAX_CHAINS) {
    return null;
  }
  const seatIds: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const element = arrayElement(value, index);
    if (element === null) {
      return null;
    }
    const record = plainRecord(element.value);
    if (record === null) {
      return null;
    }
    const seatId = readString(record, "seatId");
    if (isRefused(seatId) || isAbsent(seatId)) {
      return null;
    }
    seatIds.push(seatId);
  }
  return { role, seatIds };
}

function parseChains(value: unknown): readonly SeatChainView[] | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const chains: SeatChainView[] = [];
  for (const role of SEAT_CHAIN_ROLES) {
    const property = ownProperty(record, role);
    if (property === null || !property.found) {
      return null;
    }
    const chain = parseChainSteps(role, property.value);
    if (chain === null) {
      return null;
    }
    chains.push(chain);
  }
  return chains;
}

function parseRotate(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_SEAT_LIST) {
    return null;
  }
  const roles: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const element = arrayElement(value, index);
    if (element === null) {
      return null;
    }
    if (
      typeof element.value !== "string" ||
      !SEAT_CHAIN_ROLES.includes(element.value as SeatChainRole)
    ) {
      return null;
    }
    roles.push(element.value);
  }
  return roles;
}

function parsePolicy(value: unknown): SeatPolicyView | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const seats = readRecord(record, "seats");
  if (isRefused(seats) || isAbsent(seats)) {
    return null;
  }
  const rotateProperty = ownProperty(seats, "rotate");
  if (rotateProperty === null || !rotateProperty.found) {
    return null;
  }
  const rotate = parseRotate(rotateProperty.value);
  if (rotate === null) {
    return null;
  }
  const cooldownMinutes = readNonNegativeInteger(seats, "cooldownMinutes");
  const observationCooldownMinutes = readNonNegativeInteger(
    seats,
    "observationCooldownMinutes",
  );
  if (
    isRefused(cooldownMinutes) ||
    isAbsent(cooldownMinutes) ||
    isRefused(observationCooldownMinutes) ||
    isAbsent(observationCooldownMinutes)
  ) {
    return null;
  }
  return {
    rotate,
    cooldownMinutes,
    observationCooldownMinutes,
  };
}

function parseUnhealthySeatIds(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const ids: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const element = arrayElement(value, index);
    if (element === null) {
      return null;
    }
    if (typeof element.value !== "string") {
      return null;
    }
    ids.push(element.value);
  }
  return ids;
}

function parseCatalogOk(result: Record<string, unknown>): SeatCatalogView | null {
  const catalog = readRecord(result, "catalog");
  if (isRefused(catalog) || isAbsent(catalog)) {
    return null;
  }
  const rawSeats = readArray(catalog, "seats", MAX_SEATS);
  if (isRefused(rawSeats) || isAbsent(rawSeats)) {
    return null;
  }
  const seats: SeatRecordView[] = [];
  for (let index = 0; index < rawSeats.length; index++) {
    const element = arrayElement(rawSeats, index);
    if (element === null) {
      return null;
    }
    const parsed = parseSeatRecord(element.value);
    if (parsed === null) {
      return null;
    }
    seats.push(parsed);
  }
  const chainsProperty = ownProperty(catalog, "chains");
  if (chainsProperty === null || !chainsProperty.found) {
    return null;
  }
  const chains = parseChains(chainsProperty.value);
  if (chains === null) {
    return null;
  }
  const planProperty = ownProperty(result, "plan");
  if (
    planProperty === null ||
    !planProperty.found ||
    plainRecord(planProperty.value) === null
  ) {
    return null;
  }
  const unhealthy = readArray(result, "unhealthySeatIds", MAX_SEAT_LIST);
  const policy = readRecord(result, "policy");
  if (isRefused(unhealthy) || isAbsent(unhealthy)) {
    return null;
  }
  const unhealthySeatIds = parseUnhealthySeatIds(unhealthy);
  if (unhealthySeatIds === null) {
    return null;
  }
  if (isRefused(policy) || isAbsent(policy)) {
    return null;
  }
  const parsedPolicy = parsePolicy(policy);
  if (parsedPolicy === null) {
    return null;
  }
  return {
    outcome: "ok",
    seats,
    chains,
    unhealthySeatIds,
    policy: parsedPolicy,
  };
}

/**
 * Parses the `GET /v1/seats` envelope. `null` on any non-`"OK"` code,
 * unknown outcome, or malformed catalog field.
 */
export function parseSeatCatalogEnvelope(
  payload: unknown,
): SeatCatalogView | null {
  const envelope = plainRecord(payload);
  if (envelope === null) {
    return null;
  }
  const code = readString(envelope, "code");
  if (isRefused(code) || isAbsent(code) || code !== "OK") {
    return null;
  }
  const result = readRecord(envelope, "result");
  if (isRefused(result) || isAbsent(result)) {
    return null;
  }
  const outcome = readString(result, "outcome");
  if (isRefused(outcome) || isAbsent(outcome)) {
    return null;
  }
  if (outcome === "absent" || outcome === "unknown") {
    return { outcome };
  }
  if (outcome !== "ok") {
    return null;
  }
  return parseCatalogOk(result);
}

function parseFallbackEntry(value: unknown): SeatFallbackView | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const id = readString(record, "id");
  const on = readNullableString(record, "on");
  if (
    isRefused(id) ||
    isAbsent(id) ||
    isRefused(on) ||
    isAbsent(on)
  ) {
    return null;
  }
  const costClassProperty = ownProperty(record, "costClass");
  if (costClassProperty === null || !costClassProperty.found) {
    return null;
  }
  const costClass = parseCostClass(costClassProperty.value);
  if (costClass === null) {
    return null;
  }
  const billingProperty = ownProperty(record, "billing");
  if (billingProperty === null || !billingProperty.found) {
    return null;
  }
  const billing = parseBilling(billingProperty.value);
  if (billing === null) {
    return null;
  }
  return { id, on, costClass, billing };
}

function parseSkippedEntry(value: unknown): SkippedSeatView | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const id = readString(record, "id");
  const reason = readString(record, "reason");
  if (isRefused(id) || isAbsent(id) || isRefused(reason) || isAbsent(reason)) {
    return null;
  }
  const until = readOptionalNullableString(record, "until");
  const observationId = readOptionalNullableString(record, "observationId");
  if (isRefused(until) || isRefused(observationId)) {
    return null;
  }
  return {
    id,
    reason,
    untilIso: isAbsent(until) ? null : until,
    observationId: isAbsent(observationId) ? null : observationId,
  };
}

function parseTicket(value: unknown): SeatTicketView | null {
  const record = plainRecord(value);
  if (record === null) {
    return null;
  }
  const read = readNonNegativeInteger(record, "read");
  const revision = readNonNegativeInteger(record, "revision");
  if (
    isRefused(read) ||
    isAbsent(read) ||
    isRefused(revision) ||
    isAbsent(revision)
  ) {
    return null;
  }
  const advisory = readBoolean(record, "advisory");
  if (isRefused(advisory) || isAbsent(advisory) || advisory !== true) {
    return null;
  }
  return { read, revision, advisory: true };
}

function parseNextEnvelopeHeader(payload: unknown): {
  readonly result: Record<string, unknown>;
  readonly outcome: "selected" | "pinned" | "exhausted";
  readonly asOfIso: string;
} | null {
  const envelope = plainRecord(payload);
  if (envelope === null) {
    return null;
  }
  const code = readString(envelope, "code");
  if (isMissing(code) || code !== "OK") {
    return null;
  }
  const result = readRecord(envelope, "result");
  if (isMissing(result)) {
    return null;
  }
  const outcome = readString(result, "outcome");
  if (isMissing(outcome)) {
    return null;
  }
  if (outcome !== "selected" && outcome !== "pinned" && outcome !== "exhausted") {
    return null;
  }
  const asOfIso = readString(result, "asOfIso");
  if (isMissing(asOfIso)) {
    return null;
  }
  return { result, outcome, asOfIso };
}

function parseNextInput(result: Record<string, unknown>): boolean {
  // The contract requires the echoed query `input`; a missing or malformed
  // one refuses the envelope.
  const input = readRecord(result, "input");
  if (isMissing(input)) {
    return false;
  }
  const inputProjectId = readString(input, "projectId");
  const inputRole = readString(input, "role");
  if (
    isMissing(inputProjectId) ||
    isMissing(inputRole) ||
    !SEAT_CHAIN_ROLES.includes(inputRole as SeatChainRole)
  ) {
    return false;
  }
  const inputKind = readOptionalNullableString(input, "kind");
  const inputWorkOrderId = readOptionalNullableString(input, "workOrderId");
  const inputAttemptId = readOptionalNullableString(input, "attemptId");
  const inputRound = readOptionalNullableInteger(input, "round");
  return !(
    isRefused(inputKind) ||
    isRefused(inputWorkOrderId) ||
    isRefused(inputAttemptId) ||
    isRefused(inputRound)
  );
}

function parseNextPinReason(
  result: Record<string, unknown>,
  outcome: "selected" | "pinned" | "exhausted",
): { readonly pinReason: string | null } | null {
  if (outcome !== "pinned") {
    return { pinReason: null };
  }
  const pinReason = readString(result, "pinReason");
  if (isMissing(pinReason)) {
    return null;
  }
  return { pinReason };
}

function parseNextSeat(
  result: Record<string, unknown>,
): { readonly seat: SeatRecordView | null } | null {
  const rawSeat = ownProperty(result, "seat");
  if (rawSeat === null || !rawSeat.found) {
    return null;
  }
  if (rawSeat.value === null) {
    return { seat: null };
  }
  const seat = parseSeatRecord(rawSeat.value);
  if (seat === null) {
    return null;
  }
  return { seat };
}

function parseNextList<T>(
  result: Record<string, unknown>,
  key: string,
  parseItem: (value: unknown) => T | null,
): readonly T[] | null {
  const rawList = readArray(result, key, MAX_SEAT_LIST);
  if (isMissing(rawList)) {
    return null;
  }
  const items: T[] = [];
  for (let index = 0; index < rawList.length; index++) {
    const element = arrayElement(rawList, index);
    if (element === null) {
      return null;
    }
    const parsed = parseItem(element.value);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return items;
}

function parseNextTicket(
  result: Record<string, unknown>,
): { readonly ticket: SeatTicketView | null } | null {
  const rawTicket = ownProperty(result, "ticket");
  if (rawTicket === null) {
    return null;
  }
  if (!rawTicket.found) {
    return null;
  }
  if (rawTicket.value === null) {
    return { ticket: null };
  }
  const ticket = parseTicket(rawTicket.value);
  if (ticket === null) {
    return null;
  }
  return { ticket };
}

/**
 * Parses the `GET /v1/seats/next` envelope. `null` on any non-`"OK"` code,
 * unknown outcome, missing `pinReason` for `pinned`, or malformed field.
 */
export function parseSeatNextEnvelope(payload: unknown): SeatNextView | null {
  const header = parseNextEnvelopeHeader(payload);
  if (header === null) {
    return null;
  }
  if (!parseNextInput(header.result)) {
    return null;
  }
  const pinReason = parseNextPinReason(header.result, header.outcome);
  if (pinReason === null) {
    return null;
  }
  const seat = parseNextSeat(header.result);
  if (seat === null) {
    return null;
  }
  const fallbackChain = parseNextList(
    header.result,
    "fallbackChain",
    parseFallbackEntry,
  );
  if (fallbackChain === null) {
    return null;
  }
  const skipped = parseNextList(header.result, "skipped", parseSkippedEntry);
  if (skipped === null) {
    return null;
  }
  const ticket = parseNextTicket(header.result);
  if (ticket === null) {
    return null;
  }
  const busyUnknown = readOptionalBoolean(header.result, "busyUnknown");
  if (isRefused(busyUnknown)) {
    return null;
  }
  const startingSeatLine = readOptionalNullableString(
    header.result,
    "startingSeatLine",
  );
  if (isRefused(startingSeatLine)) {
    return null;
  }
  return {
    outcome: header.outcome,
    asOfIso: header.asOfIso,
    pinReason: pinReason.pinReason,
    seat: seat.seat,
    fallbackChain,
    skipped,
    ticket: ticket.ticket,
    busyUnknown: isAbsent(busyUnknown) ? null : busyUnknown,
    startingSeatLine: isAbsent(startingSeatLine) ? null : startingSeatLine,
  };
}
