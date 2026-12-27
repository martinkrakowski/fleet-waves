import { describe, expect, it } from "vitest";

import {
  appendTailEvent,
  emptyTailBuffer,
  type TailBuffer,
  type TailControlFrame,
  type TailEventFrame,
  type TailRow,
} from "./console-view";
import { describeMissingRows, leavesEnd, visibleRows, type RowFilter } from "./stream-view";

const ALL: RowFilter = { attemptId: "", kind: "" };

function tail(attemptId: string, seq: number, kind: TailEventFrame["kind"] = "message"): TailEventFrame {
  return {
    type: "tail",
    attemptId,
    source: "runner",
    seq,
    at: "2026-01-01T00:00:00.000Z",
    kind,
    summary: {},
    redaction: "none",
    text: null,
  };
}

function control(name: TailControlFrame["control"], id: string | null): TailControlFrame {
  return {
    type: "control",
    control: name,
    reason: "stream-closed",
    target: id === null ? null : { type: "attempt", id },
  };
}

function buffer(...rows: TailRow[]): TailBuffer {
  return rows.reduce((held, row) => appendTailEvent(held, row, ["a", "b"]), emptyTailBuffer);
}

describe("leaving the end by scrolling", () => {
  it("does not take rows that arrived before the scroll was handled for a move", () => {
    // The page scrolled to 900; two more rows then made the content 80 px longer.
    expect(leavesEnd(900, 900, 80)).toBe(false);
    expect(leavesEnd(820, 900, 80)).toBe(false);
  });

  it("takes a move upwards away from the end for leaving it", () => {
    expect(leavesEnd(900, 700, 200)).toBe(true);
    expect(leavesEnd(900, 875, 25)).toBe(true);
  });

  it("ignores a small move upwards that stays at the end", () => {
    expect(leavesEnd(900, 899, 1)).toBe(false);
    expect(leavesEnd(900, 876, 24)).toBe(false);
  });

  it("ignores the lower position of a list that became shorter", () => {
    expect(leavesEnd(900, 300, 0)).toBe(false);
  });
});

describe("the rows the filters leave", () => {
  const dropped: TailRow = { type: "dropped" };
  const a1 = tail("a", 1);
  const a2 = tail("a", 2, "error");
  const b1 = tail("b", 1);
  const outageA = control("unavailable", "a");
  const gapB = control("gap", "b");
  const general = control("gap", null);
  const held = buffer(dropped, a1, outageA, a2, b1, gapB, general);

  it("leaves every row without a filter", () => {
    expect(visibleRows(held, ALL)).toEqual([dropped, a1, outageA, a2, b1, gapB, general]);
  });

  it("keeps the marker of dropped rows and every control under a kind filter", () => {
    expect(visibleRows(held, { attemptId: "", kind: "error" })).toEqual([
      dropped,
      outageA,
      a2,
      gapB,
      general,
    ]);
  });

  it("leaves out only the controls of other attempts under an attempt filter", () => {
    expect(visibleRows(held, { attemptId: "b", kind: "" })).toEqual([dropped, b1, gapB, general]);
  });
});

describe("the notice for missing rows", () => {
  const errors: RowFilter = { attemptId: "", kind: "error" };

  it("is absent while a row can be read", () => {
    expect(describeMissingRows("open", buffer(tail("a", 1)), ALL)).toBeNull();
    expect(describeMissingRows("open", buffer(tail("a", 1, "error")), errors)).toBeNull();
    expect(describeMissingRows("open", buffer(control("gap", "a")), ALL)).toBeNull();
  });

  it("tells an unread stream, an empty one and an unmatched filter apart", () => {
    const titles = [
      describeMissingRows("connecting", null, ALL),
      describeMissingRows("open", emptyTailBuffer, errors),
      describeMissingRows("open", buffer(tail("a", 1), control("gap", "a")), errors),
    ].map((notice) => notice?.title);
    expect(titles).toEqual(["No rows held", "No rows", "No rows match these filters"]);
  });

  it("promises rows only while an attempt has not ended", () => {
    const cases = [
      [null, ALL],
      [emptyTailBuffer, ALL],
      [buffer(tail("a", 1)), errors],
    ] as const;
    for (const [held, filter] of cases) {
      expect(describeMissingRows("ended", held, filter)?.description).toBe(
        "Every attempt has ended; no further row will come.",
      );
      expect(describeMissingRows("open", held, filter)?.description).not.toContain("ended");
    }
  });
});
