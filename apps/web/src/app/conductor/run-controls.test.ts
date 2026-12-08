import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/web-session", () => ({ postWriteOperation: vi.fn() }));

import { postWriteOperation } from "../../lib/web-session";
import {
  RUN_CONTROL_TIMEOUT_MS,
  submitConductorHalt,
  submitRunStop,
  type RunControlOutcome,
} from "./run-controls";

const post = vi.mocked(postWriteOperation);

const UNEXPECTED: RunControlOutcome = {
  status: "unavailable",
  reason: "unexpected response shape",
};

function answer(body: unknown): void {
  post.mockResolvedValueOnce({ ok: true, status: 200, body });
}

function refuse(status: number, body: unknown, error = "refused by proxy"): void {
  post.mockResolvedValueOnce({ ok: false, status, error, body });
}

function hostile(): Record<string, unknown> {
  return Object.defineProperty({}, "code", {
    get() {
      throw new Error("boom");
    },
  });
}

const HALT_OK = {
  code: "OK",
  result: { outcome: "halted", halted: true, changedAtIso: "2026-12-08T00:00:00.000Z" },
};

beforeEach(() => {
  post.mockReset();
});

describe("submitConductorHalt", () => {
  it("posts the conductorHalt operation and returns the outcome", async () => {
    answer(HALT_OK);
    await expect(submitConductorHalt()).resolves.toEqual({ status: "ok", outcome: "halted" });
    expect(post).toHaveBeenCalledWith({
      operationId: "conductorHalt",
      payload: {},
      timeoutMs: RUN_CONTROL_TIMEOUT_MS,
    });
  });

  it("sends the reason when provided and honours a caller timeout", async () => {
    answer(HALT_OK);
    await submitConductorHalt("maintenance", { timeoutMs: 250 });
    expect(post).toHaveBeenCalledWith({
      operationId: "conductorHalt",
      payload: { reason: "maintenance" },
      timeoutMs: 250,
    });
  });

  it("refuses OK halt envelope when halted is not true or outcome is empty", async () => {
    const results = [
      { outcome: "halted", halted: false },
      { outcome: "halted", halted: "true" },
      { outcome: "halted" },
      { outcome: "", halted: true },
      { halted: true },
      { outcome: 3, halted: true },
    ];
    for (const result of results) {
      answer({ code: "OK", result });
      await expect(submitConductorHalt()).resolves.toEqual(UNEXPECTED);
    }
    answer({ code: "OK" });
    await expect(submitConductorHalt()).resolves.toEqual(UNEXPECTED);
  });

  it("maps BUSY responses to busy", async () => {
    refuse(409, { code: "BUSY", result: { reason: "busy-global" } });
    await expect(submitConductorHalt()).resolves.toEqual({ status: "busy", reason: "busy-global" });
    refuse(409, { code: "BUSY" });
    await expect(submitConductorHalt()).resolves.toEqual({ status: "busy", reason: "busy" });
  });

  it("maps INVALID_REQUEST and CONFLICT to refused with verbatim reason", async () => {
    refuse(400, { code: "INVALID_REQUEST", result: { reason: "invalid-request" } });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "refused",
      reason: "invalid-request",
    });
    refuse(409, { code: "CONFLICT", result: { reason: "Already Halted!" } });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "refused",
      reason: "Already Halted!",
    });
    refuse(409, { code: "CONFLICT", result: { reason: "" } });
    await expect(submitConductorHalt()).resolves.toEqual({ status: "refused", reason: "refused" });
  });

  it("maps STORE_UNAVAILABLE and NOT_IMPLEMENTED to unavailable", async () => {
    refuse(503, {
      code: "STORE_UNAVAILABLE",
      result: { outcome: "unknown", reason: "halt-store-unavailable" },
    });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "halt-store-unavailable",
    });
    refuse(501, { code: "NOT_IMPLEMENTED" });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "NOT_IMPLEMENTED",
    });
    refuse(500, { code: "SURPRISE", result: { error: "odd" } });
    await expect(submitConductorHalt()).resolves.toEqual({ status: "unavailable", reason: "odd" });
    refuse(404, { code: "NOT_FOUND" });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "NOT_FOUND",
    });
  });

  it("returns unavailable on transport or timeout failure", async () => {
    post.mockResolvedValueOnce({ ok: false, status: null, error: "the request timed out after 5000ms" });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "the request timed out after 5000ms",
    });
    post.mockResolvedValueOnce({ ok: false, status: null, error: "no web session is stored in this tab" });
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "no web session is stored in this tab",
    });
  });

  it("returns unavailable on malformed envelopes and throwing getters", async () => {
    for (const body of [null, undefined, "text", 7, true, [], [HALT_OK], {}, { code: 3 }, hostile()]) {
      answer(body);
      await expect(submitConductorHalt()).resolves.toEqual(UNEXPECTED);
    }
    answer({
      code: "OK",
      get result() {
        throw new Error("boom");
      },
    });
    await expect(submitConductorHalt()).resolves.toEqual(UNEXPECTED);
    refuse(500, hostile(), "the write proxy answered 500");
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "the write proxy answered 500",
    });
    refuse(500, null, "the write proxy answered 500");
    await expect(submitConductorHalt()).resolves.toEqual({
      status: "unavailable",
      reason: "the write proxy answered 500",
    });
  });
});

describe("submitRunStop", () => {
  it("posts runStop with exactly mode and expectedRevision", async () => {
    answer({ code: "OK", result: { outcome: "stop-recorded", runId: "run-1", mode: "graceful", key: "k1" } });
    await expect(submitRunStop("run-1", "graceful", 4)).resolves.toEqual({
      status: "ok",
      outcome: "stop-recorded",
    });
    expect(post).toHaveBeenCalledWith({
      operationId: "runStop",
      params: { runId: "run-1" },
      payload: { mode: "graceful", expectedRevision: 4 },
      timeoutMs: RUN_CONTROL_TIMEOUT_MS,
    });
  });

  it("honours a caller timeout", async () => {
    answer({ code: "OK", result: { outcome: "stop-recorded", runId: "run-1", mode: "force", key: "k1" } });
    await submitRunStop("run-1", "force", 0, { timeoutMs: 100 });
    expect(post.mock.calls[0]?.[0].timeoutMs).toBe(100);
  });

  it("accepts already-requested with the same mode", async () => {
    answer({ code: "OK", result: { outcome: "already-requested", runId: "run-1", mode: "force" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "already-requested",
      runId: "run-1",
      mode: "force",
    });
  });

  it("accepts already-requested force when graceful was requested", async () => {
    answer({ code: "OK", result: { outcome: "already-requested", runId: "run-1", mode: "force" } });
    await expect(submitRunStop("run-1", "graceful", 1)).resolves.toEqual({
      status: "already-requested",
      runId: "run-1",
      mode: "force",
    });
  });

  it("refuses OK stop envelope with unexpected outcome, mismatched runId, or mismatched mode", async () => {
    const results: unknown[] = [
      { outcome: "accepted", runId: "run-1", mode: "force" },
      { outcome: "", runId: "run-1", mode: "force" },
      { runId: "run-1", mode: "force" },
      { outcome: 5, runId: "run-1", mode: "force" },
      { outcome: "stop-recorded", runId: "run-2", mode: "force" },
      { outcome: "stop-recorded", runId: "run-1", mode: "graceful" },
      { outcome: "stop-recorded", runId: "run-1" },
      { outcome: "already-requested", runId: "run-2", mode: "force" },
      { outcome: "already-requested", runId: "run-1", mode: "graceful" },
      { outcome: "already-requested", runId: "run-1", mode: "other" },
      { outcome: "not-found", runId: "run-1" },
      null,
    ];
    for (const result of results) {
      answer({ code: "OK", result });
      await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual(UNEXPECTED);
    }
    answer({ code: "OK", result: { outcome: "already-requested", runId: "run-1", mode: "graceful" } });
    await expect(submitRunStop("run-1", "graceful", 1)).resolves.toEqual({
      status: "already-requested",
      runId: "run-1",
      mode: "graceful",
    });
    answer({ code: "OK", result: { outcome: "already-requested", runId: "run-1", mode: "graceful" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual(UNEXPECTED);
  });

  it("maps BUSY responses to busy", async () => {
    refuse(429, { code: "BUSY", result: { reason: "busy-global" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "busy",
      reason: "busy-global",
    });
    refuse(409, { code: "BUSY", result: { reason: "" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "busy",
      reason: "busy",
    });
  });

  it("maps NOT_FOUND responses to not-found", async () => {
    refuse(404, { code: "NOT_FOUND", result: { outcome: "not-found", runId: "run-1" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "not-found",
      runId: "run-1",
    });
  });

  it("maps INVALID_REQUEST and CONFLICT to refused with verbatim reason", async () => {
    refuse(400, { code: "INVALID_REQUEST", result: { outcome: "refused", reason: "invalid-request" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "refused",
      reason: "invalid-request",
    });
    refuse(409, { code: "CONFLICT", result: { outcome: "refused", reason: "stale-revision" } });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "refused",
      reason: "stale-revision",
    });
    refuse(409, { code: "CONFLICT" });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "refused",
      reason: "refused",
    });
  });

  it("maps STORE_UNAVAILABLE and NOT_IMPLEMENTED to unavailable", async () => {
    refuse(503, {
      code: "STORE_UNAVAILABLE",
      result: { outcome: "unknown", reason: "run-store-unavailable" },
    });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "unavailable",
      reason: "run-store-unavailable",
    });
    refuse(501, { code: "NOT_IMPLEMENTED" });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "unavailable",
      reason: "NOT_IMPLEMENTED",
    });
    refuse(502, { code: "WHO_KNOWS" });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "unavailable",
      reason: "WHO_KNOWS",
    });
  });

  it("returns unavailable on transport or timeout failure", async () => {
    post.mockResolvedValueOnce({ ok: false, status: null, error: "the request timed out after 5000ms" });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual({
      status: "unavailable",
      reason: "the request timed out after 5000ms",
    });
  });

  it("returns unavailable on malformed envelopes and throwing getters", async () => {
    const stop = { outcome: "stop-recorded", runId: "run-1", mode: "force" };
    for (const body of [null, "x", 1, [], [{ code: "OK", result: stop }], {}, hostile()]) {
      answer(body);
      await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual(UNEXPECTED);
    }
    answer({
      code: "OK",
      result: Object.defineProperty({ runId: "run-1", mode: "force" }, "outcome", {
        get() {
          throw new Error("boom");
        },
      }),
    });
    await expect(submitRunStop("run-1", "force", 1)).resolves.toEqual(UNEXPECTED);
  });
});
