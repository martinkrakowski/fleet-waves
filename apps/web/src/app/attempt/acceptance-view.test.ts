/**
 * Unit tests for the Request acceptance view helpers (W5b).
 */
import { describe, expect, it } from "vitest";
import {
  acceptanceConfirmCopy,
  acceptanceEligibility,
  buildAcceptanceRequest,
  parseAcceptanceEnvelope,
} from "./acceptance-view";
import type { AttemptPageData } from "./live";
import type { AttemptDetail } from "./map-inspect";

function pageData(
  overrides: Partial<AttemptPageData> & { view: AttemptPageData["view"] },
): AttemptPageData {
  return {
    attemptId: "attempt-1",
    source: "api",
    fallbackReason: null,
    observedAtIso: "2026-11-29T00:00:00.000Z",
    ...overrides,
  } as AttemptPageData;
}

function attempt(overrides: Partial<AttemptDetail>): AttemptDetail {
  return {
    id: "attempt-1",
    workOrderId: "wo-1",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    state: "collected",
    outcome: null,
    sessionId: "session-1",
    createdAtIso: "2026-11-28T10:00:00.000Z",
    updatedAtIso: "2026-11-28T12:00:00.000Z",
    runner: null,
    usage: null,
    artifacts: {
      headCommit: "abc123",
      commitCount: 2,
      notes: "present",
    },
    baseCommit: "base",
    briefDigest: null,
    stopReason: null,
    reviewerSeat: null,
    ownerDecisionReferences: null,
    completion: null,
    ...overrides,
  };
}

const found = (overrides: Partial<AttemptDetail> = {}) =>
  pageData({ view: "found", attempt: attempt(overrides) });

describe("acceptanceEligibility", () => {
  it("is eligible for a collected attempt with artifacts and a head", () => {
    const eligibility = acceptanceEligibility(found());
    expect(eligibility).toEqual({
      eligible: true,
      candidateHeadSha: "abc123",
      reviewerSeat: null,
    });
  });

  it("is eligible for an ended attempt too", () => {
    const eligibility = acceptanceEligibility(found({ state: "ended" }));
    expect(eligibility.eligible).toBe(true);
  });

  it("returns the recorded reviewerSeat as context but never a reviewerModel", () => {
    const eligibility = acceptanceEligibility(
      found({ reviewerSeat: "implementer" }),
    );
    expect(eligibility.eligible).toBe(true);
    if (!eligibility.eligible) {
      throw new Error("expected eligibility");
    }
    expect(eligibility.reviewerSeat).toBe("implementer");
    expect("reviewerModel" in eligibility).toBe(false);
    expect(JSON.stringify(eligibility)).not.toContain("reviewerModel");
  });

  it("refuses the sample view with the fixed reason", () => {
    expect(
      acceptanceEligibility(
        pageData({
          view: "sample",
          source: "fixture-fallback",
          fallbackReason: "api boundary is not configured",
        }),
      ),
    ).toEqual({
      eligible: false,
      reason: "Sample data: there is no attempt on this station to act on.",
    });
  });

  it("refuses the unknown view with the fixed reason", () => {
    expect(
      acceptanceEligibility(pageData({ view: "unknown", reason: "no host" })),
    ).toEqual({
      eligible: false,
      reason:
        "The recorded host cannot be resolved: this attempt holds its slot, and acceptance is disabled until the host resolves.",
    });
  });

  it("refuses the not-found view", () => {
    expect(acceptanceEligibility(pageData({ view: "not-found" })).eligible).toBe(
      false,
    );
  });

  it("refuses when artifacts are missing", () => {
    const eligibility = acceptanceEligibility(found({ artifacts: null }));
    expect(eligibility).toEqual({
      eligible: false,
      reason:
        "No artifacts are recorded on this attempt; collect first so there is a candidate head to accept.",
    });
  });

  it("refuses when the recorded head is empty", () => {
    const eligibility = acceptanceEligibility(
      found({
        artifacts: { headCommit: "", commitCount: 0, notes: "missing" },
      }),
    );
    expect(eligibility.eligible).toBe(false);
  });

  it("refuses an unready state with the state named", () => {
    for (const state of ["running", "created", "stopped"]) {
      const eligibility = acceptanceEligibility(found({ state }));
      expect(eligibility).toEqual({
        eligible: false,
        reason: `Attempt state is ${state}; acceptance is offered once the attempt is collected or ended.`,
      });
    }
  });
});

describe("buildAcceptanceRequest", () => {
  it("trims the reviewer model and carries the head", () => {
    expect(
      buildAcceptanceRequest("attempt-1", "abc123", "  reviewer/glm  "),
    ).toEqual({
      ok: true,
      payload: {
        attemptId: "attempt-1",
        candidateHeadSha: "abc123",
        reviewerModel: "reviewer/glm",
      },
    });
  });

  it("refuses an empty reviewer model without defaulting one", () => {
    expect(buildAcceptanceRequest("attempt-1", "abc123", "")).toEqual({
      ok: false,
      reason: "Reviewer model is required.",
    });
  });

  it("refuses a whitespace-only reviewer model", () => {
    expect(buildAcceptanceRequest("attempt-1", "abc123", "   \t ")).toEqual({
      ok: false,
      reason: "Reviewer model is required.",
    });
  });
});

describe("acceptanceConfirmCopy", () => {
  const copy = acceptanceConfirmCopy("attempt-1", "abc123", "reviewer/glm");

  it("states what the action does", () => {
    expect(copy.does).toBe(
      "Requests verification and independent review (acceptance) for attempt attempt-1 at head abc123 using reviewer reviewer/glm.",
    );
  });

  it("states what it does not do", () => {
    expect(copy.doesNot).toBe(
      "Does not merge, push, or approve a one-way door; repeat requests re-assess at this head.",
    );
  });

  it("names the live route", () => {
    expect(copy.route).toBe(
      "Live: POST /v1/attempts/attempt-1/acceptance via the same-origin proxy.",
    );
  });
});

describe("parseAcceptanceEnvelope", () => {
  it("reads an accepted envelope with the head and receipt", () => {
    expect(
      parseAcceptanceEnvelope({
        code: "OK",
        result: {
          outcome: "accepted",
          candidateHeadSha: "abc123",
          receiptId: "receipt-1",
        },
      }),
    ).toEqual({
      ok: true,
      outcome: "accepted",
      candidateHeadSha: "abc123",
      receiptId: "receipt-1",
    });
  });

  it("reads a rejected envelope with the reason verbatim", () => {
    expect(
      parseAcceptanceEnvelope({
        code: "OK",
        result: { outcome: "rejected", reason: "the head has moved" },
      }),
    ).toEqual({
      ok: true,
      outcome: "rejected",
      reason: "the head has moved",
    });
  });

  it("never reads a rejected outcome as accepted", () => {
    const parsed = parseAcceptanceEnvelope({
      code: "OK",
      result: { outcome: "rejected", reason: "r" },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.outcome === "rejected") {
      return;
    }
    throw new Error("expected a rejected outcome");
  });

  it("reads a non-OK error envelope as an http-error with its code and reason", () => {
    expect(
      parseAcceptanceEnvelope({ code: "BUSY", result: { reason: "busy" } }),
    ).toEqual({
      ok: false,
      kind: "http-error",
      status: null,
      code: "BUSY",
      reason: "busy",
    });
    expect(parseAcceptanceEnvelope({ code: "NOT_IMPLEMENTED" })).toEqual({
      ok: false,
      kind: "http-error",
      status: null,
      code: "NOT_IMPLEMENTED",
      reason:
        "The acceptance did not reach the API boundary as expected (NOT_IMPLEMENTED).",
    });
  });

  it("keeps a proxy error string as the reason", () => {
    expect(
      parseAcceptanceEnvelope({
        error: "Unauthorized: the web session is not established",
      }),
    ).toEqual({
      ok: false,
      kind: "http-error",
      status: null,
      code: null,
      reason: "Unauthorized: the web session is not established",
    });
  });

  it("rejects non-objects, arrays, and primitives as malformed", () => {
    for (const payload of [null, "nope", 42, [], true, undefined]) {
      const parsed = parseAcceptanceEnvelope(payload);
      expect(parsed).toEqual({
        ok: false,
        kind: "malformed-response",
        reason: "The acceptance answer was unreadable.",
      });
    }
  });

  it("rejects an OK envelope without a result as malformed", () => {
    for (const payload of [{ code: "OK" }, { code: "OK", result: "x" }]) {
      const parsed = parseAcceptanceEnvelope(payload);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.kind).toBe("malformed-response");
      }
    }
  });

  it("rejects an unknown outcome as malformed, never a success", () => {
    const parsed = parseAcceptanceEnvelope({
      code: "OK",
      result: { outcome: "pending" },
    });
    expect(parsed).toEqual({
      ok: false,
      kind: "malformed-response",
      reason: "The acceptance answer was unreadable.",
    });
  });

  it("rejects non-string fields in an accepted result", () => {
    for (const result of [
      { outcome: "accepted", candidateHeadSha: 1, receiptId: "r" },
      { outcome: "accepted", candidateHeadSha: "abc", receiptId: null },
      { outcome: "accepted", candidateHeadSha: "", receiptId: "r" },
      { outcome: "accepted" },
    ]) {
      const parsed = parseAcceptanceEnvelope({ code: "OK", result });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.kind).toBe("malformed-response");
      }
    }
  });

  it("rejects a rejected result without a string reason", () => {
    for (const result of [
      { outcome: "rejected" },
      { outcome: "rejected", reason: "" },
      { outcome: "rejected", reason: 7 },
    ]) {
      const parsed = parseAcceptanceEnvelope({ code: "OK", result });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.kind).toBe("malformed-response");
      }
    }
  });

  it("never throws on any input", () => {
    for (const payload of [Symbol("x"), () => {}, new Date()]) {
      expect(() => parseAcceptanceEnvelope(payload)).not.toThrow();
    }
  });
});
