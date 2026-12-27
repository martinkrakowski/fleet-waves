/**
 * Unit tests for the attempt page's pure action helpers (W5a). Component
 * wiring is asserted by source text in `attempt-source.test.ts` and siblings,
 * because this workspace has no component-render test transform.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_SPECS,
  ATTEMPT_ACTION_OPS,
  timeLimitReason,
  WRITE_LIMIT_MS,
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
import { elapsedText, ignoreSecondClick, isSlow, runningLine, startTicking, stopBesideText, waitingReason } from "./attempt-running";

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
      summary: "Reconcile: the API answered 'ended'",
      outcome: "ended",
    });
  });

  it("reads an OK envelope with an outcome-less result as unknown, never a success", () => {
    const outcome = parseActionResponse("stop", 200, ok({}));
    expect(outcome.status).toBe("unknown");
    if (outcome.status !== "unknown") {
      throw new Error("expected an unknown outcome");
    }
    expect(outcome.reason).toContain("unreadable");
  });

  it("reads an unrecognised or cross-operation outcome as unknown, never a success", () => {
    for (const [op, name] of [
      ["reconcile", "bogus"],
      ["stop", "collected"],
      ["collect", "ended"],
      ["stop", "not-found"],
    ] as const) {
      const outcome = parseActionResponse(op, 200, ok({ outcome: name }));
      expect(outcome.status).toBe("unknown");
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

  it("treats an OK envelope with no valid result as unknown, never a success", () => {
    for (const payload of [{ code: "OK" }, { code: "OK", result: "ended" }]) {
      const outcome = parseActionResponse("reconcile", 200, payload);
      expect(outcome.status).toBe("unknown");
      if (outcome.status !== "unknown") {
        throw new Error("expected an unknown outcome");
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

  it("reads BUSY 409 as a refusal and 429 as an error, both naming the busy reason", () => {
    for (const op of ["reconcile", "stop", "collect"] as const) {
      const conflict = parseActionResponse(op, 409, {
        code: "BUSY",
        result: { reason: "a reconcile of attempt-1 is already running" },
      });
      expect(conflict).toEqual({
        status: "refused",
        reason: "Busy: a reconcile of attempt-1 is already running",
      });
    }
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
    expect(network.status).toBe("unknown");
    for (const payload of [null, "nope", 42, [], ""]) {
      const outcome = parseActionResponse("stop", 200, payload);
      expect(outcome.status).toBe("unknown");
      expect("reason" in outcome).toBe(true);
    }
  });

  it("reads an action with no answer within its limit as unknown", () => {
    const reason = "The operation was aborted due to timeout";
    expect(parseActionResponse("stop", null, { error: reason })).toEqual({
      status: "unknown",
      reason: timeLimitReason(WRITE_LIMIT_MS.stop),
    });
  });

  it("names the seconds of the limit the action has, and no other", () => {
    expect(WRITE_LIMIT_MS).toEqual({ reconcile: 150_000, stop: 150_000, collect: 150_000, acceptance: 150_000 });
    expect(timeLimitReason(150_000)).toBe(
      "No answer arrived within 150 seconds. The action may have been carried out or may still be going on.",
    );
  });

  it("reads a null-status non-timeout payload as unknown", () => {
    for (const payload of [{ error: "fetch failed (ENOTFOUND)" }, null]) {
      const outcome = parseActionResponse("stop", null, payload);
      expect(outcome.status).toBe("unknown");
      if (outcome.status !== "unknown") {
        throw new Error("expected an unknown outcome");
      }
      expect(outcome.reason).toContain("may have been carried out");
    }
  });

  it("keeps a proxy error body as an error with its reason", () => {
    const outcome = parseActionResponse("stop", 502, {
      error: "the api boundary refused the token exchange",
      sent: false,
    });
    expect(outcome).toEqual({
      status: "error",
      reason: "the api boundary refused the token exchange",
    });
  });

  const failed = (reason: string) => () => ({ status: "error", reason });
  const unsure = (reason: string) => () => ({ status: "unknown", reason });
  const unreadable = (action: string) => ({
    status: "unknown",
    reason: `The ${action} answer was unreadable.`,
  });
  const noAnswer = () => ({
    status: "unknown",
    reason: "No answer arrived; the action may have been carried out or may still be going on.",
  });
  const answered = (status: number) => () => ({
    status: "unknown",
    reason: `The API answered ${status}; the action may have been carried out.`,
  });
  const session = failed(
    "This action needs an authenticated web session with the operate scope.",
  );
  const notImplemented = failed("Endpoint not implemented on this station.");

  const rows: ReadonlyArray<{ name: string; status: number | null; payload: unknown; expected: (action: string) => unknown }> = [
    { name: "unsent without a status", status: null, payload: { error: "no web session", sent: false }, expected: failed("no web session") },
    { name: "unsent 503", status: 503, payload: { error: "not configured", sent: false }, expected: failed("not configured") },
    { name: "no status", status: null, payload: { error: "request failed" }, expected: noAnswer },
    { name: "browser abort", status: null, payload: { error: "signal is aborted without reason" }, expected: unsure(timeLimitReason(150_000)) },
    { name: "200 not-found", status: 200, payload: { code: "OK", result: { outcome: "not-found" } }, expected: unsure("No record of the attempt was found.") },
    { name: "200 other code, completed outcome", status: 200, payload: { code: "CONFLICT", result: { outcome: "stopped" } }, expected: unreadable },
    { name: "200 without a body", status: 200, payload: null, expected: unreadable },
    { name: "200 unreadable", status: 200, payload: { error: "bad answer" }, expected: unsure("bad answer") },
    { name: "200 BUSY", status: 200, payload: { code: "BUSY" }, expected: unreadable },
    { name: "429", status: 429, payload: { code: "BUSY", result: { reason: "full" } }, expected: failed("Busy: full") },
    { name: "500 BUSY", status: 500, payload: { code: "BUSY", result: { reason: "full" } }, expected: failed("Busy: full") },
    { name: "501", status: 501, payload: {}, expected: notImplemented },
    { name: "500 NOT_IMPLEMENTED", status: 500, payload: { code: "NOT_IMPLEMENTED" }, expected: notImplemented },
    { name: "401", status: 401, payload: { error: "no" }, expected: session },
    { name: "403", status: 403, payload: { error: "no" }, expected: session },
    { name: "422", status: 422, payload: { error: "nope" }, expected: () => ({ status: "refused", reason: "nope" }) },
    { name: "500 bare", status: 500, payload: null, expected: answered(500) },
    { name: "502 with a reason", status: 502, payload: { error: "request failed" }, expected: unsure("request failed") },
    { name: "500 CONFLICT", status: 500, payload: { code: "CONFLICT" }, expected: answered(500) },
    { name: "500 success body", status: 500, payload: { code: "OK", result: { outcome: "stopped" } }, expected: answered(500) },
    { name: "503 bare", status: 503, payload: null, expected: unsure("the API boundary could not reach its store") },
  ];

  it.each(rows)("classifies $name for every operation", ({ status, payload, expected }) => {
    for (const op of ATTEMPT_ACTION_OPS) {
      expect(parseActionResponse(op, status, payload)).toEqual(
        expected(ACTION_SPECS[op].label.toLowerCase()),
      );
    }
  });

  it("trusts only an own sent property that is exactly false", () => {
    for (const payload of [
      { error: "e", sent: "false" },
      { error: "e", sent: 0 },
      { error: "e", sent: null },
      Object.assign(Object.create({ sent: false }) as object, { error: "e" }),
    ]) {
      expect(parseActionResponse("stop", 500, payload)).toEqual({ status: "unknown", reason: "e" });
    }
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
  const unsureText = "No answer arrived; the action may have been carried out or may still be going on.";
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
    for (const status of [409, 429, 501]) {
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
      reason: timeLimitReason(150_000),
      noAnswer: true,
    });
  });

  it("classifies a fetch rejection as unknown", async () => {
    const outcome = await requestAttemptAcceptance(input, () => {
      throw new Error("fetch failed");
    });
    expect(outcome).toEqual({ ok: false, kind: "unknown", reason: unsureText, noAnswer: true });
  });

  it("classifies a transport failure without a status as unknown", async () => {
    const { send } = sendResponding({
      ok: false,
      status: null,
      error: "fetch failed (ENOTFOUND)",
    });
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome).toEqual({
      ok: false,
      kind: "unknown",
      reason: unsureText,
      noAnswer: true,
    });
  });

  it("reads malformed JSON and odd bodies as unknown", async () => {
    for (const body of [null, "nope", 42, [], { code: "OK" }, { code: "OK", result: { outcome: "???" } }]) {
      const { send } = sendResponding({ ok: true, status: 200, body });
      const outcome = await requestAttemptAcceptance(input, send);
      expect(outcome).toEqual({
        ok: false,
        kind: "unknown",
        reason: "The acceptance answer was unreadable.",
      });
    }
  });

  const unreadableText = "The acceptance answer was unreadable.";
  const answeredText = (status: number) =>
    `The API answered ${status}; the action may have been carried out.`;
  const notAnswered = (status: number) => `The API answered ${status} for the acceptance request.`;

  const rows: ReadonlyArray<{ name: string; status: number | null; body?: unknown; error?: string; sent?: false; kind: string; reason: string }> = [
    { name: "no stored session", status: null, error: "no web session", sent: false, kind: "http-error", reason: "no web session" },
    { name: "unsent 503", status: 503, body: { error: "not configured", sent: false }, kind: "http-error", reason: "not configured" },
    { name: "no status", status: null, error: "request failed", kind: "unknown", reason: unsureText },
    { name: "browser abort", status: null, error: "signal is aborted without reason", kind: "timeout", reason: timeLimitReason(150_000) },
    { name: "429 without a code", status: 429, body: { error: "slow down" }, kind: "http-error", reason: "slow down" },
    { name: "200 other code, accepted outcome", status: 200, body: { code: "CONFLICT", result: { outcome: "accepted", candidateHeadSha: "abc123", receiptId: "r" } }, kind: "unknown", reason: unreadableText },
    { name: "result unknown on 409", status: 409, body: { code: "CONFLICT", result: { outcome: "unknown", reason: "no store" } }, kind: "unknown", reason: "no store" },
    { name: "result unknown on 200", status: 200, body: { code: "OK", result: { outcome: "unknown", reason: "unsure" } }, kind: "unknown", reason: "unsure" },
    { name: "result refused on 200", status: 200, body: { code: "OK", result: { outcome: "refused", reason: "not now" } }, kind: "http-error", reason: "not now" },
    { name: "result refused on 500", status: 500, body: { code: "OK", result: { outcome: "refused", reason: "not now" } }, kind: "http-error", reason: "not now" },
    { name: "200 without a body", status: 200, body: null, kind: "unknown", reason: unreadableText },
    { name: "200 unreadable", status: 200, body: { error: "bad answer" }, kind: "unknown", reason: "bad answer" },
    { name: "200 BUSY", status: 200, body: { code: "BUSY" }, kind: "unknown", reason: unreadableText },
    { name: "429", status: 429, body: { code: "BUSY", result: { reason: "full" } }, kind: "http-error", reason: "full" },
    { name: "500 BUSY", status: 500, body: { code: "BUSY", result: { reason: "full" } }, kind: "http-error", reason: "full" },
    { name: "500 success body", status: 500, body: { code: "OK", result: { outcome: "accepted" } }, kind: "unknown", reason: answeredText(500) },
    { name: "501", status: 501, body: {}, kind: "http-error", reason: notAnswered(501) },
    { name: "500 NOT_IMPLEMENTED", status: 500, body: { code: "NOT_IMPLEMENTED" }, kind: "http-error", reason: notAnswered(500) },
    { name: "401", status: 401, body: { error: "no" }, kind: "http-error", reason: "no" },
    { name: "409", status: 409, body: { code: "CONFLICT" }, kind: "http-error", reason: notAnswered(409) },
    { name: "500 bare", status: 500, body: null, error: "the write proxy answered 500", kind: "unknown", reason: "the write proxy answered 500" },
    { name: "502 with a reason", status: 502, body: { error: "request failed" }, kind: "unknown", reason: "request failed" },
    { name: "503 bare", status: 503, body: {}, kind: "unknown", reason: answeredText(503) },
  ];

  it.each(rows)("classifies $name", async ({ status, body, error, sent, kind, reason }) => {
    const ok = status !== null && status >= 200 && status < 300;
    const { send } = sendResponding(
      ok
        ? { ok: true, status, body }
        : { ok: false, status, body, error: error ?? "refused", ...(sent === false ? { sent } : {}) },
    );
    const outcome = await requestAttemptAcceptance(input, send);
    expect(outcome).toMatchObject({ ok: false, kind, reason });
  });
});

afterEach(() => vi.useRealTimers());

const HEAD = "Stop started from this tab";
const LONG_REST =
  "This page waits up to 150 seconds. You can open other pages of this app; the answer is shown here when you return. A reload or a closed tab loses the answer, not the action.";

describe("running line", () => {
  it("describes the dimmed buttons by what they wait for", () => {
    expect(waitingReason("stop")).toBe("Other actions on this attempt wait until the answer arrives.");
    for (const write of ["reconcile", "collect", "acceptance"]) {
      expect(waitingReason(write)).toBe(
        "Other actions on this attempt, except Stop, wait until the answer arrives.",
      );
    }
  });

  it("tells who confirms a stop about the action that is still waiting", () => {
    expect(stopBesideText("Reconcile")).toBe(
      "Reconcile is still waiting for its answer: this stop does not cancel it, and the API may refuse the stop while it runs.",
    );
  });

  it("writes seconds below a minute, then minutes and seconds", () => {
    const texts = [-5, 0, 999, 59_999, 60_000, 7_200_000].map(elapsedText);
    expect(texts).toEqual(["0 s", "0 s", "0 s", "59 s", "1 min 0 s", "120 min 0 s"]);
  });

  it("takes the elapsed time from the clock, so a jump of two hours shows at once", () => {
    expect(runningLine("Stop", 1_000, 7_204_000, 10_000)).toBe(`${HEAD} 120 min 3 s ago. Waiting for the answer.`);
  });

  it("says no answer yet after 10 s only for a limit longer than that", () => {
    expect(runningLine("Stop", 0, 9_999, 150_000)).toBe(`${HEAD} 9 s ago. Waiting for the answer.`);
    expect(runningLine("Stop", 0, 10_000, 150_000)).toBe(`${HEAD} 10 s ago, no answer yet. ${LONG_REST}`);
    for (const limit of [5_000, 10_000]) {
      expect(runningLine("Stop", 0, 60_000, limit)).not.toContain("no answer yet");
      expect(isSlow(0, 60_000, limit)).toBe(false);
    }
  });
});

function fakePage() {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const show = (state: "visible" | "hidden") => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  return { page: page as unknown as Document, show };
}

describe("ticking", () => {
  it("ticks each second while visible, not while hidden, and leaves no timer behind", () => {
    vi.useFakeTimers();
    const { page, show } = fakePage();
    const tick = vi.fn();
    const stop = startTicking(tick, page);
    vi.advanceTimersByTime(2_000);
    expect(tick).toHaveBeenCalledTimes(3);
    show("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(tick).toHaveBeenCalledTimes(3);
    show("visible");
    show("visible");
    expect(tick).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    show("visible");
    expect(tick).toHaveBeenCalledTimes(5);
  });
});

describe("second click of a double click", () => {
  const mouse = (type: string, detail: number) =>
    Object.assign(new Event(type, { cancelable: true }), { detail });
  /** Sends the events and says which were kept from the page. */
  function send(target: EventTarget, events: readonly [string, number][]) {
    return events.map(([type, detail]) => {
      const event = mouse(type, detail);
      target.dispatchEvent(event);
      return event.defaultPrevented;
    });
  }

  it("keeps every repeated mousedown and click from the page until the time is up", () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    ignoreSecondClick(target);
    const click = mouse("click", 2);
    const stopped = vi.spyOn(click, "stopPropagation");
    expect(send(target, [["mousedown", 2]])).toEqual([true]);
    target.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(send(target, [["mousedown", 3], ["click", 3], ["mousedown", 4], ["click", 4]])).toEqual([true, true, true, true]);
    vi.advanceTimersByTime(1_000);
    expect(send(target, [["mousedown", 5], ["click", 5]])).toEqual([false, false]);
  });

  it("is gone after a separate click or in time, when no second click comes", () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    ignoreSecondClick(target);
    const later: [string, number][] = [["mousedown", 1], ["click", 1], ["mousedown", 2], ["click", 2]];
    expect(send(target, later)).toEqual([false, false, false, false]);
    ignoreSecondClick(target);
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(send(target, [["mousedown", 2], ["click", 2]])).toEqual([false, false]);
  });
});

describe("the limit of an acceptance", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is the one its text names", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("sessionStorage", { getItem: () => "web-session", removeItem: () => {} });
    vi.stubGlobal("fetch", (_input: unknown, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    let settled: unknown = null;
    const input = { attemptId: "a1", candidateHeadSha: "abc123", reviewerModel: "m" };
    void requestAttemptAcceptance(input).then((outcome) => (settled = outcome));
    await vi.advanceTimersByTimeAsync(149_999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toMatchObject({ kind: "timeout", reason: timeLimitReason(150_000), noAnswer: true });
  });
});
