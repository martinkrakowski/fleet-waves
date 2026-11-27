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
  const descriptors = Object.getOwnPropertyDescriptors(record);
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key]!;
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return true;
    }
  }
  return false;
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
    if (parseNonEmptyString(value[field]) === null) {
      return null;
    }
  }
  if (
    typeof value.revision !== "number" ||
    !Number.isInteger(value.revision) ||
    value.revision < 0
  ) {
    return null;
  }
  let baseBranch: string | undefined;
  if (value.baseBranch === undefined) {
    baseBranch = undefined;
  } else {
    const parsed = parseNonEmptyString(value.baseBranch);
    if (parsed === null) {
      return null;
    }
    baseBranch = parsed;
  }
  let pullRequestTitle: string | undefined;
  if (value.pullRequestTitle === undefined) {
    pullRequestTitle = undefined;
  } else {
    const parsed = parseNonEmptyString(value.pullRequestTitle);
    if (parsed === null) {
      return null;
    }
    pullRequestTitle = parsed;
  }
  if (value.risk !== undefined && value.risk !== "standard" && value.risk !== "high") {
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
    revision: value.revision,
    baseCommit: value.baseCommit as string,
    baseBranch,
    policyRevision: value.policyRevision as string,
    risk: value.risk as WorkOrderBriefItem["risk"] | undefined,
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
    if (parseNonEmptyString(value[field]) === null) {
      return null;
    }
  }
  if (value.kind !== "initial" && value.kind !== "fix") {
    return null;
  }
  if (
    typeof value.fixNumber !== "number" ||
    !Number.isInteger(value.fixNumber) ||
    value.fixNumber < 0
  ) {
    return null;
  }
  const outcome = parseNullableBoundedString(value.outcome);
  if (value.outcome !== null && outcome === null) {
    return null;
  }
  const briefDigest = parseNullableBoundedString(value.briefDigest);
  if (value.briefDigest !== null && briefDigest === null) {
    return null;
  }
  // ownerDecisionReferences is a required wire field: absent (`undefined`)
  // is a malformed record, `null` reads "unknown", and a present value must
  // be a dense, bounded list of strings — never a default list.
  if (value.ownerDecisionReferences === undefined) {
    return null;
  }
  let ownerDecisionReferences: readonly string[] | null = null;
  if (value.ownerDecisionReferences !== null) {
    const parsed = parseStringList(value.ownerDecisionReferences);
    if (parsed === null) {
      return null;
    }
    ownerDecisionReferences = parsed;
  }
  return {
    id: value.id as string,
    workOrderId: value.workOrderId as string,
    kind: value.kind,
    fixNumber: value.fixNumber,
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
  const workOrder = parseWorkOrderItem(value.workOrder);
  if (workOrder === null) {
    return null;
  }
  // `latestAttempt` and `briefMarkdown` are required wire fields: absent
  // (`undefined`) is malformed, `null` is a recorded "nothing yet".
  if (value.latestAttempt === undefined || value.briefMarkdown === undefined) {
    return null;
  }
  let latestAttempt: AttemptBriefSummary | null = null;
  if (value.latestAttempt !== null) {
    latestAttempt = parseAttemptSummary(value.latestAttempt);
    if (latestAttempt === null) {
      return null;
    }
  }
  const briefMarkdown =
    value.briefMarkdown === null ? null : parseNonEmptyString(value.briefMarkdown);
  if (value.briefMarkdown !== null && briefMarkdown === null) {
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
  if (value.code !== "OK") {
    return null;
  }
  const result = value.result;
  if (!isPlainRecord(result) || checkOwnAccessor(result)) {
    return null;
  }
  const entries = result.entries;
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
