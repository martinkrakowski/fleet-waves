/**
 * Unit tests for the pure watch mapping (`map-watch.ts`).
 *
 * Every payload below is untrusted: the parser reads it through descriptor
 * snapshots only, refuses a shape it cannot read, and never turns an unknown
 * answer into an `ok`. Nothing here reaches the network.
 */

import { describe, expect, it } from "vitest";
import {
  LANE_RUN_ID_PATTERN,
  WATCH_MAX_BATCH_LINES,
  WATCH_MAX_LINE_CHARS,
  WATCH_MAX_LINES,
  WATCH_MAX_REASON_CHARS,
  appendRetainedWatchLines,
  formatPlainWatchText,
  isBoundedWatchReason,
  parseWatchEnvelope,
} from "./map-watch";

/** A run id the local pattern accepts: `run-` + one digit + 25 ULID characters. */
const RUN_ID = `run-01JB${"0".repeat(22)}`;

/** A well-formed `ok` answer with the given lines. */
function okEnvelope(lines: readonly string[] = ["first"]): unknown {
  return {
    operationId: "operation-1",
    code: "OK",
    result: {
      outcome: "ok",
      exitCode: 0,
      lines,
      nextCursor: 12,
      eof: false,
      redactedCount: 0,
    },
  };
}

describe("LANE_RUN_ID_PATTERN", () => {
  it("accepts a run id and refuses a forged one", () => {
    expect(RUN_ID).toMatch(LANE_RUN_ID_PATTERN);
    expect(RUN_ID.length).toBe(30);
    expect("run-01JB0000000000000000000000").toMatch(LANE_RUN_ID_PATTERN);
    for (const forged of [
      "run-",
      "run-81JB0000000000000000000000",
      "run-01JB0000000000000000000000I",
      "run-01JB000000000000000000000",
      "RUN-01JB0000000000000000000000",
      "run-01JB000000000000000000000U",
    ]) {
      expect(forged).not.toMatch(LANE_RUN_ID_PATTERN);
    }
  });
});

describe("parseWatchEnvelope", () => {
  it("parses ok, cursor-expired, not-found, unavailable, budget-exhausted, and refused envelopes", () => {
    expect(parseWatchEnvelope(okEnvelope(["first", "second"]))).toEqual({
      outcome: "ok",
      lines: ["first", "second"],
      nextCursor: 12,
      eof: false,
      redactedCount: 0,
    });

    // The exit code is part of the typed result: `ok` is zero and every
    // failed outcome is one.
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          exitCode: 1,
          lines: [],
          nextCursor: 0,
          eof: false,
          redactedCount: 0,
        },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "not-found", exitCode: 0 },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "cursor-expired", exitCode: 0, earliestCursor: 3 },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "unavailable", exitCode: 0, reason: "timeout" },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "budget-exhausted", exitCode: 0 },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "refused", exitCode: 0, reasonCode: "invalid-cursor" },
      }),
    ).toBeNull();

    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "cursor-expired", exitCode: 1, earliestCursor: 3 },
      }),
    ).toEqual({ outcome: "cursor-expired", earliestCursor: 3 });

    expect(
      parseWatchEnvelope({ code: "NOT_FOUND", result: null }),
    ).toEqual({ outcome: "not-found" });

    expect(
      parseWatchEnvelope({
        code: "STORE_UNAVAILABLE",
        result: { outcome: "unavailable", exitCode: 1, reason: "unreadable" },
      }),
    ).toEqual({ outcome: "unavailable", reason: "unreadable" });

    expect(
      parseWatchEnvelope({ code: "RATE_LIMITED", result: null }),
    ).toEqual({ outcome: "budget-exhausted" });

    expect(
      parseWatchEnvelope({
        code: "INVALID_REQUEST",
        result: { outcome: "refused", exitCode: 1, reasonCode: "invalid-cursor" },
      }),
    ).toEqual({ outcome: "refused", reason: "invalid-cursor" });

    // The same outcomes are readable from an `OK` code.
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "not-found", exitCode: 1 },
      }),
    ).toEqual({ outcome: "not-found" });
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "budget-exhausted", exitCode: 1 },
      }),
    ).toEqual({ outcome: "budget-exhausted" });
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "unavailable", exitCode: 1, reason: "timeout" },
      }),
    ).toEqual({ outcome: "unavailable", reason: "timeout" });
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: { outcome: "refused", exitCode: 1, reasonCode: "invalid-run-id" },
      }),
    ).toEqual({ outcome: "refused", reason: "invalid-run-id" });

    // An unknown code is not an answer the panel may trust.
    expect(parseWatchEnvelope({ code: "TEAPOT", result: null })).toBeNull();
    // An unknown outcome inside an `OK` code is refused too.
    expect(
      parseWatchEnvelope({ code: "OK", result: { outcome: "listed", exitCode: 0 } }),
    ).toBeNull();
  });

  it("refuses a reason or reasonCode over the length cap", () => {
    const overlong = "x".repeat(WATCH_MAX_REASON_CHARS + 1);

    expect(WATCH_MAX_REASON_CHARS).toBe(128);
    expect(isBoundedWatchReason(overlong)).toBe(false);
    expect(isBoundedWatchReason("x".repeat(WATCH_MAX_REASON_CHARS))).toBe(true);
    expect(
      parseWatchEnvelope({
        code: "UNAVAILABLE",
        result: { outcome: "unavailable", exitCode: 1, reason: overlong },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "INVALID_REQUEST",
        result: { outcome: "refused", exitCode: 1, reasonCode: overlong },
      }),
    ).toBeNull();
  });

  it("refuses a reason or reasonCode that the api route does not emit", () => {
    expect(
      parseWatchEnvelope({
        code: "UNAVAILABLE",
        result: { outcome: "unavailable", exitCode: 1, reason: "unknown-reason" },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "INVALID_REQUEST",
        result: { outcome: "refused", exitCode: 1, reasonCode: "unknown-code" },
      }),
    ).toBeNull();
  });

  it("refuses an error code whose result is not the typed result of that outcome", () => {
    const refused = (code: string, result: unknown) => parseWatchEnvelope({ code, result });
    // An unknown outcome behind an error code is not read as that code's outcome.
    expect(refused("STORE_UNAVAILABLE", { outcome: "unknown" })).toBeNull();
    expect(refused("UNAVAILABLE", { outcome: "unknown", exitCode: 1, reason: "timeout" })).toBeNull();
    // A result with no outcome is no typed result.
    expect(refused("STORE_UNAVAILABLE", { reason: "unreadable" })).toBeNull();
    expect(refused("INVALID_REQUEST", { reasonCode: "invalid-cursor" })).toBeNull();
    expect(refused("STORE_UNAVAILABLE", { exitCode: 1, lines: 5 })).toBeNull();
    // A result of another outcome, or with another exit code, contradicts the code.
    expect(refused("NOT_FOUND", { outcome: "unavailable", exitCode: 1, reason: "timeout" })).toBeNull();
    expect(refused("NOT_FOUND", { outcome: "not-found", exitCode: 0 })).toBeNull();
    expect(refused("NOT_FOUND", { outcome: "not-found" })).toBeNull();
    expect(
      refused("RATE_LIMITED", {
        outcome: "ok",
        exitCode: 0,
        lines: [],
        nextCursor: 0,
        eof: false,
        redactedCount: 0,
      }),
    ).toBeNull();
    // The required field of the outcome is missing or not text.
    expect(refused("UNAVAILABLE", { outcome: "unavailable", exitCode: 1 })).toBeNull();
    expect(refused("UNAVAILABLE", { outcome: "unavailable", exitCode: 1, reason: 4 })).toBeNull();
    expect(refused("UNAVAILABLE", { outcome: "unavailable", exitCode: 1, reason: "" })).toBeNull();
    expect(refused("INVALID_REQUEST", { outcome: "refused", exitCode: 1 })).toBeNull();
    expect(refused("OK", { outcome: "unavailable", exitCode: 1 })).toBeNull();
    expect(refused("OK", { outcome: "refused", exitCode: 1 })).toBeNull();
    // The matching typed results are read.
    expect(refused("NOT_FOUND", { outcome: "not-found", exitCode: 1 })).toEqual({ outcome: "not-found" });
    expect(refused("RATE_LIMITED", { outcome: "budget-exhausted", exitCode: 1 })).toEqual({
      outcome: "budget-exhausted",
    });
    expect(refused("UNAVAILABLE", null)).toEqual({
      outcome: "unavailable",
      reason: "the api boundary could not read the run stream",
    });
  });

  it("treats a 404 without a typed envelope as unavailable", () => {
    expect(parseWatchEnvelope(null, 404)).toEqual({
      outcome: "unavailable",
      reason: "the api boundary answered 404 without a typed envelope",
    });
    expect(parseWatchEnvelope({ error: "not found" }, 404)).toEqual({
      outcome: "unavailable",
      reason: "the api boundary answered 404 without a typed envelope",
    });
    expect(parseWatchEnvelope(undefined, 404)).toEqual({
      outcome: "unavailable",
      reason: "the api boundary answered 404 without a typed envelope",
    });
    // A typed envelope always wins over the status.
    expect(parseWatchEnvelope(okEnvelope(), 404)).toEqual({
      outcome: "ok",
      lines: ["first"],
      nextCursor: 12,
      eof: false,
      redactedCount: 0,
    });
    // Another status without a typed envelope stays untyped.
    expect(parseWatchEnvelope(null, 502)).toBeNull();
    expect(parseWatchEnvelope(null, null)).toBeNull();
    expect(parseWatchEnvelope(null)).toBeNull();
  });

  it("refuses null, undefined, wrong primitives, sparse arrays, lying length, getters, a Proxy whose reflective trap throws, prototype-polluting keys, and oversized batches", () => {
    for (const value of [
      null,
      undefined,
      1,
      "OK",
      true,
      1n,
      Symbol("watch"),
      [],
      () => 1,
    ]) {
      expect(parseWatchEnvelope(value)).toBeNull();
    }

    // A record whose keys are not the envelope's own.
    expect(parseWatchEnvelope({ code: 1, result: null })).toBeNull();
    expect(parseWatchEnvelope({ result: null })).toBeNull();
    expect(parseWatchEnvelope({ code: "OK" })).toBeNull();

    // A sparse `lines` array and one that lies about its length.
    const sparse: unknown[] = ["first", "second"];
    delete sparse[0];
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          lines: sparse,
          nextCursor: 1,
          eof: false,
          redactedCount: 0,
        },
      }),
    ).toBeNull();
    const lying: unknown[] = ["first"];
    lying.length = 3;
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          lines: lying,
          nextCursor: 1,
          eof: false,
          redactedCount: 0,
        },
      }),
    ).toBeNull();

    // A non-string line is not a line.
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          lines: ["first", 2],
          nextCursor: 1,
          eof: false,
          redactedCount: 0,
        },
      }),
    ).toBeNull();

    // A getter is refused without being invoked.
    let calls = 0;
    const withGetter = {
      code: "OK",
      get result(): unknown {
        calls += 1;
        return null;
      },
    };
    expect(parseWatchEnvelope(withGetter)).toBeNull();
    expect(calls).toBe(0);

    // A Proxy whose reflective trap throws is refused.
    const throwing = new Proxy(
      { code: "OK", result: null },
      {
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    expect(parseWatchEnvelope(throwing)).toBeNull();

    // A failed result snapshot is not a missing result. A malformed result
    // under an error code refuses the whole envelope.
    const throwingResult = new Proxy(
      { outcome: "not-found", exitCode: 1 },
      {
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    expect(
      parseWatchEnvelope({ code: "NOT_FOUND", result: throwingResult }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({ code: "STORE_UNAVAILABLE", result: "unreadable" }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({ code: "NOT_FOUND", result: ["not", "a", "result"] }),
    ).toBeNull();

    // A non-`OK` code still validates the result's `outcome`: an unknown or a
    // mismatched outcome refuses the whole envelope instead of mapping the code.
    expect(
      parseWatchEnvelope({ code: "STORE_UNAVAILABLE", result: { outcome: "unknown" } }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({ code: "NOT_FOUND", result: { outcome: "unknown" } }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "NOT_FOUND",
        result: { outcome: "unavailable", exitCode: 1 },
      }),
    ).toBeNull();
    expect(
      parseWatchEnvelope({
        code: "RATE_LIMITED",
        result: { outcome: "ok", exitCode: 0 },
      }),
    ).toBeNull();

    // A result whose `outcome` matches the code is read, with its reason fields.
    expect(
      parseWatchEnvelope({
        code: "STORE_UNAVAILABLE",
        result: { outcome: "unavailable", exitCode: 1, reason: "timeout" },
      }),
    ).toEqual({ outcome: "unavailable", reason: "timeout" });
    expect(
      parseWatchEnvelope({
        code: "CURSOR_EXPIRED",
        result: { outcome: "cursor-expired", exitCode: 1, earliestCursor: 3 },
      }),
    ).toEqual({ outcome: "cursor-expired", earliestCursor: 3 });

    // Prototype-polluting keys are refused wherever they sit.
    for (const polluted of [
      JSON.parse('{"__proto__":{"outcome":"ok"},"code":"OK","result":null}'),
      JSON.parse('{"code":"OK","result":{"__proto__":{"outcome":"ok"}}}'),
      JSON.parse('{"code":"OK","result":{"constructor":1}}'),
      JSON.parse('{"code":"OK","result":{"prototype":1}}'),
    ]) {
      expect(parseWatchEnvelope(polluted)).toBeNull();
    }

    // A batch above the bound is refused; the bound itself is read.
    expect(
      parseWatchEnvelope(okEnvelope(new Array(WATCH_MAX_BATCH_LINES + 1).fill("line"))),
    ).toBeNull();
    expect(
      parseWatchEnvelope(okEnvelope(new Array(WATCH_MAX_BATCH_LINES).fill("line"))),
    ).not.toBeNull();

    // A cursor that is not a non-negative safe integer refuses the envelope.
    for (const nextCursor of [-1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        parseWatchEnvelope({
          code: "OK",
          result: {
            outcome: "ok",
            lines: [],
            nextCursor,
            eof: false,
            redactedCount: 0,
          },
        }),
      ).toBeNull();
    }
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          lines: [],
          nextCursor: Number.MAX_SAFE_INTEGER + 2,
          eof: false,
          redactedCount: 0,
        },
      }),
    ).toBeNull();
    for (const redactedCount of [-1, -0, 1.5, Number.NaN]) {
      expect(
        parseWatchEnvelope({
          code: "OK",
          result: {
            outcome: "ok",
            lines: [],
            nextCursor: 0,
            eof: false,
            redactedCount,
          },
        }),
      ).toBeNull();
    }
    // `eof` must be a boolean.
    expect(
      parseWatchEnvelope({
        code: "OK",
        result: {
          outcome: "ok",
          lines: [],
          nextCursor: 0,
          eof: "yes",
          redactedCount: 0,
        },
      }),
    ).toBeNull();
  });

  it("bounds the retained lines of one batch", () => {
    const long = "x".repeat(WATCH_MAX_LINE_CHARS + 64);
    const parsed = parseWatchEnvelope(okEnvelope([long]));
    expect(parsed?.outcome).toBe("ok");
    expect(parsed?.outcome === "ok" ? parsed.lines[0]?.length : null).toBe(
      WATCH_MAX_LINE_CHARS,
    );
  });
});

describe("appendRetainedWatchLines", () => {
  it("bounds retained watch lines and joins them as plain text", () => {
    expect(appendRetainedWatchLines([], ["a", "b"])).toEqual(["a", "b"]);
    expect(appendRetainedWatchLines(["a"], ["b"])).toEqual(["a", "b"]);

    // The oldest lines are dropped first.
    expect(appendRetainedWatchLines(["a", "b"], ["c"], 2)).toEqual(["b", "c"]);
    expect(appendRetainedWatchLines(["a", "b"], ["c"])).toEqual(["a", "b", "c"]);

    // The retained window never grows past its bound.
    const many = new Array(WATCH_MAX_LINES).fill("line");
    const retained = appendRetainedWatchLines([], many);
    expect(retained.length).toBe(WATCH_MAX_LINES);
    expect(retained[0]).toBe("line");

    // A batch above its own bound is ignored; the retained state is untouched.
    const oversized = new Array(WATCH_MAX_BATCH_LINES + 1).fill("line");
    expect(appendRetainedWatchLines(["kept"], oversized)).toEqual(["kept"]);

    // The oldest lines are dropped once the window is full.
    const shifted = appendRetainedWatchLines(["oldest"], many);
    expect(shifted.length).toBe(WATCH_MAX_LINES);
    expect(shifted[0]).toBe("line");

    // `maxLines` is clamped into 1..WATCH_MAX_LINES.
    expect(appendRetainedWatchLines([], ["a", "b"], 0)).toEqual(["b"]);
    expect(appendRetainedWatchLines([], ["a", "b"], -5)).toEqual(["b"]);
    expect(appendRetainedWatchLines([], ["a"], WATCH_MAX_LINES + 100)).toEqual(["a"]);

    // Every line is capped.
    const capped = appendRetainedWatchLines([], ["y".repeat(WATCH_MAX_LINE_CHARS + 10)]);
    expect(capped[0]?.length).toBe(WATCH_MAX_LINE_CHARS);

    // An invalid batch is ignored and the retained state is untouched.
    const sparse: unknown[] = ["a"];
    delete sparse[0];
    expect(appendRetainedWatchLines(["kept"], sparse as unknown as string[])).toEqual([
      "kept",
    ]);
    expect(
      appendRetainedWatchLines(["kept"], null as unknown as string[]),
    ).toEqual(["kept"]);
    expect(
      appendRetainedWatchLines(["kept"], [2] as unknown as string[]),
    ).toEqual(["kept"]);

    // The plain text join keeps the lines as they are.
    expect(formatPlainWatchText(["a", "b"])).toBe("a\nb");
    expect(formatPlainWatchText([])).toBe("");
    expect(formatPlainWatchText(["<b>x</b>"])).toBe("<b>x</b>");
    expect(
      formatPlainWatchText([1] as unknown as string[]),
    ).toBe("");
  });
});
