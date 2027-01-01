/**
 * Strict parsers and pure helpers for orchestrator request and session envelopes.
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

import { snapshotPlainRecord } from "../plain-snapshot";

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

export const ORCHESTRATOR_CLI_KINDS = [
  "claude-code",
  "agy",
  "opencode",
  "codex",
  "conductor",
  "other",
] as const;
export const ORCHESTRATOR_SESSION_ROLES = [
  "primary",
  "shadow",
  "observer",
] as const;
export const ORCHESTRATOR_SESSION_TOPICS = [
  "gate-failed",
  "review-dissent",
  "run-parked",
  "merge-veto",
  "attempt-blocked",
  "advisory-open",
  "advisory-escalated",
  "advisory-recovered",
] as const;
export const ORCHESTRATOR_SESSION_SCOPES = [
  "read",
  "message",
  "hook",
  "operate",
  "orchestrate",
  "tail",
] as const;

/** The largest answer read by the web boundary. */
export const MAX_REQUEST_ENVELOPE_BYTES = 1024 * 1024;
/** The largest request list the web accepts. */
export const MAX_REQUEST_LIST_ITEMS = 200;
/** The largest orchestrator session list the web accepts. */
export const MAX_ORCHESTRATOR_SESSIONS = 64;

const REQUEST_ID_TEXT = "^[0-7][0-9A-HJKMNP-TV-Z]{25}$";
const REQUEST_ID_PATTERN = new RegExp(REQUEST_ID_TEXT);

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
      pattern: REQUEST_ID_TEXT,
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

const sessionSchema = {
  kind: "object",
  exact: true,
  fields: {
    orchestratorId: id,
    cliKind: { kind: "enum", values: ORCHESTRATOR_CLI_KINDS },
    model: { kind: "nullable", of: id },
    host: id,
    projects: {
      kind: "array",
      items: id,
      maxItems: 64,
    },
    claims: {
      kind: "array",
      items: { kind: "enum", values: REQUEST_KINDS },
      maxItems: REQUEST_KINDS.length,
    },
    scopes: {
      kind: "array",
      items: { kind: "enum", values: ORCHESTRATOR_SESSION_SCOPES },
      maxItems: ORCHESTRATOR_SESSION_SCOPES.length,
    },
    role: { optional: { kind: "enum", values: ORCHESTRATOR_SESSION_ROLES } },
    topics: {
      optional: {
        kind: "array",
        items: { kind: "enum", values: ORCHESTRATOR_SESSION_TOPICS },
        maxItems: ORCHESTRATOR_SESSION_TOPICS.length,
      },
    },
    registeredByTokenId: {
      kind: "string",
      maxLength: 64,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
    },
    startedAtIso: timestamp,
    lastHeartbeatIso: timestamp,
    leaseUntilIso: timestamp,
    lastPolledRequestsAtIso: nullableTimestamp,
    status: { kind: "enum", values: ["active", "retired"] },
  },
} as const;

const sessionEntrySchema = {
  kind: "object",
  exact: true,
  fields: {
    session: sessionSchema,
    revision: { kind: "integer", min: 1 },
    attached: { kind: "boolean" },
    attentive: { kind: "boolean" },
  },
} as const;

const orchestratorSessionsEnvelopeSchema = {
  kind: "object",
  exact: true,
  fields: {
    operationId: { kind: "string", maxLength: 128 },
    code: { kind: "literal", value: "OK" },
    result: {
      kind: "object",
      exact: true,
      fields: {
        sessions: {
          kind: "array",
          maxItems: MAX_ORCHESTRATOR_SESSIONS,
          items: sessionEntrySchema,
        },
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

const orchestratorSessionsEnvelopeCodec = createCodec(
  "web.orchestrator-session-list",
  orchestratorSessionsEnvelopeSchema,
  codecEnv,
);

export type RequestView = InferSchema<typeof requestViewSchema>;
export type RequestListView = {
  readonly requests: readonly RequestView[];
  readonly truncated: boolean;
};
/** Read from the codec's answer, because a decoded list is read-only at every depth. */
type DecodedSessionsEnvelope = Extract<
  ReturnType<typeof orchestratorSessionsEnvelopeCodec.decode>,
  { readonly ok: true }
>["value"];
export type OrchestratorSessionEntry =
  DecodedSessionsEnvelope["result"]["sessions"][number];
export type OrchestratorSessionView = OrchestratorSessionEntry["session"];
export type OrchestratorSessionsView = {
  readonly sessions: readonly OrchestratorSessionEntry[];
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

/** A lease never reaches further past its heartbeat. */
const SESSION_MAX_LEASE_MS = 300 * 1000;

function hasUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

/** The API's own session record rule: ids, distinct lists and the order of the times. */
function isValidSession(session: OrchestratorSessionView): boolean {
  const { model, projects, claims, scopes, topics, lastPolledRequestsAtIso } = session;
  const startedAt = Date.parse(session.startedAtIso);
  const heartbeatAt = Date.parse(session.lastHeartbeatIso);
  const leaseUntil = Date.parse(session.leaseUntilIso);
  // A time that cannot be read is NaN, which no comparison accepts.
  return (
    isStoredId(session.orchestratorId) &&
    isStoredId(session.host) &&
    isStoredId(session.registeredByTokenId) &&
    (model === null || isStoredId(model)) &&
    projects.every(isStoredId) &&
    [projects, claims, scopes, topics ?? []].every(hasUniqueStrings) &&
    startedAt <= heartbeatAt &&
    heartbeatAt < leaseUntil &&
    leaseUntil - heartbeatAt <= SESSION_MAX_LEASE_MS &&
    (lastPolledRequestsAtIso === null || Date.parse(lastPolledRequestsAtIso) >= startedAt)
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

/** Parses the `GET /v1/orchestrators` envelope, or returns null for the list. */
export function parseOrchestratorSessionsEnvelope(
  body: string | Uint8Array,
): OrchestratorSessionsView | null {
  const decoded = decodeJsonDocument(body, orchestratorSessionsEnvelopeCodec, {
    maxBytes: MAX_REQUEST_ENVELOPE_BYTES,
  });
  if (!decoded.ok) {
    return null;
  }
  const sessions = decoded.value.result.sessions;
  if (!sessions.every((entry) => isValidSession(entry.session))) {
    return null;
  }
  return ordinaryCopy({ sessions });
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

export interface DispatchRequestInput {
  readonly requestId: string;
  readonly projectId: string;
  readonly attemptId: string;
}

export interface DispatchRequestPayload {
  readonly requestId: string;
  readonly kind: "dispatch-attempt";
  readonly projectId: string;
  readonly target: { readonly attemptId: string };
}

export type RequestBuildErrorCode =
  | "invalid-input"
  | "invalid-request-id"
  | "invalid-id"
  | "invalid-time"
  | "random-unavailable";

/** A named refusal from a request builder; it never carries an input value. */
export class RequestBuildError extends Error {
  readonly code: RequestBuildErrorCode;

  constructor(code: RequestBuildErrorCode) {
    super("the request could not be built");
    this.name = "RequestBuildError";
    this.code = code;
  }
}

/** Control and text-direction characters, which the API refuses in the ids of a new request. */
const CONTROL_CHARACTER =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

function isNewRequestId(value: unknown): value is string {
  return isStoredId(value) && !CONTROL_CHARACTER.test(value);
}

/** Builds the closed dispatch-request body from three ids and nothing else. */
export function buildDispatchRequestPayload(
  input: DispatchRequestInput,
): DispatchRequestPayload {
  const snapshot = snapshotPlainRecord(input, [
    "requestId",
    "projectId",
    "attemptId",
  ]);
  if (snapshot === null || Object.keys(snapshot).length !== 3) {
    throw new RequestBuildError("invalid-input");
  }
  const { requestId, projectId, attemptId } = snapshot;
  if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
    throw new RequestBuildError("invalid-request-id");
  }
  if (!isNewRequestId(projectId) || !isNewRequestId(attemptId)) {
    throw new RequestBuildError("invalid-id");
  }
  return {
    requestId,
    kind: "dispatch-attempt",
    projectId,
    target: { attemptId },
  };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_ULID_TIME = 0xffffffffffff;

function encodeBase32(value: bigint, length: number): string {
  let encoded = "";
  for (let index = 0; index < length; index += 1) {
    encoded = CROCKFORD[Number(value & 31n)] + encoded;
    value >>= 5n;
  }
  return encoded;
}

/** Mints the client-side ULID used as the request idempotency key. */
export function generateRequestUlid(): string {
  const nowMs = Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_ULID_TIME) {
    throw new RequestBuildError("invalid-time");
  }
  const randomBytes = new Uint8Array(10);
  try {
    globalThis.crypto.getRandomValues(randomBytes);
  } catch {
    throw new RequestBuildError("random-unavailable");
  }
  let random = 0n;
  for (const byte of randomBytes) {
    random = (random << 8n) | BigInt(byte);
  }
  return `${encodeBase32(BigInt(nowMs), 10)}${encodeBase32(random, 16)}`;
}
