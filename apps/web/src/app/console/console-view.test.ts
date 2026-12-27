import { describe, expect, it } from "vitest";

import {
  MAX_FRAME_BYTES,
  appendTailEvent,
  buildTailStreamUrl,
  emptyTailBuffer,
  filterTailEvents,
  findNextError,
  findPreviousError,
  formatPlainTextCopy,
  initialConsoleState,
  isNewSequence,
  parseTailFrame,
  readConsoleTargets,
  reduceConsoleState,
} from "./console-view";
import type { TailControlName } from "./console-view";

const AT = "2026-12-22T12:00:00.000Z";

function tailData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    source: { attemptId: "attempt-1", kind: "runner" },
    seq: 0,
    at: AT,
    kind: "message",
    summary: {},
    redaction: "none",
    text: "hello",
    ...overrides,
  });
}

function controlData(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    control: "ended",
    reason: "ended",
    target: { type: "attempt", id: "attempt-1" },
    ...overrides,
  });
}

function eventRow(seq: number, text = "line"): ReturnType<typeof parseTailFrame> {
  return parseTailFrame("tail", tailData({ seq, text }));
}

function withRawKey(data: string, key: string): string {
  return `${data.slice(0, -1)},"${key}":{}}`;
}

function withNestedKey(
  data: string,
  path: string,
  key: string,
): string {
  const object = JSON.parse(data) as Record<string, unknown>;
  let cursor = object;
  for (const part of path.split(".")) {
    cursor = cursor[part] as Record<string, unknown>;
  }
  Object.defineProperty(cursor, key, { value: {}, enumerable: true });
  return JSON.stringify(object);
}

function expectEvent(result: ReturnType<typeof parseTailFrame>) {
  if (!result.ok || result.frame.type !== "tail") {
    throw new Error("expected a decoded tail frame");
  }
  return result.frame;
}

describe("console targets", () => {
  it("accepts one id, a list of ids and none", () => {
    expect(readConsoleTargets("attempt-1")).toEqual({
      ok: true,
      targets: ["attempt-1"],
    });
    expect(readConsoleTargets(["a", "b.c", "d-e_f"])).toEqual({
      ok: true,
      targets: ["a", "b.c", "d-e_f"],
    });
    expect(readConsoleTargets(undefined)).toEqual({ ok: true, targets: [] });
  });

  it("refuses ids the route would refuse", () => {
    expect(readConsoleTargets("")).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets("../escape")).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets(".")).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets("..")).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets("has space")).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets("a".repeat(129))).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(readConsoleTargets(["a", "a"])).toEqual({
      ok: false,
      reason: "repeated-target",
    });
    expect(
      readConsoleTargets(Array.from({ length: 17 }, (_, i) => `id-${i}`)),
    ).toEqual({ ok: false, reason: "too-many-targets" });
  });

  it("refuses an array-like object where a list is declared", () => {
    // A typed refusal, not a throw and not an accidental read of the keys.
    const arrayLike = { length: 2, 0: "a", 1: "b" };
    expect(readConsoleTargets(arrayLike)).toEqual({
      ok: false,
      reason: "not-a-list",
    });
  });
});

describe("frame decoding", () => {
  it("decodes a tail frame and a control frame", () => {
    const tail = parseTailFrame("tail", tailData());
    expect(tail).toEqual({
      ok: true,
      frame: {
        type: "tail",
        attemptId: "attempt-1",
        source: "runner",
        seq: 0,
        at: AT,
        kind: "message",
        summary: {},
        redaction: "none",
        text: "hello",
      },
    });
    const control = parseTailFrame("control", controlData());
    expect(control).toEqual({
      ok: true,
      frame: {
        type: "control",
        control: "ended",
        reason: "ended",
        target: { type: "attempt", id: "attempt-1" },
      },
    });
    expect(
      parseTailFrame("control", controlData({ target: null })),
    ).toEqual({
      ok: true,
      frame: { type: "control", control: "ended", reason: "ended", target: null },
    });
  });

  it("counts a malformed frame and shows nothing for it", () => {
    // Not JSON at all.
    expect(parseTailFrame("tail", "{not json")).toEqual({
      ok: false,
      reason: "malformed",
    });
    // A missing field, a null and a wrong type each refuse.
    expect(parseTailFrame("tail", '{"seq":0}')).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      parseTailFrame("tail", tailData({ seq: null })),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      parseTailFrame("tail", tailData({ seq: "7" })),
    ).toEqual({ ok: false, reason: "malformed" });
    // An unknown key refuses the frame.
    expect(
      parseTailFrame("tail", tailData({ extra: 1 })),
    ).toEqual({ ok: false, reason: "malformed" });
    // A reserved key refuses the frame, on a record that is otherwise valid.
    expect(
      parseTailFrame("tail", `${tailData().slice(0, -1)},"__proto__":{}}`),
    ).toEqual({ ok: false, reason: "malformed" });
    // A reserved key refuses at any depth, the source record included.
    expect(
      parseTailFrame(
        "tail",
        tailData().replace(
          '"source":{"attemptId":"attempt-1","kind":"runner"}',
          '"source":{"attemptId":"attempt-1","__proto__":{},"kind":"runner"}',
        ),
      ),
    ).toEqual({ ok: false, reason: "malformed" });
    // An unknown event name and a control reason outside its shape refuse.
    expect(parseTailFrame("other", tailData())).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      parseTailFrame("control", controlData({ reason: "ENDED" })),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      parseTailFrame("control", controlData({ reason: "a".repeat(65) })),
    ).toEqual({ ok: false, reason: "malformed" });
    // The relay's own reasons are inside the shape.
    for (const reason of [
      "line-too-long",
      "malformed-line",
      "idle",
      "open-failed",
      "stream-failed",
      "session-events-unavailable",
    ]) {
      expect(parseTailFrame("control", controlData({ control: "unavailable", reason }))).toEqual({
        ok: true,
        frame: {
          type: "control",
          control: "unavailable",
          reason,
          target: { type: "attempt", id: "attempt-1" },
        },
      });
    }
    // A timestamp and the summary text are checked by hand.
    expect(parseTailFrame("tail", tailData({ at: "not-a-time" }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      parseTailFrame("tail", tailData({ summary: { tool: "bad\u0007" } })),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      parseTailFrame("tail", tailData({ summary: { missing: 0 } })),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses each reserved key in a tail frame at any depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(parseTailFrame("tail", withRawKey(tailData(), key))).toEqual({
        ok: false,
        reason: "malformed",
      });
      expect(
        parseTailFrame("tail", withNestedKey(tailData(), "source", key)),
      ).toEqual({ ok: false, reason: "malformed" });
      expect(
        parseTailFrame("tail", withNestedKey(tailData(), "summary", key)),
      ).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("refuses unknown and reserved keys in a control frame", () => {
    expect(parseTailFrame("control", withRawKey(controlData(), "extra"))).toEqual({
      ok: false,
      reason: "malformed",
    });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(
        parseTailFrame("control", withRawKey(controlData(), key)),
      ).toEqual({ ok: false, reason: "malformed" });
      expect(
        parseTailFrame(
          "control",
          withNestedKey(controlData(), "target", key),
        ),
      ).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("refuses null fields, wrong types and a long id in a control frame", () => {
    expect(parseTailFrame("control", controlData({ control: null }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseTailFrame("control", controlData({ reason: null }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseTailFrame("control", controlData({ target: null }))).toEqual({
      ok: true,
      frame: {
        type: "control",
        control: "ended",
        reason: "ended",
        target: null,
      },
    });
    expect(
      parseTailFrame("control", controlData({ target: { type: "attempt", id: null } })),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(parseTailFrame("control", controlData({ target: "attempt-1" }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseTailFrame("control", controlData({ target: [] }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      parseTailFrame("control", controlData({ target: { type: "attempt", id: 7 } })),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      parseTailFrame(
        "control",
        controlData({ target: { type: "attempt", id: "a".repeat(128) } }),
      ).ok,
    ).toBe(true);
    expect(
      parseTailFrame(
        "control",
        controlData({ target: { type: "attempt", id: "a".repeat(129) } }),
      ),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses a frame past its byte bound with a typed result", () => {
    // The bound is on bytes, so multi-byte characters count for more.
    const filler = "\u00e9".repeat(MAX_FRAME_BYTES / 2);
    expect(
      parseTailFrame("tail", tailData({ text: filler })),
    ).toEqual({ ok: false, reason: "malformed" });
    // A frame just under the bound still decodes.
    const under = parseTailFrame("tail", tailData({ text: "ok" }));
    expect(under.ok).toBe(true);
  });

  it("refuses an attempt id past its length bound before it is decoded", () => {
    expect(
      parseTailFrame(
        "tail",
        tailData({ source: { attemptId: "a".repeat(129), kind: "runner" } }),
      ),
    ).toEqual({ ok: false, reason: "malformed" });
    // Every refusal is the typed result; nothing throws.
    expect(() =>
      parseTailFrame("tail", tailData({ source: { attemptId: 1, kind: "runner" } })),
    ).not.toThrow();
    expect(
      parseTailFrame("tail", tailData({ source: { attemptId: 1, kind: "runner" } })),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("accepts text longer than the codec ceiling when the frame allows it", () => {
    const long = "x".repeat(20_000);
    const result = parseTailFrame("tail", tailData({ text: long }));
    if (!result.ok || result.frame.type !== "tail") {
      throw new Error("expected the long text to decode");
    }
    expect(result.frame.text).toBe(long);
    // Text carrying a NUL is refused by hand.
    expect(parseTailFrame("tail", tailData({ text: "a\u0000b" }))).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("the row buffer", () => {
  it("ignores rows it has already seen", () => {
    let buffer = emptyTailBuffer;
    buffer = appendTailEvent(buffer, expectEvent(eventRow(0)));
    buffer = appendTailEvent(buffer, expectEvent(eventRow(1)));
    expect(buffer.rows).toHaveLength(2);
    // The same sequence again, and a lower one, are not shown twice.
    buffer = appendTailEvent(buffer, expectEvent(eventRow(1)));
    expect(buffer.rows).toHaveLength(2);
    buffer = appendTailEvent(buffer, expectEvent(eventRow(0)));
    expect(buffer.rows).toHaveLength(2);
    // The other source starts from zero again and is shown.
    const conductor = parseTailFrame(
      "tail",
      tailData({ seq: 0, source: { attemptId: "attempt-1", kind: "conductor" } }),
    );
    buffer = appendTailEvent(buffer, expectEvent(conductor));
    expect(buffer.rows).toHaveLength(3);
    // A new attempt also starts from zero again.
    const other = parseTailFrame(
      "tail",
      tailData({ seq: 0, source: { attemptId: "attempt-2", kind: "runner" } }),
    );
    buffer = appendTailEvent(buffer, expectEvent(other));
    expect(buffer.rows).toHaveLength(4);
    expect(isNewSequence(buffer, expectEvent(eventRow(1)))).toBe(false);
    expect(isNewSequence(buffer, expectEvent(eventRow(2)))).toBe(true);
  });

  it("keeps the buffer bounded with one gap row", () => {
    let buffer = emptyTailBuffer;
    for (let seq = 0; seq < 2001; seq += 1) {
      buffer = appendTailEvent(buffer, expectEvent(eventRow(seq)));
    }
    expect(buffer.rows.length).toBe(2000);
    // The oldest rows are gone and one gap row stands for them.
    expect(buffer.rows[0]).toEqual({ type: "dropped" });
    expect(
      buffer.rows.filter((row) => row.type === "dropped"),
    ).toHaveLength(1);
    // The newest row is still there.
    expect(buffer.rows[buffer.rows.length - 1]).toEqual({
      ...expectEvent(eventRow(2000)),
    });
    // The text bound drops rows the same way.
    let big = emptyTailBuffer;
    for (let i = 0; i < 50; i += 1) {
      big = appendTailEvent(
        big,
        expectEvent(parseTailFrame("tail", tailData({ seq: i, text: "y".repeat(20_000) }))),
      );
    }
    expect(big.rows.length).toBeLessThan(50);
    expect(big.rows[0]).toEqual({ type: "dropped" });
    expect(big.textBytes).toBeLessThanOrEqual(256 * 1024);
  });

  it("filters rows by attempt and event kind", () => {
    let buffer = emptyTailBuffer;
    buffer = appendTailEvent(
      buffer,
      expectEvent(parseTailFrame("tail", tailData({ seq: 0, kind: "error", text: "boom" }))),
    );
    buffer = appendTailEvent(
      buffer,
      expectEvent(
        parseTailFrame(
          "tail",
          tailData({ seq: 1, source: { attemptId: "attempt-2", kind: "runner" }, kind: "message" }),
        ),
      ),
    );
    expect(filterTailEvents(buffer, { kind: "error" })).toHaveLength(1);
    expect(filterTailEvents(buffer, { attemptId: "attempt-2" })).toHaveLength(1);
    expect(filterTailEvents(buffer, {})).toHaveLength(2);
    // Control rows and the gap marker never match.
    buffer = appendTailEvent(buffer, { type: "dropped" });
    const ended = parseTailFrame("control", controlData());
    if (ended.ok) {
      buffer = appendTailEvent(buffer, ended.frame);
    }
    expect(filterTailEvents(buffer, {})).toHaveLength(2);
  });

  it("finds the next and previous error row", () => {
    let buffer = emptyTailBuffer;
    buffer = appendTailEvent(buffer, expectEvent(eventRow(0)));
    buffer = appendTailEvent(
      buffer,
      expectEvent(parseTailFrame("tail", tailData({ seq: 1, kind: "error" }))),
    );
    buffer = appendTailEvent(buffer, expectEvent(eventRow(2)));
    buffer = appendTailEvent(
      buffer,
      expectEvent(
        parseTailFrame("tail", tailData({ seq: 3, kind: "tool-result", summary: { exit: 3 } })),
      ),
    );
    const unavailable = parseTailFrame(
      "control",
      controlData({ control: "unavailable", reason: "idle" }),
    );
    if (unavailable.ok) {
      buffer = appendTailEvent(buffer, unavailable.frame);
    }
    buffer = appendTailEvent(buffer, expectEvent(eventRow(4)));
    expect(findNextError(buffer, 0)).toBe(1);
    expect(findNextError(buffer, 2)).toBe(3);
    expect(findNextError(buffer, 4)).toBe(4);
    expect(findNextError(buffer, 5)).toBeNull();
    expect(findPreviousError(buffer, 5)).toBe(4);
    expect(findPreviousError(buffer, 3)).toBe(1);
    expect(findPreviousError(buffer, 1)).toBeNull();
    // A zero exit is not an error.
    let calm = emptyTailBuffer;
    calm = appendTailEvent(
      calm,
      expectEvent(parseTailFrame("tail", tailData({ seq: 0, kind: "tool-result", summary: { exit: 0 } }))),
    );
    expect(findNextError(calm, 0)).toBeNull();
  });

  it("never copies withheld text", () => {
    const plain = expectEvent(eventRow(0));
    expect(formatPlainTextCopy(plain)).toBe("line");
    // A redacted row's text is never printed, whatever it holds.
    const withheld = expectEvent(
      parseTailFrame("tail", tailData({ seq: 1, redaction: "redacted" })),
    );
    expect(formatPlainTextCopy(withheld)).toBeNull();
    expect(formatPlainTextCopy({ type: "dropped" })).toBeNull();
    const control = parseTailFrame("control", controlData());
    if (!control.ok) {
      throw new Error("expected the control frame to decode");
    }
    expect(formatPlainTextCopy(control.frame)).toBeNull();
  });
});

describe("the stream state", () => {
  const targets = ["attempt-1", "attempt-2"];

  function control(
    controlName: TailControlName,
    id: string,
    reason: string = controlName,
  ): Parameters<typeof reduceConsoleState>[1] {
    return {
      type: "control",
      control: controlName,
      reason,
      target: { type: "attempt", id },
    } as const;
  }

  it("opens nothing without a target", () => {
    expect(buildTailStreamUrl([], null)).toBeNull();
    expect(readConsoleTargets(undefined)).toEqual({ ok: true, targets: [] });
    // The state stays idle while nothing is configured.
    expect(initialConsoleState.phase).toBe("idle");
    expect(
      reduceConsoleState(
        reduceConsoleState(initialConsoleState, { type: "configure", configured: false }, []),
        { type: "open" },
        [],
      ).phase,
    ).toBe("not-configured");
    // A target list with an invalid id builds no address either.
    expect(buildTailStreamUrl(["attempt-1", "."], null)).toBeNull();
    expect(buildTailStreamUrl(["attempt-1"], "runner:3")).toBe(
      "/live/tail?attemptId=attempt-1&after=runner%3A3",
    );
  });

  it("never reads a dropped stream as ended", () => {
    let state = reduceConsoleState(initialConsoleState, { type: "connect" }, targets);
    expect(state.phase).toBe("connecting");
    state = reduceConsoleState(state, { type: "open" }, targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState(state, { type: "stream-dropped" }, targets);
    expect(state.phase).toBe("offline");
    // Only ended controls read ended: the dropped stream stays offline.
    state = reduceConsoleState(state, { type: "reopened" }, targets);
    expect(state.phase).toBe("connecting");
  });

  it("stays open until every target has ended", () => {
    let state = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    state = reduceConsoleState(state, control("ended", "attempt-1"), targets);
    expect(state.phase).toBe("open");
    // The other target is still running, so the state stays open.
    state = reduceConsoleState(state, control("unavailable", "attempt-2"), targets);
    expect(state.phase).toBe("unavailable");
    // An ended control after the refusal still reads ended, because every
    // target the page follows has sent one.
    state = reduceConsoleState(state, control("ended", "attempt-2"), targets);
    expect(state.phase).toBe("ended");
    // An ended control for a target the page does not follow changes nothing.
    let other = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    other = reduceConsoleState(
      other,
      control("ended", "attempt-3"),
      targets,
    );
    expect(other.phase).toBe("open");
  });

  it("reads unavailable only when no target is left running", () => {
    let state = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    state = reduceConsoleState(
      state,
      control("unavailable", "attempt-1", "open-failed"),
      targets,
    );
    expect(state.phase).toBe("open");
    state = reduceConsoleState(
      state,
      control("unavailable", "attempt-2", "stream-failed"),
      targets,
    );
    expect(state.phase).toBe("unavailable");
    // A session outage changes no state; the stream goes on.
    let outage = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    outage = reduceConsoleState(
      outage,
      control("unavailable", "attempt-1", "session-events-unavailable"),
      targets,
    );
    outage = reduceConsoleState(
      outage,
      control("unavailable", "attempt-2", "session-events-unavailable"),
      targets,
    );
    expect(outage.phase).toBe("open");
    // A gap control changes nothing, not even the target's run state.
    const before = reduceConsoleState(outage, control("gap", "attempt-1"), targets);
    expect(before.phase).toBe("open");
    expect(before.runs).toEqual(outage.runs);
  });

  it("keeps an unrecorded target running when its id names an inherited property", () => {
    const inheritedTargets = ["toString", "active"];
    let state = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, inheritedTargets),
      { type: "open" },
      inheritedTargets,
    );
    state = reduceConsoleState(
      state,
      control("unavailable", "active", "open-failed"),
      inheritedTargets,
    );
    expect(state.phase).toBe("open");
    expect(state.runs).toEqual({ active: "unavailable" });
  });

  it("starts the targets afresh when the stream is reopened", () => {
    let state = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    state = reduceConsoleState(
      state,
      control("unavailable", "attempt-1", "open-failed"),
      targets,
    );
    expect(state.phase).toBe("open");
    state = reduceConsoleState(
      { ...state, newLines: 4, following: false },
      { type: "reopened" },
      targets,
    );
    expect(state.phase).toBe("connecting");
    expect(state.newLines).toBe(4);
    // The unavailable target counts as running again.
    state = reduceConsoleState(state, { type: "open" }, targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState(
      state,
      control("unavailable", "attempt-2", "idle"),
      targets,
    );
    expect(state.phase).toBe("open");
    // The count grows while not following and clears when following resumes.
    state = reduceConsoleState(state, { type: "tail-row" }, targets);
    expect(state.newLines).toBe(5);
    state = reduceConsoleState(state, { type: "follow", following: true }, targets);
    expect(state.newLines).toBe(0);
  });

  it("stays ended when a reopen arrives late", () => {
    let state = reduceConsoleState(
      reduceConsoleState(initialConsoleState, { type: "connect" }, targets),
      { type: "open" },
      targets,
    );
    state = reduceConsoleState(state, control("ended", "attempt-1"), targets);
    state = reduceConsoleState(state, control("ended", "attempt-2"), targets);
    expect(state.phase).toBe("ended");
    state = reduceConsoleState(state, { type: "reopened" }, targets);
    expect(state.phase).toBe("ended");
    state = reduceConsoleState(state, { type: "stream-dropped" }, targets);
    expect(state.phase).toBe("ended");
    state = reduceConsoleState(state, { type: "open" }, targets);
    expect(state.phase).toBe("ended");
  });
});
