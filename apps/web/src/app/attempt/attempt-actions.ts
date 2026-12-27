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
import {
  postWriteOperation,
  type PostWriteOperationResult,
} from "../../lib/web-session";

export type AttemptWriteOp = "reconcile" | "stop" | "collect";

export type AttemptActionTone = "ok" | "neutral" | "warn";

/** How long this page waits for the answer of each write; its texts name these seconds. */
export const WRITE_LIMIT_MS: Readonly<Record<AttemptWriteOp | "acceptance", number>> = Object.freeze({
  reconcile: 150_000,
  stop: 150_000,
  collect: 150_000,
  acceptance: 150_000,
});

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

/** What the page adds after the reason when an action may have happened. */
export const UNKNOWN_OUTCOME_FOLLOW_UP =
  "The record is loaded again; check it and its journal before you repeat the action.";

/** The body, else the error; a send that never left this tab keeps that fact. */
export function writeAnswerPayload(result: PostWriteOperationResult): unknown {
  if (result.ok) {
    return result.body;
  }
  if (result.sent === false) {
    return { error: result.error, sent: false };
  }
  if (result.incomplete !== undefined) {
    return { error: result.error, incomplete: result.incomplete };
  }
  return result.body ?? { error: result.error };
}

/** True only for an own `sent` property that is exactly `false`. */
function saysNotSent(payload: unknown): boolean {
  return isPlainRecord(payload) && Object.hasOwn(payload, "sent") && payload.sent === false;
}

function payloadError(payload: unknown): string | null {
  return isPlainRecord(payload) && typeof payload.error === "string" && payload.error.length > 0
    ? payload.error
    : null;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export const NO_ANSWER_REASON = "No answer arrived; the action may have been carried out or may still be going on.";

export function timeLimitReason(limitMs: number): string {
  return `No answer arrived within ${limitMs / 1000} seconds. The action may have been carried out or may still be going on.`;
}

const CUT_REASON = "The answer was cut off; the action may have been carried out or may still be going on.";

/** For an answer whose body did not arrive whole. */
function incompleteReason(incomplete: "late" | "cut", limitMs: number): string {
  if (incomplete === "cut") return CUT_REASON;
  return `No complete answer arrived within ${limitMs / 1000} seconds. The action may have been carried out or may still be going on.`;
}

/** True when not even the start of an answer reached this page. */
export function noAnswerArrived(result: PostWriteOperationResult): boolean {
  return !result.ok && result.status === null && result.incomplete === undefined;
}

/** The title of an unknown outcome: "no answer" only when none arrived. */
export function unknownTitle(write: AttemptWriteOp | "acceptance", noAnswer: boolean): string {
  const label = write === "acceptance" ? "Request acceptance" : ACTION_SPECS[write].label;
  if (noAnswer) return `${label}: no answer`;
  return write === "acceptance" ? "Acceptance outcome unknown." : `${label} outcome unknown`;
}

function answeredReason(status: number): string {
  return `The API answered ${status}; the action may have been carried out.`;
}

/**
 * Read the proxy's answer into a typed outcome. Never throws. An action that
 * may have happened is `unknown`, and a success needs a usable 2xx answer.
 */
export function parseActionResponse(
  op: AttemptWriteOp,
  status: number | null,
  payload: unknown,
): AttemptActionOutcome {
  const spec = ACTION_SPECS[op];
  const action = spec.label.toLowerCase();
  const transportError = payloadError(payload);
  if (saysNotSent(payload)) {
    return { status: "error", reason: transportError ?? `The ${action} was not sent.` };
  }
  if (status === null || !Number.isFinite(status)) {
    // Set by `writeAnswerPayload` alone: with no status there is no server body.
    const incomplete = isPlainRecord(payload) ? payload.incomplete : undefined;
    if (incomplete === "late" || incomplete === "cut") {
      return { status: "unknown", reason: incompleteReason(incomplete, WRITE_LIMIT_MS[op]) };
    }
    if (transportError !== null && isTimeoutError(transportError)) {
      // The write may have reached the server before the request gave up.
      return { status: "unknown", reason: timeLimitReason(WRITE_LIMIT_MS[op]) };
    }
    return { status: "unknown", reason: NO_ANSWER_REASON };
  }
  const { code, result } = readEnvelope(payload);
  const reason = resultReason(result) ?? transportError;
  if (
    code === null &&
    result === null &&
    reason === null &&
    !isSuccessStatus(status) &&
    status < 500 &&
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
  if (isSuccessStatus(status)) {
    // Only an "OK" envelope holding a known outcome is usable.
    const outcome = code === "OK" ? result?.outcome : undefined;
    if (outcome === "still-running") {
      return {
        status: "unknown",
        reason: reason ?? "the session is still running",
      };
    }
    if (outcome === "not-found") {
      return { status: "unknown", reason: "No record of the attempt was found." };
    }
    if (typeof outcome !== "string" || !COMPLETED_OUTCOMES[op].includes(outcome)) {
      const unreadable = `The ${action} answer was unreadable.`;
      return {
        status: "unknown",
        reason: code === "OK" ? unreadable : (transportError ?? unreadable),
      };
    }
    return {
      status: "completed",
      tone: "ok",
      summary: `${spec.label}: the API answered '${outcome}'`,
      outcome,
    };
  }
  if (code === "STORE_UNAVAILABLE" || status === 503) {
    return {
      status: "unknown",
      reason: reason ?? "the API boundary could not reach its store",
    };
  }
  if (code === "BUSY" && status === 409) {
    // Another action holds this attempt, so the server did not start this one.
    return { status: "refused", reason: busyReason(result) };
  }
  if (code === "BUSY" || status === 429) {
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
  if (status >= 500) {
    return { status: "unknown", reason: reason ?? answeredReason(status) };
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
 * 150-second request timeout — the browser never calls `/v1` directly.
 */
export type AcceptanceSend = (input: {
  operationId: string;
  params: Readonly<Record<string, string>>;
  payload: unknown;
}) => Promise<PostWriteOperationResult>;

const defaultAcceptanceSend: AcceptanceSend = (input) =>
  postWriteOperation({ ...input, timeoutMs: WRITE_LIMIT_MS.acceptance });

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
  /** `noAnswer`: not even the start of an answer reached this page. */
  | { readonly ok: false; readonly kind: "timeout"; readonly reason: string; readonly noAnswer?: true }
  | { readonly ok: false; readonly kind: "unknown"; readonly reason: string; readonly noAnswer?: true }
  | { readonly ok: false; readonly kind: "malformed-response"; readonly reason: string }
  | { readonly ok: false; readonly kind: "invalid-request"; readonly reason: string };

function isTimeoutError(reason: string): boolean {
  return /abort|timed?\s*out/i.test(reason);
}

/**
 * Read one answer that has a status. A non-OK HTTP answer is never a success,
 * whatever its body claims: it must never become `accepted`.
 */
function readAcceptanceAnswer(status: number | null, payload: unknown): AcceptanceWriteOutcome {
  const { code, result } = readEnvelope(payload);
  const success = status !== null && isSuccessStatus(status);
  const declared = result?.outcome;
  if (success && declared !== "refused") {
    const parsed = parseAcceptanceEnvelope(payload);
    if (parsed.ok) {
      return parsed;
    }
  }
  const nothingDone =
    saysNotSent(payload) ||
    declared === "refused" ||
    (!success && (code === "BUSY" || code === "NOT_IMPLEMENTED" || status === 501));
  const mayHaveRun =
    declared === "unknown" ||
    (!nothingDone && (success || code === "STORE_UNAVAILABLE" || Number(status) >= 500));
  const reason = resultReason(result) || payloadError(payload);
  if (mayHaveRun) {
    const fallback = success
      ? "The acceptance answer was unreadable."
      : answeredReason(Number(status));
    return { ok: false, kind: "unknown", reason: reason ?? fallback };
  }
  return {
    ok: false,
    kind: "http-error",
    status,
    code,
    reason: reason ?? `The API answered ${status} for the acceptance request.`,
  };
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
  } catch {
    return { ok: false, kind: "unknown", reason: NO_ANSWER_REASON, noAnswer: true };
  }
  const payload = writeAnswerPayload(response);
  if (response.status === null && !saysNotSent(payload)) {
    const limitMs = WRITE_LIMIT_MS.acceptance;
    if (!response.ok && response.incomplete !== undefined) {
      const kind = response.incomplete === "late" ? "timeout" : "unknown";
      return { ok: false, kind, reason: incompleteReason(response.incomplete, limitMs) };
    }
    return !response.ok && isTimeoutError(response.error)
      ? { ok: false, kind: "timeout", reason: timeLimitReason(limitMs), noAnswer: true }
      : { ok: false, kind: "unknown", reason: NO_ANSWER_REASON, noAnswer: true };
  }
  const answer = readAcceptanceAnswer(response.status, payload);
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
