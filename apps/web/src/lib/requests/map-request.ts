/**
 * Strict parsers and pure helpers for orchestrator request envelopes.
 *
 * API response bodies enter here as serialized text. Each body is bounded
 * before it is parsed and is then checked against an exact schema. One bad
 * item refuses the whole list; no parser invents a shorter or partial list.
 */

import {
  containsSecretShape,
  createCodec,
  decodeJsonDocument,
} from "@fleet/shared";
import type { InferSchema } from "@fleet/shared";

export const REQUEST_KINDS = [
  "dispatch-attempt",
  "start-lane-run",
  "prepare-fix",
  "request-review",
  "resume-run",
] as const;
export type OrchestratorRequestKind = (typeof REQUEST_KINDS)[number];

export const REQUEST_STATES = [
  "queued",
  "claimed",
  "cancel-requested",
  "deferred",
  "dispatched",
  "refused",
  "expired",
  "cancelled",
  "stalled",
] as const;
export type OrchestratorRequestState = (typeof REQUEST_STATES)[number];

export const REQUEST_REASON_KINDS = [
  "seat-unavailable",
  "capacity",
  "brief-stale",
  "policy",
  "owner-asked-first",
  "other",
] as const;

/** The largest answer read by the web boundary. */
export const MAX_REQUEST_ENVELOPE_BYTES = 1024 * 1024;
/** The largest request list the web accepts. */
export const MAX_REQUEST_LIST_ITEMS = 200;

/** Every id, in UTF-8 bytes. */
const ID_MAX_BYTES = 256;

type RequestTargetKey = "attemptId" | "workOrderId" | "runId";
type RequestLinkKey = "attemptId" | "runId";

const TARGET_KEY: Readonly<Record<OrchestratorRequestKind, RequestTargetKey>> =
  {
    "dispatch-attempt": "attemptId",
    "start-lane-run": "workOrderId",
    "prepare-fix": "attemptId",
    "request-review": "attemptId",
    "resume-run": "runId",
  };

const LINK_KEY: Readonly<Record<OrchestratorRequestKind, RequestLinkKey>> = {
  "dispatch-attempt": "attemptId",
  "start-lane-run": "runId",
  "prepare-fix": "attemptId",
  "request-review": "attemptId",
  "resume-run": "runId",
};

const id = { kind: "string", maxLength: ID_MAX_BYTES } as const;
const timestamp = { kind: "string", maxLength: 64 } as const;
const nullableTimestamp = { kind: "nullable", of: timestamp } as const;

const requestTargetSchema = {
  kind: "object",
  exact: true,
  fields: {
    attemptId: { optional: id },
    workOrderId: { optional: id },
    runId: { optional: id },
  },
} as const;

const requestReasonSchema = {
  kind: "object",
  exact: true,
  fields: {
    reasonKind: { kind: "enum", values: REQUEST_REASON_KINDS },
  },
} as const;

const requestLinkSchema = {
  kind: "object",
  exact: true,
  fields: {
    attemptId: { optional: id },
    runId: { optional: id },
  },
} as const;

const requestViewSchema = {
  kind: "object",
  exact: true,
  fields: {
    requestId: {
      kind: "string",
      maxLength: 26,
      pattern: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$",
    },
    revision: { kind: "integer", min: 1 },
    kind: { kind: "enum", values: REQUEST_KINDS },
    projectId: id,
    target: requestTargetSchema,
    requestedBy: {
      kind: "object",
      exact: true,
      fields: { via: { kind: "literal", value: "web" } },
    },
    createdAtIso: timestamp,
    expiresAtIso: timestamp,
    updatedAtIso: timestamp,
    state: { kind: "enum", values: REQUEST_STATES },
    claimCount: { kind: "integer", min: 0, max: 2 },
    deferredUntilIso: nullableTimestamp,
    reason: { kind: "nullable", of: requestReasonSchema },
    linked: { kind: "nullable", of: requestLinkSchema },
  },
} as const;

const requestListEnvelopeSchema = {
  kind: "object",
  exact: true,
  fields: {
    operationId: { kind: "string", maxLength: 128 },
    code: { kind: "literal", value: "OK" },
    result: {
      kind: "object",
      exact: true,
      fields: {
        outcome: { kind: "literal", value: "ok" },
        requests: {
          kind: "array",
          items: requestViewSchema,
          maxItems: MAX_REQUEST_LIST_ITEMS,
        },
        truncated: { kind: "boolean" },
      },
    },
  },
} as const;

const requestEnvelopeSchema = {
  kind: "object",
  exact: true,
  fields: {
    operationId: { kind: "string", maxLength: 128 },
    code: { kind: "literal", value: "OK" },
    result: {
      kind: "object",
      exact: true,
      fields: {
        outcome: { kind: "literal", value: "found" },
        request: requestViewSchema,
      },
    },
  },
} as const;

// The input is JSON-origin data, so it has no Proxy to detect.
const codecEnv = { isProxy: () => false } as const;
const requestListEnvelopeCodec = createCodec(
  "web.orchestrator-request-list",
  requestListEnvelopeSchema,
  codecEnv,
);
const requestEnvelopeCodec = createCodec(
  "web.orchestrator-request",
  requestEnvelopeSchema,
  codecEnv,
);

export type RequestView = InferSchema<typeof requestViewSchema>;
export type RequestListView = {
  readonly requests: readonly RequestView[];
  readonly truncated: boolean;
};

/**
 * The id rule the API holds stored records to. It is no stricter: a stored id
 * may hold a control character, and one such id must not hide the whole list.
 */
function isStoredId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).byteLength <= ID_MAX_BYTES &&
    !containsSecretShape(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function hasOnlyKey(
  value: Readonly<Record<string, unknown>>,
  key: string,
): boolean {
  const present = Object.keys(value).filter(
    (name) => value[name] !== undefined,
  );
  return present.length === 1 && present[0] === key;
}

/** The longest time between a request's creation and its expiry. */
const REQUEST_TTL_MS = 1800 * 1000;

/** The fields each state carries, as the API's own record rule has them. */
function matchesState(request: RequestView): boolean {
  const { state, claimCount, reason, linked, deferredUntilIso } = request;
  const finished = state === "dispatched" || state === "refused";
  return (
    (reason !== null) === (state === "deferred" || state === "refused") &&
    (linked !== null) === (state === "dispatched") &&
    (deferredUntilIso !== null) === (state === "deferred") &&
    (finished || (state === "stalled" ? claimCount === 2 : claimCount <= 1))
  );
}

/** The time order of the API's own record rule. A request may be updated after it expired. */
function hasPossibleTimes(request: RequestView): boolean {
  const { createdAtIso, updatedAtIso, expiresAtIso, deferredUntilIso } = request;
  if (![createdAtIso, updatedAtIso, expiresAtIso].every(isTimestamp)) {
    return false;
  }
  const createdAt = Date.parse(createdAtIso);
  const expiresAt = Date.parse(expiresAtIso);
  return (
    createdAt <= Date.parse(updatedAtIso) &&
    createdAt < expiresAt &&
    expiresAt - createdAt <= REQUEST_TTL_MS &&
    // An unreadable deferral is NaN, which is never within the expiry.
    (deferredUntilIso === null || Date.parse(deferredUntilIso) <= expiresAt)
  );
}

function isValidRequest(request: RequestView): boolean {
  const { kind, projectId, target, linked } = request;
  return (
    isStoredId(projectId) &&
    hasOnlyKey(target, TARGET_KEY[kind]) &&
    isStoredId(target[TARGET_KEY[kind]]) &&
    (linked === null ||
      (hasOnlyKey(linked, LINK_KEY[kind]) && isStoredId(linked[LINK_KEY[kind]]))) &&
    hasPossibleTimes(request) &&
    matchesState(request)
  );
}

function ordinaryCopy<T>(value: T): T {
  return structuredClone(value);
}

/** Parses the `GET /v1/requests` envelope, or returns null for the whole list. */
export function parseRequestListEnvelope(
  body: string | Uint8Array,
): RequestListView | null {
  const decoded = decodeJsonDocument(body, requestListEnvelopeCodec, {
    maxBytes: MAX_REQUEST_ENVELOPE_BYTES,
  });
  if (!decoded.ok) {
    return null;
  }
  const result = decoded.value.result;
  if (!result.requests.every(isValidRequest)) {
    return null;
  }
  return ordinaryCopy({
    requests: result.requests,
    truncated: result.truncated,
  });
}

/** Parses the `GET /v1/requests/:id` envelope, or returns null. */
export function parseRequestEnvelope(
  body: string | Uint8Array,
): RequestView | null {
  const decoded = decodeJsonDocument(body, requestEnvelopeCodec, {
    maxBytes: MAX_REQUEST_ENVELOPE_BYTES,
  });
  if (!decoded.ok) {
    return null;
  }
  const request = decoded.value.result.request;
  return isValidRequest(request) ? ordinaryCopy(request) : null;
}

/** Keeps only requests whose target is the named attempt. */
export function filterRequestsForAttempt(
  requests: readonly RequestView[],
  attemptId: string,
): readonly RequestView[] {
  return requests.filter((request) => request.target.attemptId === attemptId);
}

const OPEN_REQUEST_STATES: ReadonlySet<OrchestratorRequestState> = new Set([
  "queued",
  "claimed",
  "cancel-requested",
  "deferred",
]);

/** Keeps requests that have not reached a terminal state. */
export function filterOpenRequests(
  requests: readonly RequestView[],
): readonly RequestView[] {
  return requests.filter((request) => OPEN_REQUEST_STATES.has(request.state));
}

const CANCELLABLE_REQUEST_STATES: ReadonlySet<OrchestratorRequestState> =
  new Set(["queued", "deferred", "claimed"]);

/** Whether the owner may ask for the request to be cancelled in this state. */
export function isCancellableRequestState(
  state: string,
): state is "queued" | "deferred" | "claimed" {
  return CANCELLABLE_REQUEST_STATES.has(state as OrchestratorRequestState);
}
