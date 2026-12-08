/**
 * Pure helpers for the attempt page's Request acceptance action (W5b):
 * eligibility, request building, confirmation copy and envelope parsing.
 *
 * No React, no `fetch`: the write travels through the same-origin proxy using
 * the `acceptance` entry in `lib/write-operations.ts`. Every failure path
 * returns a typed result and never throws.
 */

import type { AttemptPageData } from "./live";

export type AcceptanceEligibility =
  | {
      readonly eligible: true;
      readonly candidateHeadSha: string;
      /** Read-only context: the recorded seat role, never a reviewer model. */
      readonly reviewerSeat: string | null;
    }
  | { readonly eligible: false; readonly reason: string };

/**
 * Acceptance is offered only for a live, resolved attempt whose record is
 * collected or ended and whose artifacts carry a candidate head. Unknown and
 * sample views are never a pass; the recorded `reviewerSeat` is returned as
 * context only and never becomes or defaults a `reviewerModel`.
 */
export function acceptanceEligibility(data: AttemptPageData): AcceptanceEligibility {
  switch (data.view) {
    case "sample":
      return {
        eligible: false,
        reason: "Sample data: there is no attempt on this station to act on.",
      };
    case "unknown":
      return {
        eligible: false,
        reason:
          "The recorded host cannot be resolved: this attempt holds its slot, and acceptance is disabled until the host resolves.",
      };
    case "not-found":
      return {
        eligible: false,
        reason:
          "This attempt is not recorded on this station; there is nothing to accept.",
      };
    case "error":
      return {
        eligible: false,
        reason: "The API did not answer as expected; acceptance is disabled until it answers.",
      };
    case "missing-id":
      return {
        eligible: false,
        reason: "No attempt selected; open an attempt from Lanes.",
      };
    case "found":
      break;
  }
  const attempt = data.attempt;
  if (attempt.artifacts === null) {
    return {
      eligible: false,
      reason:
        "No artifacts are recorded on this attempt; collect first so there is a candidate head to accept.",
    };
  }
  if (attempt.artifacts.headCommit.length === 0) {
    return {
      eligible: false,
      reason:
        "The recorded artifacts carry no candidate head; acceptance is disabled until collect records one.",
    };
  }
  if (attempt.state !== "collected" && attempt.state !== "ended") {
    return {
      eligible: false,
      reason: `Attempt state is ${attempt.state}; acceptance is offered once the attempt is collected or ended.`,
    };
  }
  return {
    eligible: true,
    candidateHeadSha: attempt.artifacts.headCommit,
    reviewerSeat: attempt.reviewerSeat,
  };
}

export type AcceptanceRequest =
  | {
      readonly ok: true;
      readonly payload: {
        readonly attemptId: string;
        readonly candidateHeadSha: string;
        readonly reviewerModel: string;
      };
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Build the acceptance request body. The reviewer model is required and never
 * defaulted; a missing or whitespace-only value is refused here.
 */
export function buildAcceptanceRequest(
  attemptId: string,
  candidateHeadSha: string,
  reviewerModel: string,
): AcceptanceRequest {
  const trimmed = reviewerModel.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Reviewer model is required." };
  }
  return {
    ok: true,
    payload: { attemptId, candidateHeadSha, reviewerModel: trimmed },
  };
}

export interface AcceptanceConfirmCopy {
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
}

export function acceptanceConfirmCopy(
  attemptId: string,
  candidateHeadSha: string,
  reviewerModel: string,
): AcceptanceConfirmCopy {
  return {
    does: `Requests verification and independent review (acceptance) for attempt ${attemptId} at head ${candidateHeadSha} using reviewer ${reviewerModel}.`,
    doesNot:
      "Does not merge, push, or approve a one-way door; repeat requests re-assess at this head.",
    route: `Live: POST /v1/attempts/${attemptId}/acceptance via the same-origin proxy.`,
  };
}

export type AcceptanceReadOutcome =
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
      /** null when only the envelope (not the HTTP answer) is known. */
      readonly status: number | null;
      readonly code: string | null;
      readonly reason: string;
    }
  | { readonly ok: false; readonly kind: "malformed-response"; readonly reason: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the API's acceptance answer into a typed outcome. Never throws: a
 * non-object, array, or unexpected shape is a `malformed-response`, never a
 * success — unknown is never a pass.
 */
export function parseAcceptanceEnvelope(payload: unknown): AcceptanceReadOutcome {
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      kind: "malformed-response",
      reason: "The acceptance answer was unreadable.",
    };
  }
  const code = typeof payload.code === "string" ? payload.code : null;
  const result = isPlainRecord(payload.result) ? payload.result : null;

  if (code !== "OK") {
    const proxyError =
      typeof payload.error === "string" && payload.error.length > 0
        ? payload.error
        : null;
    const reason =
      result !== null && typeof result.reason === "string" && result.reason.length > 0
        ? result.reason
        : (proxyError ??
          `The acceptance did not reach the API boundary as expected${code === null ? "" : ` (${code})`}.`);
    return { ok: false, kind: "http-error", status: null, code, reason };
  }
  if (result === null) {
    return {
      ok: false,
      kind: "malformed-response",
      reason: "The acceptance answer was unreadable.",
    };
  }

  if (result.outcome === "accepted") {
    if (
      typeof result.candidateHeadSha !== "string" ||
      result.candidateHeadSha.length === 0 ||
      typeof result.receiptId !== "string" ||
      result.receiptId.length === 0
    ) {
      return {
        ok: false,
        kind: "malformed-response",
        reason: "The acceptance answer was unreadable.",
      };
    }
    return {
      ok: true,
      outcome: "accepted",
      candidateHeadSha: result.candidateHeadSha,
      receiptId: result.receiptId,
    };
  }

  if (result.outcome === "rejected") {
    if (typeof result.reason !== "string" || result.reason.length === 0) {
      return {
        ok: false,
        kind: "malformed-response",
        reason: "The acceptance answer was unreadable.",
      };
    }
    return { ok: true, outcome: "rejected", reason: result.reason };
  }

  return {
    ok: false,
    kind: "malformed-response",
    reason: "The acceptance answer was unreadable.",
  };
}
