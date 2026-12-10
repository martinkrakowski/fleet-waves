/**
 * Unit tests for the attempt page's pure action helpers (W5a). Component
 * wiring is asserted by source text in `attempt-source.test.ts` and siblings,
 * because this workspace has no component-render test transform.
 */
import { describe, expect, it } from "vitest";
import {
  ACTION_SPECS,
  ATTEMPT_ACTION_OPS,
  actionDisabledReason,
  buildActionRequest,
  isAttemptOffline,
  parseActionResponse,
  requestAttemptAcceptance,
  type AcceptanceSend,
  type AttemptActionTarget,
} from "./attempt-actions";
import { WRITE_OPERATIONS } from "../../lib/write-operations";
import type { PostWriteOperationResult } from "../../lib/web-session";
import type { AttemptPageData } from "./live";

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

const foundAttempt: AttemptActionTarget = {
  id: "attempt-1",
  workOrderId: "wo-1",
  sessionId: "session-1",
  completion: {
    endedAtIso: "2026-11-28T12:00:00.000Z",
    exitStatus: 0,
    authoritative: true,
    stoppedByRequest: false,
  },
};

const foundData = pageData({
  view: "found",
  attempt: foundAttempt as never,
});

describe("ACTION_SPECS", () => {
  it("covers exactly the three W5a ops with the fixed copy", () => {
    expect(ATTEMPT_ACTION_OPS).toEqual(["reconcile", "stop", "collect"]);
    expect(ACTION_SPECS["reconcile"].label).toBe("Reconcile");
    expect(ACTION_SPECS["reconcile"].tone).toBe("neutral");
    expect(ACTION_SPECS["reconcile"].routeNote).toBe(
      "Live route: POST /v1/attempts/:id/reconcile (safe to repeat).",
    );
    expect(ACTION_SPECS["stop"].tone).toBe("danger");
    expect(ACTION_SPECS["stop"].doesNot).toContain("Refused if the attempt belongs to a lane run.");
    expect(ACTION_SPECS["collect"].tone).toBe("neutral");
    expect(ACTION_SPECS["collect"].doesNot).toBe("Does not judge the work, and never merges.");
  });
});

describe("isAttemptOffline", () => {
  it("is offline for the error view", () => {
    expect(
      isAttemptOffline(pageData({ view: "error", reason: "boom" })),
    ).toBe(true);
  });

  it("is offline for a configured API that fell back to the fixture", () => {
    expect(
      isAttemptOffline(
        pageData({
          view: "sample",
          source: "fixture-fallback",
          fallbackReason: "the api boundary answered 503",
        }),
      ),
    ).toBe(true);
  });

  it("is not offline for the unconfigured sample view or a live answer", () => {
    expect(
      isAttemptOffline(
        pageData({
          view: "sample",
          source: "fixture-fallback",
          fallbackReason: "api boundary is not configured",
        }),
      ),
    ).toBe(false);
    expect(isAttemptOffline(pageData({ view: "found" }))).toBe(false);
  });
});

describe("buildActionRequest", () => {
  it("builds the reconcile POST with an empty body", () => {
    expect(buildActionRequest("reconcile", foundAttempt)).toEqual({
      ok: true,
      method: "POST",
      path: "/v1/attempts/attempt-1/reconcile",
      body: {},
    });
  });

  it("builds the stop POST with an empty body", () => {
    expect(buildActionRequest("stop", foundAttempt)).toEqual({
      ok: true,
      method: "POST",
      path: "/v1/attempts/attempt-1/stop",
      body: {},
    });
  });

  it("builds the collect POST against the recorded completion receipt", () => {
    expect(buildActionRequest("collect", foundAttempt)).toEqual({
      ok: true,
      method: "POST",
      path: "/v1/attempts/attempt-1/artifacts",
      body: {
        workOrderId: "wo-1",
        expectedArtifacts: [],
        completionReceipt: {
          attemptId: "attempt-1",
          sessionId: "session-1",
          endedAtIso: "2026-11-28T12:00:00.000Z",
          exitStatus: 0,
          authoritative: true,
          stoppedByRequest: false,
        },
      },
    });
  });

  it("refuses collect without a completion receipt", () => {
    expect(
      buildActionRequest("collect", { ...foundAttempt, completion: null }),
    ).toEqual({
      ok: false,
      reason: "No completion receipt recorded; reconcile first.",
    });
  });

  it("percent-encodes the attempt id in the path", () => {
    const request = buildActionRequest("stop", {
      ...foundAttempt,
      id: "a b/c",
    });
    expect(request).toMatchObject({ path: "/v1/attempts/a%20b%2Fc/stop" });
  });
});

describe("parseActionResponse", () => {
  const ok = (result: unknown) => ({ code: "OK", result });

  it("reads an OK envelope as completed", () => {
    const outcome = parseActionResponse("reconcile", 200, ok({ outcome: "ended" }));
    expect(outcome).toEqual({
      status: "completed",
      tone: "ok",
      summary: "Reconcile completed.",
      outcome: "ended",
    });
  });

  it("reads an OK envelope with an outcome-less result as an error, never a success", () => {
    const outcome = parseActionResponse("stop", 200, ok({}));
    expect(outcome.status).toBe("error");
    if (outcome.status !== "error") {
      throw new Error("expected an error outcome");
    }
    expect(outcome.reason).toContain("unreadable");
  });

  it("reads an unrecognised or cross-operation outcome as an error, never a success", () => {
    for (const [op, name] of [
      ["reconcile", "bogus"],
      ["stop", "collected"],
      ["collect", "ended"],
      ["stop", "not-found"],
    ] as const) {
      const outcome = parseActionResponse(op, 200, ok({ outcome: name }));
      expect(outcome.status).toBe("error");
    }
  });

  it("reads each operation's own success outcomes as completed", () => {
    expect(parseActionResponse("stop", 200, ok({ outcome: "stopped" })).status).toBe("completed");
    expect(parseActionResponse("collect", 200, ok({ outcome: "collected" })).status).toBe("completed");
    expect(parseActionResponse("reconcile", 200, ok({ outcome: "active" })).status).toBe("completed");
  });

  it("reads a still-running stop as unknown", () => {
    expect(parseActionResponse("stop", 200, ok({ outcome: "still-running" })).status).toBe("unknown");
  });

  it("keeps a 2xx OK-envelope refusal a refusal, never a completion", () => {
    for (const status of [200, 202]) {
      const outcome = parseActionResponse(
        "reconcile",
        status,
        ok({ outcome: "refused", reason: "the session has not ended" }),
      );
      expect(outcome).toEqual({
        status: "refused",
        reason: "the session has not ended",
      });
    }
  });

  it("treats an OK envelope with no valid result as an error, never a success", () => {
    for (const payload of [{ code: "OK" }, { code: "OK", result: "ended" }]) {
      const outcome = parseActionResponse("reconcile", 200, payload);
      expect(outcome.status).toBe("error");
      if (outcome.status !== "error") {
        throw new Error("expected an error outcome");
      }
      expect(outcome.reason).toContain("unreadable");
    }
  });

  it("reads a run-owned 409 CONFLICT as a refusal naming the run", () => {
    const outcome = parseActionResponse(
      "stop",
      409,
      ok({ outcome: "refused", reason: "run-owned", runId: "run-9" }),
    );
    expect(outcome).toEqual({
      status: "refused",
      reason: "run-owned",
      runId: "run-9",
    });
  });

  it("reads a use-case refusal with the server's reason verbatim", () => {
    for (const status of [400, 404, 409]) {
      const outcome = parseActionResponse(
        "collect",
        status,
        ok({ outcome: "refused", reason: "Attempt has not ended with a matching completion receipt" }),
      );
      expect(outcome).toEqual({
        status: "refused",
        reason: "Attempt has not ended with a matching completion receipt",
      });
    }
  });

  it("reads a use-case unknown outcome as unknown, not success", () => {
    const outcome = parseActionResponse(
      "stop",
      200,
      ok({ outcome: "unknown", reason: "run-ownership-unknown" }),
    );
    expect(outcome).toEqual({
      status: "unknown",
      reason: "run-ownership-unknown",
    });
  });

  it("reads 503 STORE_UNAVAILABLE as unknown", () => {
    const outcome = parseActionResponse(
      "stop",
      503,
      ok({ outcome: "unknown", reason: "run-ownership-unknown" }),
    );
    expect(outcome.status).toBe("unknown");
    const bare = parseActionResponse("stop", 503, {
      code: "STORE_UNAVAILABLE",
    });
    expect(bare.status).toBe("unknown");
  });

  it("reads BUSY 409 and 429 as errors naming the busy reason", () => {
    const conflict = parseActionResponse("reconcile", 409, {
      code: "BUSY",
      result: { reason: "a reconcile of attempt-1 is already running" },
    });
    expect(conflict).toEqual({
      status: "error",
      reason: "Busy: a reconcile of attempt-1 is already running",
    });
    const throttled = parseActionResponse("stop", 429, {
      code: "BUSY",
      result: { reason: "attempt capacity is busy; retry shortly" },
    });
    if (throttled.status !== "error") {
      throw new Error("expected an error outcome");
    }
    expect(throttled.reason).toContain("attempt capacity is busy");
  });

  it("reads 400/404/409 without a result object as refusals", () => {
    const withCode = parseActionResponse("collect", 409, {
      code: "CONFLICT",
    });
    expect(withCode.status).toBe("refused");
    if (withCode.status !== "refused") {
      throw new Error("expected a refusal");
    }
    expect(withCode.reason).toContain("409");
    const bare = parseActionResponse("stop", 404, {});
    expect(bare.status).toBe("refused");
    const withError = parseActionResponse("reconcile", 400, {
      code: "INVALID_REQUEST",
      error: "the completion receipt does not match",
    });
    expect(withError).toEqual({
      status: "refused",
      reason: "the completion receipt does not match",
    });
  });

  it("reads 501 NOT_IMPLEMENTED as the fixed error", () => {
    expect(parseActionResponse("collect", 501, { code: "NOT_IMPLEMENTED" })).toEqual({
      status: "error",
      reason: "Endpoint not implemented on this station.",
    });
  });

  it("reads 401 and 403 as session errors", () => {
    for (const status of [401, 403]) {
      const outcome = parseActionResponse("stop", status, {
        error: "Unauthorized: the web session is not established",
      });
      expect(outcome.status).toBe("error");
      if (outcome.status !== "error") {
        throw new Error("expected an error outcome");
      }
      expect(outcome.reason).toContain("authenticated web session");
    }
  });

  it("never throws on network failure, null, or malformed answers", () => {
    const network = parseActionResponse("reconcile", null, null);
    expect(network.status).toBe("error");
    for (const payload of [null, "nope", 42, [], ""]) {
      const outcome = parseActionResponse("stop", 200, payload);
      expect(outcome.status).toBe("error");
      expect("reason" in outcome).toBe(true);
    }
  });

  it("treats a null-status timeout payload as unknown, never error or completed", () => {
    const reason = "The operation was aborted due to timeout";
    expect(parseActionResponse("stop", null, { error: reason })).toEqual({
      status: "unknown",
      reason,
    });
  });

  it("keeps a null-status non-timeout payload as an error", () => {
    for (const payload of [{ error: "fetch failed (ENOTFOUND)" }, null]) {
      const outcome = parseActionResponse("stop", null, payload);
      expect(outcome.status).toBe("error");
      if (outcome.status !== "error") {
        throw new Error("expected an error outcome");
      }
      expect(outcome.reason).toContain("did not reach the API boundary");
    }
  });

  it("keeps a proxy error body as an error with its reason", () => {
    const outcome = parseActionResponse("stop", 502, {
      error: "the api boundary refused the token exchange",
    });
    expect(outcome).toEqual({
      status: "error",
      reason: "the api boundary refused the token exchange",
    });
  });
});

describe("actionDisabledReason", () => {
  const found = foundData;

  it("disables everything while offline", () => {
    for (const op of ATTEMPT_ACTION_OPS) {
      expect(actionDisabledReason(op, found, true)).toBe(
        "Offline: actions are disabled until the API answers.",
      );
    }
  });

  it("disables everything on the sample view", () => {
    for (const op of ATTEMPT_ACTION_OPS) {
      expect(
        actionDisabledReason(
          op,
          pageData({
            view: "sample",
            source: "fixture-fallback",
            fallbackReason: "api boundary is not configured",
          }),
          false,
        ),
      ).toBe("Sample data: no live write route is backed here.");
    }
  });

  it("disables everything on the unknown view", () => {
    for (const op of ATTEMPT_ACTION_OPS) {
      expect(
        actionDisabledReason(op, pageData({ view: "unknown", reason: "no host" }), false),
      ).toBe("Recorded host cannot be resolved: holds its slot.");
    }
  });

  it("disables collect alone until a completion receipt exists", () => {
    const noCompletion = { ...foundAttempt, completion: null };
    const data = { ...found, attempt: noCompletion } as AttemptPageData;
    expect(actionDisabledReason("collect", data, false)).toBe(
      "No completion receipt recorded; reconcile first.",
    );
    expect(actionDisabledReason("reconcile", data, false)).toBeNull();
    expect(actionDisabledReason("stop", data, false)).toBeNull();
  });

  it("enables every action on a live found attempt with a receipt", () => {
    for (const op of ATTEMPT_ACTION_OPS) {
      expect(actionDisabledReason(op, found, false)).toBeNull();
    }
  });

  it("never claims offline for the unconfigured sample view", () => {
    const sample = pageData({
      view: "sample",
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
    });
    expect(isAttemptOffline(sample)).toBe(false);
    expect(actionDisabledReason("reconcile", sample, isAttemptOffline(sample))).toBe(
      "Sample data: no live write route is backed here.",
    );
  });
});

describe("the acceptance operation map entry (W5b)", () => {
  it("registers acceptance for POST /v1/attempts/:id/acceptance under operate", () => {
    const spec = WRITE_OPERATIONS["acceptance"];
    expect(spec).toBeDefined();
    expect(spec?.method).toBe("POST");
    expect(spec?.scope).toBe("operate");
    expect(spec?.buildPath({ attemptId: "attempt-1" })).toBe(
      "/v1/attempts/attempt-1/acceptance",
    );
  });

  it("refuses an unsafe attempt id", () => {
    expect(WRITE_OPERATIONS["acceptance"]?.buildPath({ attemptId: "../x" })).toBeNull();
    expect(WRITE_OPERATIONS["acceptance"]?.buildPath({})).toBeNull();
  });
});

describe("requestAttemptAcceptance", () => {
  const input = {
    attemptId: "attempt-1",
    candidateHeadSha: "abc123",
    reviewerModel: "reviewer/glm",
  };

  function sendResponding(response: PostWriteOperationResult): {
    send: AcceptanceSend;
    calls: Array<Parameters<AcceptanceSend>[0]>;
  } {
    const calls: Array<Parameters<AcceptanceSend>[0]> = [];
    return {
      calls,
      send: (request) => {
        calls.push(request);
        return Promise.resolve(response);
      },
    };
  }

  it("sends the acceptance operation through the proxy with the trimmed model", async () => {
    const { send, calls } = sendResponding({
      ok: true,
      status: 200,
      body: {
        code: "OK",
        result: {
          outcome: "accepted",
          candidateHeadSha: "abc123",
          receiptId: "receipt-1",
        },
      },
    });
    const outcome = await requestAttemptAcceptance(
      { ...input, reviewerModel: "  reviewer/glm  " },
      send,
    );
    expect(outcome).toEqual({
      ok: true,
      outcome: "accepted",
      candidateHeadSha: "abc123",
      receiptId: "receipt-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.operationId).toBe("acceptance");
    expect(calls[0]?.params).toEqual({ attemptId: "attempt-1" });
    expect(calls[0]?.payload).toEqual({
      candidateHeadSha: "abc123",
      reviewerModel: "reviewer/glm",
    });
  });

  it("treats an accepted answer naming a different head as malformed, never a pass", async () => {
    const { send } = sendResponding({
      ok: true,
      status: 200,
      body: {
        code: "OK",
        result: {
          outcome: "accepted",
          candidateHeadSha: "other456",
          receiptId: "receipt-1",
        },
      },
    });
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("malformed-response");
    }
  });

  it("refuses a blank reviewer model before any network call", async () => {
    const { send, calls } = sendResponding({ ok: true, status: 200, body: null });
    const outcome = await requestAttemptAcceptance(
      { ...input, reviewerModel: "   " },
      send,
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "invalid-request",
      reason: "Reviewer model is required.",
    });
    expect(calls).toHaveLength(0);
  });

  it("reads a rejected outcome without inventing a success", async () => {
    const { send } = sendResponding({
      ok: true,
      status: 200,
      body: {
        code: "OK",
        result: { outcome: "rejected", reason: "the head has moved" },
      },
    });
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome).toEqual({
      ok: true,
      outcome: "rejected",
      reason: "the head has moved",
    });
  });

  it("reads 401 and 403 as http errors and never retries", async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      const send: AcceptanceSend = (_request) => {
        calls += 1;
        return Promise.resolve({
          ok: false,
          status,
          error: "Unauthorized: the web session is not established",
          body: { error: "Unauthorized: the web session is not established" },
        });
      };
      const outcome = await requestAttemptAcceptance(input, send);
      expect(outcome).toEqual({
        ok: false,
        kind: "http-error",
        status,
        code: null,
        reason: "Unauthorized: the web session is not established",
      });
      expect(calls).toBe(1);
    }
  });

  it("reads 409, 429 and 501 as http errors, never successes", async () => {
    for (const [status, code] of [
      [409, "CONFLICT"],
      [429, "BUSY"],
      [501, "NOT_IMPLEMENTED"],
    ] as const) {
      const { send } = sendResponding({
        ok: false,
        status,
        error: `the write proxy answered ${status}`,
        body: { code, result: { reason: "nope" } },
      });
      const outcome = await requestAttemptAcceptance(input, send);
      expect(outcome).toEqual({
        ok: false,
        kind: "http-error",
        status,
        code,
        reason: "nope",
      });
    }
  });

  it("never reports a non-OK HTTP answer as accepted, even when its body holds a valid OK success envelope", async () => {
    const successBody = {
      code: "OK",
      result: {
        outcome: "accepted",
        candidateHeadSha: "abc123",
        receiptId: "receipt-1",
      },
    };
    for (const status of [409, 429, 500, 501]) {
      const { send } = sendResponding({
        ok: false,
        status,
        error: `the write proxy answered ${status}`,
        body: successBody,
      });
      const outcome = await requestAttemptAcceptance(input, send);
      if (outcome.ok !== false || outcome.kind !== "http-error") {
        throw new Error(`expected an http-error for status ${status}`);
      }
      expect(outcome.status).toBe(status);
      expect(outcome.reason).toContain(String(status));
    }
  });

  it("classifies a timeout answer as a timeout", async () => {
    const { send } = sendResponding({
      ok: false,
      status: null,
      error: "The operation was aborted due to timeout",
    });
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome).toEqual({
      ok: false,
      kind: "timeout",
      reason: "The operation was aborted due to timeout",
    });
  });

  it("classifies a fetch rejection as a network error", async () => {
    const outcome = await requestAttemptAcceptance(input, () => {
      throw new Error("fetch failed");
    });
    expect(outcome).toEqual({ ok: false, kind: "network-error", reason: "fetch failed" });
  });

  it("classifies a transport failure without a status as a network error", async () => {
    const { send } = sendResponding({
      ok: false,
      status: null,
      error: "fetch failed (ENOTFOUND)",
    });
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome).toEqual({
      ok: false,
      kind: "network-error",
      reason: "fetch failed (ENOTFOUND)",
    });
  });

  it("reads malformed JSON and odd bodies as malformed responses", async () => {
    for (const body of [null, "nope", 42, [], { code: "OK" }, { code: "OK", result: { outcome: "???" } }]) {
      const { send } = sendResponding({ ok: true, status: 200, body });
      const outcome = await requestAttemptAcceptance(input, send);
      expect(outcome).toEqual({
        ok: false,
        kind: "malformed-response",
        reason: "The acceptance answer was unreadable.",
      });
    }
  });
});
