/**
 * Pure helpers for the attempt page's live action buttons (W5a): offline
 * derivation, disabled reasons, request building, and response parsing.
 *
 * No React, no `fetch`, no direct `/v1` calls: the writes travel through the
 * same-origin proxy (`/api/write`, backed by `lib/write-proxy.ts`) using the
 * `reconcile` / `stop` / `collect` entries in `lib/write-operations.ts`.
 * Every failure path returns a typed result and never throws.
 */

import type { AttemptPageData } from "./live";
import type { AttemptDetail } from "./map-inspect";
import {
  buildAcceptanceRequest,
  parseAcceptanceEnvelope,
} from "./acceptance-view";
import { describeFailure } from "../../lib/api/describe-failure";
import {
  postWriteOperation,
  type PostWriteOperationResult,
} from "../../lib/web-session";

export type AttemptWriteOp = "reconcile" | "stop" | "collect";

export type AttemptActionTone = "ok" | "neutral" | "warn";

export type AttemptActionOutcome =
  | {
      readonly status: "completed";
      readonly tone: AttemptActionTone;
      readonly summary: string;
      readonly outcome: string;
    }
  | { readonly status: "refused"; readonly reason: string; readonly runId?: string }
  | { readonly status: "unknown"; readonly reason: string }
  | { readonly status: "error"; readonly reason: string };

export interface AttemptActionSpec {
  readonly label: string;
  readonly tone: "neutral" | "danger";
  readonly does: string;
  readonly doesNot: string;
  readonly routeNote: string;
}

export const ACTION_SPECS: Readonly<
  Record<AttemptWriteOp, AttemptActionSpec>
> = Object.freeze({
  reconcile: {
    label: "Reconcile",
    tone: "neutral",
    does: "Asks the runner whether the session ended, and ends the attempt record if the server reports the session ended.",
    doesNot: "Does not stop or restart the lane, collect artifacts, or release a slot on a guess.",
    routeNote: "Live route: POST /v1/attempts/:id/reconcile (safe to repeat).",
  },
  stop: {
    label: "Stop",
    tone: "danger",
    does: "Stops the session of attempt <id>. The API decides whether the attempt may be stopped.",
    doesNot: "Does not collect, merge, or delete anything. Refused if the attempt belongs to a lane run.",
    routeNote: "Live route: POST /v1/attempts/:id/stop (safe to repeat).",
  },
  collect: {
    label: "Collect artifacts",
    tone: "neutral",
    does: "Collects against the recorded completion receipt and seals the artifact manifest.",
    doesNot: "Does not judge the work, and never merges.",
    routeNote: "Live route: POST /v1/attempts/:id/artifacts (safe to repeat).",
  },
});

export const ATTEMPT_ACTION_OPS: readonly AttemptWriteOp[] = [
  "reconcile",
  "stop",
  "collect",
];

/**
 * Must equal `NOT_CONFIGURED_REASON` in `live.ts` (and the transport's
 * not-configured fallback reason). Duplicated here as a literal because
 * `live.ts` is a server module and this module is imported by client code.
 */
const NOT_CONFIGURED_REASON = "api boundary is not configured";

/**
 * The page is offline when the API answered in an unexpected way (`error`)
 * or when a configured API failed into the fixture fallback. The unconfigured
 * sample view is not offline: there is simply no API to write to.
 */
export function isAttemptOffline(data: AttemptPageData): boolean {
  if (data.view === "error") {
    return true;
  }
  return (
    data.source === "fixture-fallback" &&
    data.fallbackReason !== NOT_CONFIGURED_REASON
  );
}

export type AttemptActionRequest =
  | {
      readonly ok: true;
      readonly method: "POST";
      readonly path: string;
      readonly body: Record<string, unknown>;
    }
  | { readonly ok: false; readonly reason: string };

export type AttemptActionTarget = Pick<
  AttemptDetail,
  "id" | "workOrderId" | "sessionId" | "completion"
>;

/**
 * Build one attempt action's proxy request. The path targets the fixed
 * operation map; `buildActionRequest` never talks to the network.
 */
export function buildActionRequest(
  op: AttemptWriteOp,
  attempt: AttemptActionTarget,
): AttemptActionRequest {
  const id = attempt.id;
  if (op === "collect") {
    if (attempt.completion === null) {
      return {
        ok: false,
        reason: "No completion receipt recorded; reconcile first.",
      };
    }
    return {
      ok: true,
      method: "POST",
      path: `/v1/attempts/${encodeURIComponent(id)}/artifacts`,
      body: {
        workOrderId: attempt.workOrderId,
        expectedArtifacts: [],
        completionReceipt: {
          attemptId: attempt.id,
          sessionId: attempt.sessionId ?? "",
          endedAtIso: attempt.completion.endedAtIso,
          exitStatus: attempt.completion.exitStatus,
          authoritative: attempt.completion.authoritative,
          stoppedByRequest: attempt.completion.stoppedByRequest,
        },
      },
    };
  }
  const suffix = op === "reconcile" ? "reconcile" : "stop";
  return {
    ok: true,
    method: "POST",
    path: `/v1/attempts/${encodeURIComponent(id)}/${suffix}`,
    body: {},
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The result outcomes each operation's API route can report as success. */
const COMPLETED_OUTCOMES: Readonly<Record<AttemptWriteOp, readonly string[]>> = {
  reconcile: ["ended", "active", "stopped", "cancelled"],
  stop: ["stopped", "cancelled", "terminated"],
  collect: ["collected"],
};

interface EnvelopeParts {
  readonly code: string | null;
  readonly result: Record<string, unknown> | null;
}

function readEnvelope(payload: unknown): EnvelopeParts {
  if (!isPlainRecord(payload)) {
    return { code: null, result: null };
  }
  const code = typeof payload.code === "string" ? payload.code : null;
  const result = isPlainRecord(payload.result) ? payload.result : null;
  return { code, result };
}

function resultReason(result: Record<string, unknown> | null): string | null {
  if (result === null || typeof result.reason !== "string") {
    return null;
  }
  return result.reason;
}

function busyReason(result: Record<string, unknown> | null): string {
  const reason = resultReason(result);
  return `Busy: ${reason ?? "attempt capacity is busy; retry shortly"}`;
}

/**
 * Read the proxy's answer into a typed outcome. Never throws: a missing,
 * malformed, or unexpected envelope is an `error` outcome, never a success.
 */
export function parseActionResponse(
  op: AttemptWriteOp,
  status: number | null,
  payload: unknown,
): AttemptActionOutcome {
  const spec = ACTION_SPECS[op];
  const action = spec.label.toLowerCase();
  if (status === null || !Number.isFinite(status)) {
    const transportError =
      isPlainRecord(payload) && typeof payload.error === "string" && payload.error.length > 0
        ? payload.error
        : null;
    if (transportError !== null && isTimeoutError(transportError)) {
      // The write may have reached the server before the request gave up.
      return { status: "unknown", reason: transportError };
    }
    return {
      status: "error",
      reason: `The ${action} did not reach the API boundary.`,
    };
  }
  const { code, result } = readEnvelope(payload);
  const fallbackError =
    isPlainRecord(payload) && typeof payload.error === "string" && payload.error.length > 0
      ? payload.error
      : null;
  const reason = resultReason(result) ?? fallbackError;
  if (
    code === null &&
    result === null &&
    reason === null &&
    !(status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429)
  ) {
    return {
      status: "error",
      reason: `The ${action} answer was unreadable.`,
    };
  }

  // An OK envelope whose result still reports an unknown outcome (the guarded
  // stop's ambiguous case) is unknown, never success.
  if (result !== null && result.outcome === "unknown") {
    return {
      status: "unknown",
      reason: reason ?? "the outcome is unknown",
    };
  }

  // A refusal may arrive inside a 2xx "OK" envelope or on an error status;
  // either way it stays a refusal, never a completed action.
  if (result !== null && result.outcome === "refused") {
    if (reason === "run-owned") {
      return {
        status: "refused",
        reason: "run-owned",
        runId:
          typeof result.runId === "string" && result.runId.length > 0
            ? result.runId
            : undefined,
      };
    }
    return {
      status: "refused",
      reason: reason ?? "the API refused the action without a reason",
    };
  }
  if (code === "OK" && status >= 200 && status < 300) {
    // A 2xx "OK" envelope without a valid result object is a malformed
    // answer, never a success: the outcome is only trustworthy when the
    // envelope carries a result record.
    if (result === null) {
      return {
        status: "error",
        reason: `The ${action} answer was unreadable.`,
      };
    }
    // Any result without a usable outcome string is invalid, not a success
    // to report.
    if (
      typeof result.outcome !== "string" ||
      result.outcome.length === 0
    ) {
      return {
        status: "error",
        reason: `The ${action} answer was unreadable.`,
      };
    }
    const outcome = result.outcome;
    if (outcome === "still-running") {
      return {
        status: "unknown",
        reason: reason ?? "the session is still running",
      };
    }
    if (!COMPLETED_OUTCOMES[op].includes(outcome)) {
      return {
        status: "error",
        reason: `The ${action} answer was unreadable.`,
      };
    }
    return {
      status: "completed",
      tone: "ok",
      summary: `${spec.label} completed.`,
      outcome,
    };
  }
  if (code === "STORE_UNAVAILABLE" || status === 503) {
    return {
      status: "unknown",
      reason: reason ?? "the API boundary could not reach its store",
    };
  }
  if (code === "BUSY" || status === 429 || (status === 409 && code === "BUSY")) {
    return { status: "error", reason: busyReason(result) };
  }
  if (code === "NOT_IMPLEMENTED" || status === 501) {
    return {
      status: "error",
      reason: "Endpoint not implemented on this station.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      status: "error",
      reason: "This action needs an authenticated web session with the operate scope.",
    };
  }
  if (
    code === "CONFLICT" ||
    code === "INVALID_REQUEST" ||
    code === "NOT_FOUND" ||
    (status >= 400 && status < 500)
  ) {
    // 400/404/409 answers are refusals even when the envelope carries no
    // result object; the server's reason is kept when it is available.
    return {
      status: "refused",
      reason:
        reason ?? `the API answered ${status} for the ${action}`,
    };
  }
  if (reason !== null) {
    return { status: "error", reason };
  }
  return {
    status: "error",
    reason: `The API answered ${status} unexpectedly for the ${action}.`,
  };
}

/**
 * Why the action button is disabled, or null when it may be offered. The
 * reasons state what the page can and cannot do; they are never legality
 * claims — the API decides what is allowed.
 */
export function actionDisabledReason(
  op: AttemptWriteOp,
  data: AttemptPageData,
  isOffline: boolean,
): string | null {
  if (isOffline) {
    return "Offline: actions are disabled until the API answers.";
  }
  if (data.view === "sample") {
    return "Sample data: no live write route is backed here.";
  }
  if (data.view === "unknown") {
    return "Recorded host cannot be resolved: holds its slot.";
  }
  if (
    op === "collect" &&
    data.view === "found" &&
    data.attempt.completion === null
  ) {
    return "No completion receipt recorded; reconcile first.";
  }
  return null;
}

/**
 * W5b: the acceptance write sender, injectable for tests. The default sends
 * through `postWriteOperation` (the same-origin `/api/write` proxy) with a
 * five-second request timeout — the browser never calls `/v1` directly.
 */
export type AcceptanceSend = (input: {
  operationId: string;
  params: Readonly<Record<string, string>>;
  payload: unknown;
}) => Promise<PostWriteOperationResult>;

const ACCEPTANCE_TIMEOUT_MS = 5000;

const defaultAcceptanceSend: AcceptanceSend = (input) =>
  postWriteOperation({ ...input, timeoutMs: ACCEPTANCE_TIMEOUT_MS });

export type AcceptanceWriteOutcome =
  | {
      readonly ok: true;
      readonly outcome: "accepted";
      readonly candidateHeadSha: string;
      readonly receiptId: string;
    }
  | { readonly ok: true; readonly outcome: "rejected"; readonly reason: string }
  | {
      readonly ok: false;
      readonly kind: "http-error";
      readonly status: number | null;
      readonly code: string | null;
      readonly reason: string;
    }
  | { readonly ok: false; readonly kind: "timeout"; readonly reason: string }
  | { readonly ok: false; readonly kind: "network-error"; readonly reason: string }
  | { readonly ok: false; readonly kind: "malformed-response"; readonly reason: string }
  | { readonly ok: false; readonly kind: "invalid-request"; readonly reason: string };

function isTimeoutError(reason: string): boolean {
  return /abort|timed?\s*out/i.test(reason);
}

function readAcceptanceAnswer(
  status: number | null,
  payload: unknown,
): AcceptanceWriteOutcome {
  // A non-OK HTTP answer is never a success, whatever its body claims: the
  // envelope is read only for its reason, and 409/429/501 (or any other
  // non-2xx) must never become `accepted`.
  if (status !== null && !(status >= 200 && status < 300)) {
    const record = isPlainRecord(payload) ? payload : null;
    const code =
      record !== null && typeof record.code === "string" ? record.code : null;
    const result =
      record !== null && isPlainRecord(record.result) ? record.result : null;
    const reason =
      result !== null &&
      typeof result.reason === "string" &&
      result.reason.length > 0
        ? result.reason
        : record !== null &&
            typeof record.error === "string" &&
            record.error.length > 0
          ? record.error
          : `The API answered ${status} for the acceptance request.`;
    return {
      ok: false,
      kind: "http-error",
      status,
      code,
      reason,
    };
  }
  const parsed = parseAcceptanceEnvelope(payload);
  if (!parsed.ok && parsed.kind === "http-error") {
    return {
      ok: false,
      kind: "http-error",
      status: parsed.status ?? status,
      code: parsed.code,
      reason: parsed.reason,
    };
  }
  return parsed;
}

/**
 * Request acceptance of the recorded candidate head through the same-origin
 * proxy. Never throws and never retries: every failure is a typed outcome,
 * and the reviewer model is never defaulted.
 */
export async function requestAttemptAcceptance(
  input: {
    readonly attemptId: string;
    readonly candidateHeadSha: string;
    readonly reviewerModel: string;
  },
  send: AcceptanceSend = defaultAcceptanceSend,
): Promise<AcceptanceWriteOutcome> {
  const request = buildAcceptanceRequest(
    input.attemptId,
    input.candidateHeadSha,
    input.reviewerModel,
  );
  if (!request.ok) {
    return { ok: false, kind: "invalid-request", reason: request.reason };
  }
  let response: PostWriteOperationResult;
  try {
    response = await send({
      operationId: "acceptance",
      params: { attemptId: input.attemptId },
      payload: {
        candidateHeadSha: request.payload.candidateHeadSha,
        reviewerModel: request.payload.reviewerModel,
      },
    });
  } catch (error) {
    return { ok: false, kind: "network-error", reason: describeFailure(error) };
  }
  if (!response.ok) {
    if (response.status === null) {
      return isTimeoutError(response.error)
        ? { ok: false, kind: "timeout", reason: response.error }
        : { ok: false, kind: "network-error", reason: response.error };
    }
    return readAcceptanceAnswer(response.status, response.body ?? { error: response.error });
  }
  const answer = readAcceptanceAnswer(response.status, response.body);
  // An accepted receipt for a head other than the one the user confirmed is
  // not an acceptance of what they confirmed: unknown is never a pass.
  if (answer.ok && answer.outcome === "accepted" && answer.candidateHeadSha !== input.candidateHeadSha) {
    return {
      ok: false,
      kind: "malformed-response",
      reason: "The acceptance answer named a different head than the one confirmed.",
    };
  }
  return answer;
}
