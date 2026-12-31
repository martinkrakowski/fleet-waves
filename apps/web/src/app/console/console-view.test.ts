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
import type {
  ConsoleAction,
  ConsolePhase,
  TailBuffer,
  TailControlName,
  TailRow,
  TargetRunState,
} from "./console-view";

const AT = "2026-12-22T12:00:00.000Z";
const MALFORMED = { ok: false, reason: "malformed" };
const TARGETS = ["attempt-1", "attempt-2"];

function append(buffer: TailBuffer, row: TailRow): TailBuffer {
  return appendTailEvent(buffer, row, TARGETS);
}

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
    for (const value of ["", "../escape", ".", "..", "has space", "a".repeat(129)]) {
      expect(readConsoleTargets(value), value).toEqual({ ok: false, reason: "invalid-target" });
    }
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
    const frames: readonly (readonly [string, string])[] = [
      // Not JSON at all, and JSON that is no record.
      ["tail", "{not json"],
      ["tail", "null"],
      ["tail", "[]"],
      // A missing field, a null and a wrong type.
      ["tail", '{"seq":0}'],
      ["tail", tailData({ seq: null })],
      ["tail", tailData({ seq: "7" })],
      ["tail", tailData({ text: null })],
      // An unknown key and an unknown event name.
      ["tail", tailData({ extra: 1 })],
      ["other", tailData()],
      // A control reason outside its shape.
      ["control", controlData({ reason: "ENDED" })],
      ["control", controlData({ reason: "a".repeat(65) })],
      // The timestamp and the summary are checked too.
      ["tail", tailData({ at: "not-a-time" })],
      ["tail", tailData({ summary: { tool: "bad\u0007" } })],
      ["tail", tailData({ summary: { missing: 0 } })],
    ];
    let state = initialConsoleState;
    for (const [event, data] of frames) {
      // The refusal carries no frame, so there is nothing to show.
      expect(parseTailFrame(event, data)).toEqual(MALFORMED);
      state = reduceConsoleState(state, { type: "malformed-frame" }, TARGETS);
    }
    expect(state).toEqual({ ...initialConsoleState, malformedFrames: frames.length });
    // A row that is shown is not counted, and a reopened stream keeps the count.
    state = reduceConsoleState(state, { type: "tail-row" }, TARGETS);
    state = reduceConsoleState(state, { type: "reopened" }, TARGETS);
    expect(state.malformedFrames).toBe(frames.length);
    // A new connection starts the count afresh.
    state = reduceConsoleState(state, { type: "connect" }, TARGETS);
    expect(state.malformedFrames).toBe(0);
  });

  it("accepts the reasons the relay adds", () => {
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
  });

  it("refuses each reserved key in a tail frame at any depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const frames = [
        withRawKey(tailData(), key),
        withNestedKey(tailData(), "source", key),
        withNestedKey(tailData(), "summary", key),
      ];
      for (const data of frames) {
        expect(parseTailFrame("tail", data), data).toEqual(MALFORMED);
      }
    }
  });

  it("refuses unknown and reserved keys in a control frame", () => {
    for (const key of ["extra", "__proto__", "constructor", "prototype"]) {
      const frames = [withRawKey(controlData(), key), withNestedKey(controlData(), "target", key)];
      for (const data of frames) {
        expect(parseTailFrame("control", data), data).toEqual(MALFORMED);
      }
    }
  });

  it("refuses null fields, wrong types and a long id in a control frame", () => {
    const refused: readonly Record<string, unknown>[] = [
      { control: null },
      { reason: null },
      { target: "attempt-1" },
      { target: [] },
      { target: { type: "attempt", id: null } },
      { target: { type: "attempt", id: 7 } },
      { target: { type: "attempt", id: "a".repeat(129) } },
    ];
    for (const overrides of refused) {
      expect(parseTailFrame("control", controlData(overrides)), JSON.stringify(overrides)).toEqual(MALFORMED);
    }
    const longest = { type: "attempt", id: "a".repeat(128) };
    expect(parseTailFrame("control", controlData({ target: longest })).ok).toBe(true);
  });

  it("refuses a frame past its byte bound with a typed result", () => {
    // The bound is on bytes, so multi-byte characters count for more.
    const filler = "\u00e9".repeat(MAX_FRAME_BYTES / 2);
    expect(parseTailFrame("tail", tailData({ text: filler }))).toEqual(MALFORMED);
    // A frame of exactly the bound still decodes; one byte more does not.
    const room = MAX_FRAME_BYTES - tailData({ text: "" }).length;
    expect(parseTailFrame("tail", tailData({ text: "x".repeat(room) })).ok).toBe(true);
    expect(parseTailFrame("tail", tailData({ text: "x".repeat(room + 1) })).ok).toBe(false);
  });

  it("refuses an attempt id outside its length bounds or of a wrong type", () => {
    const longest = "a".repeat(128);
    expect(
      expectEvent(
        parseTailFrame("tail", tailData({ source: { attemptId: longest, kind: "runner" } })),
      ).attemptId,
    ).toBe(longest);
    expect(
      parseTailFrame("tail", tailData({ source: { attemptId: "", kind: "runner" } })),
    ).toEqual(MALFORMED);
    expect(
      parseTailFrame(
        "tail",
        tailData({ source: { attemptId: "a".repeat(129), kind: "runner" } }),
      ),
    ).toEqual(MALFORMED);
    expect(parseTailFrame("tail", tailData({ source: { attemptId: 1, kind: "runner" } }))).toEqual(MALFORMED);
  });

  it("accepts text longer than the codec ceiling when the frame allows it", () => {
    const long = "x".repeat(20_000);
    const result = parseTailFrame("tail", tailData({ text: long }));
    if (!result.ok || result.frame.type !== "tail") {
      throw new Error("expected the long text to decode");
    }
    expect(result.frame.text).toBe(long);
    // Text carrying a NUL is refused by hand.
    expect(parseTailFrame("tail", tailData({ text: "a\u0000b" }))).toEqual(MALFORMED);
  });
});

describe("the row buffer", () => {
  it("ignores rows it has already seen", () => {
    let buffer = emptyTailBuffer;
    buffer = append(buffer, expectEvent(eventRow(0)));
    buffer = append(buffer, expectEvent(eventRow(1)));
    expect(buffer.rows).toHaveLength(2);
    // The same sequence again, and a lower one, are not shown twice.
    buffer = append(buffer, expectEvent(eventRow(1)));
    expect(buffer.rows).toHaveLength(2);
    buffer = append(buffer, expectEvent(eventRow(0)));
    expect(buffer.rows).toHaveLength(2);
    // The other source starts from zero again and is shown.
    const conductor = parseTailFrame(
      "tail",
      tailData({ seq: 0, source: { attemptId: "attempt-1", kind: "conductor" } }),
    );
    buffer = append(buffer, expectEvent(conductor));
    expect(buffer.rows).toHaveLength(3);
    // A new attempt also starts from zero again.
    const other = parseTailFrame(
      "tail",
      tailData({ seq: 0, source: { attemptId: "attempt-2", kind: "runner" } }),
    );
    buffer = append(buffer, expectEvent(other));
    expect(buffer.rows).toHaveLength(4);
    expect(isNewSequence(buffer, expectEvent(eventRow(1)))).toBe(false);
    expect(isNewSequence(buffer, expectEvent(eventRow(2)))).toBe(true);
  });

  function gapRow(kind: "runner" | "conductor", seq: number, missing: number) {
    const source = { attemptId: "attempt-1", kind };
    const data = tailData({ source, seq, kind: "gap", summary: { missing }, text: undefined });
    return expectEvent(parseTailFrame("tail", data));
  }

  it("shows a gap at the resume position once", () => {
    let buffer = append(emptyTailBuffer, expectEvent(eventRow(5)));
    const gap = gapRow("runner", 5, 3);
    buffer = append(buffer, gap);
    expect(buffer.rows).toEqual([expectEvent(eventRow(5)), gap]);
    // Sent again after another resume, it adds nothing; nor does an older gap.
    expect(append(buffer, gap)).toBe(buffer);
    expect(append(buffer, gapRow("runner", 4, 1))).toBe(buffer);
    // The rows after it follow, and a gap that was new when it came is not repeated.
    buffer = append(buffer, expectEvent(eventRow(6)));
    buffer = append(buffer, gapRow("runner", 8, 2));
    expect(buffer.rows).toHaveLength(4);
    expect(append(buffer, gapRow("runner", 8, 2))).toBe(buffer);
  });

  it("shows the gap of a journal shorter than the resume position once, then its new entries", () => {
    const entry = (seq: number) =>
      expectEvent(
        parseTailFrame("tail", tailData({ seq, source: { attemptId: "attempt-1", kind: "conductor" } })),
      );
    let buffer = append(emptyTailBuffer, entry(5));
    // The journal holds two entries; the three up to the position do not exist.
    const gap = gapRow("conductor", 2, 3);
    buffer = append(buffer, gap);
    expect(buffer.rows).toEqual([entry(5), gap]);
    expect(append(buffer, gap)).toBe(buffer);
    expect(append(buffer, entry(2))).toBe(buffer);
    // Each time the entries reach the position again, the same gap adds nothing.
    for (let reopen = 0; reopen < 2; reopen += 1) {
      for (const seq of [3, 4, 5]) {
        buffer = append(buffer, entry(seq));
      }
      expect(append(buffer, gap)).toBe(buffer);
    }
    expect(buffer.rows).toEqual([entry(5), gap, entry(3), entry(4), entry(5)]);
    // Another gap is shown: one with more entries missing, then one further on.
    buffer = append(append(buffer, entry(6)), gapRow("conductor", 2, 4));
    expect(buffer.rows).toHaveLength(7);
    buffer = append(append(buffer, entry(7)), gapRow("conductor", 4, 3));
    expect(buffer.rows).toHaveLength(9);
  });

  it("ignores frames of a target the page does not follow", () => {
    const first = append(emptyTailBuffer, expectEvent(eventRow(0)));
    let buffer = first;
    for (let i = 0; i < 20; i += 1) {
      const source = { attemptId: `stranger-${i}`, kind: "runner" };
      buffer = append(buffer, expectEvent(parseTailFrame("tail", tailData({ source }))));
    }
    // Nothing is shown and no sequence number is kept for them.
    expect(buffer).toBe(first);
    expect(Object.keys(buffer.lastSeq)).toEqual(["attempt-1:runner"]);
    const ended = { type: "control", control: "ended", reason: "ended" } as const;
    expect(append(buffer, { ...ended, target: { type: "attempt", id: "stranger-1" } })).toBe(first);
    // A control of a followed target, or of the whole stream, is a row.
    buffer = append(buffer, { ...ended, target: { type: "attempt", id: "attempt-2" } });
    buffer = append(buffer, { ...ended, target: null });
    expect(buffer.rows).toHaveLength(3);
  });

  it("keeps the buffer bounded with one gap row", () => {
    let buffer = emptyTailBuffer;
    for (let seq = 0; seq < 2001; seq += 1) {
      buffer = append(buffer, expectEvent(eventRow(seq)));
    }
    expect(buffer.rows).toHaveLength(2000);
    // The oldest rows are gone and one gap row stands for them.
    expect(buffer.rows[0]).toEqual({ type: "dropped" });
    expect(buffer.rows.filter((row) => row.type === "dropped")).toHaveLength(1);
    // The newest row is still there.
    expect(buffer.rows[buffer.rows.length - 1]).toEqual({
      ...expectEvent(eventRow(2000)),
    });
    // The text bound drops rows the same way.
    let big = emptyTailBuffer;
    for (let i = 0; i < 50; i += 1) {
      big = append(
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
    buffer = append(
      buffer,
      expectEvent(parseTailFrame("tail", tailData({ seq: 0, kind: "error", text: "boom" }))),
    );
    buffer = append(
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
    buffer = append(buffer, { type: "dropped" });
    const ended = parseTailFrame("control", controlData());
    if (ended.ok) {
      buffer = append(buffer, ended.frame);
    }
    expect(filterTailEvents(buffer, {})).toHaveLength(2);
  });

  it("finds the next and previous error row", () => {
    let buffer = emptyTailBuffer;
    buffer = append(buffer, expectEvent(eventRow(0)));
    buffer = append(
      buffer,
      expectEvent(parseTailFrame("tail", tailData({ seq: 1, kind: "error" }))),
    );
    buffer = append(buffer, expectEvent(eventRow(2)));
    buffer = append(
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
      buffer = append(buffer, unavailable.frame);
    }
    buffer = append(buffer, expectEvent(eventRow(4)));
    expect(findNextError(buffer, 0)).toBe(1);
    expect(findNextError(buffer, 2)).toBe(3);
    expect(findNextError(buffer, 4)).toBe(4);
    expect(findNextError(buffer, 5)).toBeNull();
    expect(findPreviousError(buffer, 5)).toBe(4);
    expect(findPreviousError(buffer, 3)).toBe(1);
    expect(findPreviousError(buffer, 1)).toBeNull();
    // A zero exit is not an error.
    let calm = emptyTailBuffer;
    calm = append(
      calm,
      expectEvent(parseTailFrame("tail", tailData({ seq: 0, kind: "tool-result", summary: { exit: 0 } }))),
    );
    expect(findNextError(calm, 0)).toBeNull();
  });

  it("copies text without control characters but with its line breaks and tabs", () => {
    const copy = (text: string) => formatPlainTextCopy(expectEvent(eventRow(0, text)));
    expect(copy("\u001b[31mred\u001b[0m\u0007")).toBe("[31mred[0m");
    expect(copy("a\u0001b\u001fc\u007fd\u0080e\u009bf")).toBe("abcdef");
    expect(copy("one\n\ttwo\r\nthree\rfour")).toBe("one\n\ttwo\nthree\nfour");
    expect(copy("caf\u00e9 \u{1f600} \u4e2d")).toBe("caf\u00e9 \u{1f600} \u4e2d");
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
  const targets = TARGETS;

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

  function opened(ids: readonly string[]) {
    const connecting = reduceConsoleState(initialConsoleState, { type: "connect" }, ids);
    return reduceConsoleState(connecting, { type: "open" }, ids);
  }

  /** Every order of the given ids. */
  function orders(ids: readonly string[]): string[][] {
    return ids.length === 0
      ? [[]]
      : ids.flatMap((id) => orders(ids.filter((other) => other !== id)).map((rest) => [id, ...rest]));
  }

  /** Every way to give each of `count` targets one of the run states. */
  function assignments(count: number): TargetRunState[][] {
    const states: TargetRunState[] = ["running", "ended", "unavailable"];
    return count === 0
      ? [[]]
      : assignments(count - 1).flatMap((rest) => states.map((state) => [...rest, state]));
  }

  it.each<[TailControlName, TailControlName, ConsolePhase]>([
    ["ended", "ended", "ended"],
    ["ended", "unavailable", "unavailable"],
    ["unavailable", "ended", "unavailable"],
    ["unavailable", "unavailable", "unavailable"],
  ])("reads %s then %s of two targets as %s", (first, second, phase) => {
    let state = reduceConsoleState(opened(targets), control(first, "attempt-1"), targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState(state, control(second, "attempt-2"), targets);
    expect(state.phase).toBe(phase);
  });

  it.each<[TailControlName, TailControlName, ConsolePhase]>([
    ["ended", "ended", "ended"],
    ["ended", "unavailable", "ended"],
    ["unavailable", "ended", "ended"],
    ["unavailable", "unavailable", "unavailable"],
  ])("reads %s then %s of the same target as %s", (first, second, phase) => {
    const ids = ["attempt-1"];
    const state = reduceConsoleState(opened(ids), control(first, "attempt-1"), ids);
    expect(reduceConsoleState(state, control(second, "attempt-1"), ids).phase).toBe(phase);
  });

  it("keeps an ended target ended until the stream is reopened", () => {
    let state = reduceConsoleState(opened(targets), control("ended", "attempt-1"), targets);
    const late = control("unavailable", "attempt-1");
    expect(reduceConsoleState(state, late, targets).runs).toEqual({ "attempt-1": "ended" });
    // Reopened while the other target runs, it may become unavailable again.
    const reopened = reduceConsoleState(state, { type: "reopened" }, targets);
    expect(reduceConsoleState(reopened, late, targets).runs).toEqual({
      "attempt-1": "unavailable",
    });
    // Once every target has ended, a late control of either changes nothing.
    state = reduceConsoleState(state, control("ended", "attempt-2"), targets);
    for (const id of targets) {
      expect(reduceConsoleState(state, control("unavailable", id), targets)).toEqual(state);
    }
  });

  it("stays not configured whatever the connection reports", () => {
    const off = reduceConsoleState(initialConsoleState, { type: "configure", configured: false }, targets);
    for (const type of ["connect", "open", "stream-dropped", "reopened"] as const) {
      expect(reduceConsoleState(off, { type }, targets), type).toEqual(off);
    }
    const on = reduceConsoleState(off, { type: "configure", configured: true }, targets);
    expect(reduceConsoleState(on, { type: "connect" }, targets).phase).toBe("connecting");
  });

  it.each([1, 2, 3])("reads the same phase in every order of the final states of %i target(s)", (count) => {
    const ids = ["a", "b", "c"].slice(0, count);
    for (const finals of assignments(count)) {
      let expected: ConsolePhase = "ended";
      if (finals.includes("running")) {
        expected = "open";
      } else if (finals.includes("unavailable")) {
        expected = "unavailable";
      }
      for (const order of orders(ids)) {
        let state = opened(ids);
        for (const id of order) {
          const final = finals[ids.indexOf(id)];
          if (final === "ended" || final === "unavailable") {
            state = reduceConsoleState(state, control(final, id), ids);
          }
        }
        expect(state.phase, `${finals.join()} in the order ${order.join()}`).toBe(expected);
      }
    }
  });

  it("keeps a finished phase through every action that starts no stream", () => {
    const actions: readonly ConsoleAction[] = [
      { type: "open" },
      { type: "stream-dropped" },
      { type: "tail-row" },
      { type: "malformed-frame" },
      { type: "follow", following: false },
      control("gap", "attempt-1"),
    ];
    for (const last of ["ended", "unavailable"] as const) {
      let state = reduceConsoleState(opened(targets), control("ended", "attempt-1"), targets);
      state = reduceConsoleState(state, control(last, "attempt-2"), targets);
      for (const action of actions) {
        expect(reduceConsoleState(state, action, targets).phase, action.type).toBe(last);
      }
      expect(reduceConsoleState(state, { type: "connect" }, targets).phase).toBe("connecting");
      expect(reduceConsoleState(state, { type: "configure", configured: true }, targets).phase).toBe("idle");
    }
  });

  it("clears an unavailable target when a new tail row arrives for it", () => {
    let state = opened(targets);
    state = reduceConsoleState(state, control("unavailable", "attempt-1"), targets);
    expect(state.runs).toEqual({ "attempt-1": "unavailable" });
    // A row for the target clears it; the connection reads open again.
    const cleared = reduceConsoleState(
      state,
      { type: "tail-row", attemptId: "attempt-1" },
      targets,
    );
    expect(cleared.runs).toEqual({});
    expect(cleared.phase).toBe("open");
    // An id left out, or one the page does not follow, clears nothing.
    expect(reduceConsoleState(state, { type: "tail-row" }, targets).runs).toEqual(state.runs);
    expect(
      reduceConsoleState(state, { type: "tail-row", attemptId: "stranger" }, targets).runs,
    ).toEqual(state.runs);
    // An ended target is never cleared.
    const ended = reduceConsoleState(opened(targets), control("ended", "attempt-1"), targets);
    expect(
      reduceConsoleState(ended, { type: "tail-row", attemptId: "attempt-1" }, targets).runs,
    ).toEqual(ended.runs);
    // A still running target keeps its place, inherited keys included.
    expect(
      reduceConsoleState(opened(targets), { type: "tail-row", attemptId: "attempt-2" }, targets).runs,
    ).toEqual({});
    const inherited = ["toString", "__proto__"];
    let own = opened(inherited);
    own = reduceConsoleState(own, control("unavailable", "toString", "open-failed"), inherited);
    expect(own.runs).toEqual({ toString: "unavailable" });
    const gone = reduceConsoleState(own, { type: "tail-row", attemptId: "toString" }, inherited);
    expect(Object.hasOwn(gone.runs, "toString")).toBe(false);
    expect(Object.hasOwn(gone.runs, "__proto__")).toBe(false);
    expect(typeof ({} as Record<string, unknown>).toString).toBe("function");
    // While the connection is offline the run is cleared but the phase is not.
    const offline = reduceConsoleState(cleared, { type: "stream-dropped" }, targets);
    const again = reduceConsoleState(offline, control("unavailable", "attempt-1"), targets);
    expect(
      reduceConsoleState(again, { type: "tail-row", attemptId: "attempt-1" }, targets).phase,
    ).toBe("offline");
    // The line count still follows `following`.
    const paused = { ...cleared, following: false, newLines: 0 };
    expect(
      reduceConsoleState(paused, { type: "tail-row", attemptId: "attempt-1" }, targets).newLines,
    ).toBe(1);
  });

  it("opens nothing without a target", () => {
    expect(buildTailStreamUrl([], null)).toBeNull();
    expect(readConsoleTargets(undefined)).toEqual({ ok: true, targets: [] });
    // The state stays idle, whatever the connection is told to do.
    expect(initialConsoleState.phase).toBe("idle");
    expect(opened([]).phase).toBe("idle");
    expect(reduceConsoleState(opened([]), { type: "stream-dropped" }, []).phase).toBe("idle");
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
    let state = opened(targets);
    state = reduceConsoleState(state, control("ended", "attempt-1"), targets);
    // The other target is still running, so the state stays open.
    expect(state.phase).toBe("open");
    // The other target becomes unavailable: none is left running.
    state = reduceConsoleState(state, control("unavailable", "attempt-2"), targets);
    expect(state.phase).toBe("unavailable");
    // An ended control after the refusal still reads ended, because every
    // target the page follows has sent one.
    state = reduceConsoleState(state, control("ended", "attempt-2"), targets);
    expect(state.phase).toBe("ended");
    // An ended control for a target the page does not follow changes nothing.
    let other = opened(targets);
    other = reduceConsoleState(other, control("ended", "attempt-3"), targets);
    expect(other.phase).toBe("open");
  });

  it("reads unavailable only when no target is left running", () => {
    let state = opened(targets);
    state = reduceConsoleState(state, control("unavailable", "attempt-1", "open-failed"), targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState(state, control("unavailable", "attempt-2", "stream-failed"), targets);
    expect(state.phase).toBe("unavailable");
    // A session outage changes no state; the stream goes on.
    let outage = opened(targets);
    outage = reduceConsoleState(outage, control("unavailable", "attempt-1", "session-events-unavailable"), targets);
    outage = reduceConsoleState(outage, control("unavailable", "attempt-2", "session-events-unavailable"), targets);
    expect(outage.phase).toBe("open");
    // A gap control changes nothing, not even the target's run state.
    const before = reduceConsoleState(outage, control("gap", "attempt-1"), targets);
    expect(before.phase).toBe("open");
    expect(before.runs).toEqual(outage.runs);
  });

  it("keeps an unrecorded target running when its id names an inherited property", () => {
    const inheritedTargets = ["toString", "active"];
    let state = opened(inheritedTargets);
    state = reduceConsoleState(state, control("unavailable", "active", "open-failed"), inheritedTargets);
    expect(state.phase).toBe("open");
    expect(state.runs).toEqual({ active: "unavailable" });
  });

  it("starts the targets afresh when the stream is reopened", () => {
    let state = opened(targets);
    state = reduceConsoleState(state, control("unavailable", "attempt-1", "open-failed"), targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState({ ...state, newLines: 4, following: false }, { type: "reopened" }, targets);
    expect(state.phase).toBe("connecting");
    expect(state.newLines).toBe(4);
    // The unavailable target counts as running again.
    state = reduceConsoleState(state, { type: "open" }, targets);
    expect(state.phase).toBe("open");
    state = reduceConsoleState(state, control("unavailable", "attempt-2", "idle"), targets);
    expect(state.phase).toBe("open");
    // The count grows while not following and clears when following resumes.
    state = reduceConsoleState(state, { type: "tail-row" }, targets);
    expect(state.newLines).toBe(5);
    state = reduceConsoleState(state, { type: "follow", following: true }, targets);
    expect(state.newLines).toBe(0);
  });

  it("stays ended when a reopen arrives late", () => {
    let state = opened(targets);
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
