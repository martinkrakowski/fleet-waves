/**
 * Strict mapping from the `GET /v1/work-orders` envelope to the typed
 * work-order brief list. Only recorded fields are carried: host, transport,
 * port and path fields (`briefPackagePath`, `worktreePath`) are deliberately
 * not parsed (rule 6). Every refusal is a typed `null` — the parser never
 * throws, never invokes a getter and never coerces an unknown value into a
 * default.
 */

import type {
  AttemptBriefSummary,
  WorkOrderBriefEntry,
  WorkOrderBriefItem,
  WorkOrderBriefList,
} from "./brief-wire";

/** Upper bound on work-order entries carried into a page. */
export const MAX_WORK_ORDER_ENTRIES = 500;
/** Upper bound on every parsed string field and on list fields. */
export const MAX_WORK_ORDER_STRING_LENGTH = 2_000;
export const MAX_WORK_ORDER_LIST_LENGTH = 50;

/**
 * Strict record check: arrays, primitives and `null` are never records, and a
 * record with an exotic prototype is refused too — an inherited accessor
 * otherwise resolves on every plain field read below.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * True when any own property of the record is an accessor. Accessors are never
 * invoked; a record that carries one is refused rather than read.
 */
function hasOwnAccessor(record: Record<string, unknown>): boolean {
  const descriptors = Object.getOwnPropertyDescriptors(record) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  // `Reflect.ownKeys` also walks symbol keys: a record is never iterated, but
  // a symbol-keyed accessor is still an accessor and is refused all the same.
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key]!;
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * The result of an own-property read: an absent own property is distinct from
 * an inherited one (which never resolves here), and an own accessor is
 * reported instead of ever being invoked.
 */
interface OwnRead {
  /** The own property is an accessor and must not be read further. */
  readonly accessor: boolean;
  /** The record carries this property as an own property. */
  readonly present: boolean;
  readonly value: unknown;
}

const ABSENT_OWN: OwnRead = { accessor: false, present: false, value: undefined };

/**
 * Read an own data property of the record. `record[field]` is never used:
 * a field missing on the record would otherwise resolve an inherited getter
 * (e.g. one installed on `Object.prototype`) and invoke it. Only the own
 * property descriptor is consulted, and accessors are flagged, never called.
 */
function readOwn(record: Record<string, unknown>, field: string): OwnRead {
  const descriptor = Object.getOwnPropertyDescriptor(record, field);
  if (descriptor === undefined) {
    return ABSENT_OWN;
  }
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return { accessor: true, present: true, value: undefined };
  }
  return { accessor: false, present: true, value: descriptor.value };
}

/** Every entry parse below starts here and refuses accessor-bearing records. */
function checkOwnAccessor(record: Record<string, unknown>): boolean {
  return hasOwnAccessor(record);
}
function parseString(value: unknown, bound = MAX_WORK_ORDER_STRING_LENGTH): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > bound) {
    return null;
  }
  return value;
}

function parseNonEmptyString(value: unknown, bound?: number): string | null {
  return parseString(value, bound);
}

/**
 * A string that may be empty but is still bounded: used for nullable fields
 * (`outcome`, `briefDigest`) so oversized wire values are refused instead of
 * carried through the length bound.
 */
function parseNullableBoundedString(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_WORK_ORDER_STRING_LENGTH) {
    return null;
  }
  return value;
}

/**
 * True when any element of the array sits on an accessor: reading such an
 * element (e.g. through `for...of`) would invoke its getter, so the array is
 * refused instead of walked.
 */
function hasAccessorElement(array: readonly unknown[]): boolean {
  for (let index = 0; index < array.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(array, index);
    if (descriptor !== undefined && (descriptor.get !== undefined || descriptor.set !== undefined)) {
      return true;
    }
  }
  // `for...of` reads `Symbol.iterator` before it reads any element, so an own
  // accessor installed there would be invoked by the iteration below. A plain
  // array inherits its iterator from `Array.prototype`, so only an own
  // accessor (an hostile property) triggers the refusal.
  const iterator = Object.getOwnPropertyDescriptor(array, Symbol.iterator);
  if (iterator !== undefined && (iterator.get !== undefined || iterator.set !== undefined)) {
    return true;
  }
  return false;
}

/**
 * Parse a string-list field: it must be a dense (non-sparse) array of bound
 * strings, never absent and never coerced from a wrong type.
 */
function parseStringList(
  value: unknown,
): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  if (Object.keys(value).length !== value.length) {
    // A sparse array (a hole, an own "length" property or trailing keys).
    return null;
  }
  if (value.length > MAX_WORK_ORDER_LIST_LENGTH) {
    return null;
  }
  if (hasAccessorElement(value)) {
    return null;
  }
  const out: string[] = [];
  for (const item of value) {
    const parsed = parseNonEmptyString(item);
    if (parsed === null) {
      return null;
    }
    out.push(parsed);
  }
  return out;
}

function parseWorkOrderItem(value: unknown): WorkOrderBriefItem | null {
  if (!isPlainRecord(value) || checkOwnAccessor(value)) {
    return null;
  }
  for (const field of [
    "id",
    "projectId",
    "taskId",
    "laneId",
    "state",
    "baseCommit",
    "policyRevision",
    "createdAtIso",
    "updatedAtIso",
  ] as const) {
    const read = readOwn(value, field);
    if (read.accessor || parseNonEmptyString(read.value) === null) {
      return null;
    }
  }
  const revision = readOwn(value, "revision");
  if (
    revision.accessor ||
    typeof revision.value !== "number" ||
    !Number.isInteger(revision.value) ||
    revision.value < 0
  ) {
    return null;
  }
  let baseBranch: string | undefined;
  const baseBranchRead = readOwn(value, "baseBranch");
  if (baseBranchRead.accessor) {
    return null;
  }
  if (baseBranchRead.present) {
    const parsed = parseNonEmptyString(baseBranchRead.value);
    if (parsed === null) {
      return null;
    }
    baseBranch = parsed;
  }
  let pullRequestTitle: string | undefined;
  const pullRequestTitleRead = readOwn(value, "pullRequestTitle");
  if (pullRequestTitleRead.accessor) {
    return null;
  }
  if (pullRequestTitleRead.present) {
    const parsed = parseNonEmptyString(pullRequestTitleRead.value);
    if (parsed === null) {
      return null;
    }
    pullRequestTitle = parsed;
  }
  const riskRead = readOwn(value, "risk");
  if (
    riskRead.accessor ||
    (riskRead.present && riskRead.value !== "standard" && riskRead.value !== "high")
  ) {
    return null;
  }
  const ownedPaths = parseStringList(value.ownedPaths);
  if (ownedPaths === null) {
    return null;
  }
  const prerequisiteWorkOrderIds = parseStringList(value.prerequisiteWorkOrderIds);
  if (prerequisiteWorkOrderIds === null) {
    return null;
  }
  return {
    id: value.id as string,
    projectId: value.projectId as string,
    taskId: value.taskId as string,
    laneId: value.laneId as string,
    state: value.state as string,
    revision: revision.value as number,
    baseCommit: value.baseCommit as string,
    baseBranch,
    policyRevision: value.policyRevision as string,
    risk: riskRead.present ? (riskRead.value as WorkOrderBriefItem["risk"]) : undefined,
    ownedPaths,
    prerequisiteWorkOrderIds,
    pullRequestTitle,
    createdAtIso: value.createdAtIso as string,
    updatedAtIso: value.updatedAtIso as string,
  };
}

function parseAttemptSummary(value: unknown): AttemptBriefSummary | null {
  if (!isPlainRecord(value) || checkOwnAccessor(value)) {
    return null;
  }
  for (const field of [
    "id",
    "workOrderId",
    "state",
    "baseCommit",
    "createdAtIso",
    "updatedAtIso",
  ] as const) {
    const read = readOwn(value, field);
    if (read.accessor || parseNonEmptyString(read.value) === null) {
      return null;
    }
  }
  const kindRead = readOwn(value, "kind");
  if (kindRead.accessor || (kindRead.value !== "initial" && kindRead.value !== "fix")) {
    return null;
  }
  const fixNumber = readOwn(value, "fixNumber");
  if (
    fixNumber.accessor ||
    typeof fixNumber.value !== "number" ||
    !Number.isInteger(fixNumber.value) ||
    fixNumber.value < 0
  ) {
    return null;
  }
  const outcomeRead = readOwn(value, "outcome");
  if (outcomeRead.accessor) {
    return null;
  }
  const outcome = parseNullableBoundedString(outcomeRead.value);
  if (outcomeRead.value !== null && outcome === null) {
    return null;
  }
  const briefDigestRead = readOwn(value, "briefDigest");
  if (briefDigestRead.accessor) {
    return null;
  }
  const briefDigest = parseNullableBoundedString(briefDigestRead.value);
  if (briefDigestRead.value !== null && briefDigest === null) {
    return null;
  }
  // ownerDecisionReferences is a required wire field: absent (`undefined`)
  // is a malformed record, `null` reads "unknown", and a present value must
  // be a dense, bounded list of strings — never a default list.
  const ownerReferencesRead = readOwn(value, "ownerDecisionReferences");
  if (ownerReferencesRead.accessor || !ownerReferencesRead.present) {
    return null;
  }
  let ownerDecisionReferences: readonly string[] | null = null;
  if (ownerReferencesRead.value !== null) {
    const parsed = parseStringList(ownerReferencesRead.value);
    if (parsed === null) {
      return null;
    }
    ownerDecisionReferences = parsed;
  }
  return {
    id: value.id as string,
    workOrderId: value.workOrderId as string,
    kind: kindRead.value as "initial" | "fix",
    fixNumber: fixNumber.value as number,
    state: value.state as string,
    outcome: typeof outcome === "string" ? outcome : null,
    baseCommit: value.baseCommit as string,
    briefDigest,
    ownerDecisionReferences,
    createdAtIso: value.createdAtIso as string,
    updatedAtIso: value.updatedAtIso as string,
  };
}

function parseBriefEntry(value: unknown): WorkOrderBriefEntry | null {
  if (!isPlainRecord(value) || checkOwnAccessor(value)) {
    return null;
  }
  const workOrderRead = readOwn(value, "workOrder");
  if (workOrderRead.accessor) {
    return null;
  }
  const workOrder = parseWorkOrderItem(workOrderRead.value);
  if (workOrder === null) {
    return null;
  }
  // `latestAttempt` and `briefMarkdown` are required wire fields: absent
  // (`undefined`) is malformed, `null` is a recorded "nothing yet".
  const latestAttemptRead = readOwn(value, "latestAttempt");
  const briefMarkdownRead = readOwn(value, "briefMarkdown");
  if (
    latestAttemptRead.accessor ||
    briefMarkdownRead.accessor ||
    !latestAttemptRead.present ||
    !briefMarkdownRead.present
  ) {
    return null;
  }
  let latestAttempt: AttemptBriefSummary | null = null;
  if (latestAttemptRead.value !== null) {
    latestAttempt = parseAttemptSummary(latestAttemptRead.value);
    if (latestAttempt === null) {
      return null;
    }
  }
  const briefMarkdown =
    briefMarkdownRead.value === null
      ? null
      : parseNonEmptyString(briefMarkdownRead.value);
  if (briefMarkdownRead.value !== null && briefMarkdown === null) {
    return null;
  }
  return { workOrder, latestAttempt, briefMarkdown };
}

/**
 * Parse the whole `GET /v1/work-orders` envelope. `null` on every refusal:
 * a non-record, a missing or wrong envelope code, a missing or non-array
 * `result.entries`, a hole in a list, an accessor record, or an oversized
 * list.
 */
export function parseWorkOrderBriefListEnvelope(
  value: unknown,
): WorkOrderBriefList | null {
  if (!isPlainRecord(value) || checkOwnAccessor(value)) {
    return null;
  }
  const codeRead = readOwn(value, "code");
  if (codeRead.accessor || codeRead.value !== "OK") {
    return null;
  }
  const resultRead = readOwn(value, "result");
  if (resultRead.accessor) {
    return null;
  }
  const result = resultRead.value;
  if (!isPlainRecord(result) || checkOwnAccessor(result)) {
    return null;
  }
  const entriesRead = readOwn(result, "entries");
  if (entriesRead.accessor) {
    return null;
  }
  const entries = entriesRead.value;
  if (!Array.isArray(entries) || Object.keys(entries).length !== entries.length) {
    return null;
  }
  if (entries.length > MAX_WORK_ORDER_ENTRIES) {
    return null;
  }
  if (hasAccessorElement(entries)) {
    return null;
  }
  const parsed: WorkOrderBriefEntry[] = [];
  for (const item of entries) {
    const entry = parseBriefEntry(item);
    if (entry === null) {
      return null;
    }
    parsed.push(entry);
  }
  return { entries: parsed };
}

/**
 * Pick the entry whose work order id matches, or fall back to the first
 * entry: a list page always shows one record.
 */
export function selectWorkOrderEntry(
  entries: readonly WorkOrderBriefEntry[],
  requestedId?: string,
): WorkOrderBriefEntry | null {
  if (requestedId !== undefined) {
    const found = entries.find((entry) => entry.workOrder.id === requestedId);
    if (found !== undefined) {
      return found;
    }
  }
  return entries[0] ?? null;
}

/**
 * The digest of the frozen brief, or `"not recorded"` when none is. This
 * function never invents a digest prefix (no fake hashing, no sample label).
 */
export function formatBriefDigest(digest: string | null): string {
  if (digest === null || digest.length === 0) {
    return "not recorded";
  }
  return digest;
}
