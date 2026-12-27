import { describe, expect, it } from "vitest";

import {
  appendTailEvent,
  emptyTailBuffer,
  filterTailEvents,
  type TailBuffer,
  type TailControlFrame,
  type TailEventFrame,
  type TailRow,
} from "./console-view";
import { createRowKeys, findErrorJump } from "./row-identity";

const TARGETS = ["a"];
/** The buffer holds this many rows, the marker of dropped rows included. */
const FULL = 2_000;

function tail(seq: number, kind: TailEventFrame["kind"] = "message"): TailEventFrame {
  return {
    type: "tail",
    attemptId: "a",
    source: "runner",
    seq,
    at: "2026-01-01T00:00:00.000Z",
    kind,
    summary: {},
    redaction: "none",
    text: null,
  };
}

function control(name: TailControlFrame["control"]): TailControlFrame {
  return {
    type: "control",
    control: name,
    reason: "stream-closed",
    target: { type: "attempt", id: "a" },
  };
}

function append(buffer: TailBuffer, rows: readonly TailRow[]): TailBuffer {
  return rows.reduce((held, row) => appendTailEvent(held, row, TARGETS), buffer);
}

function messages(from: number, count: number): TailEventFrame[] {
  return Array.from({ length: count }, (_, offset) => tail(from + offset));
}

const first = tail(100, "error");
const outage = control("unavailable");
const last = tail(300, "error");

/** Three error rows among messages, before and after the oldest rows were dropped. */
function heldAndDropped(more: number): { held: TailBuffer; later: TailBuffer } {
  const held = append(emptyTailBuffer, [
    ...messages(0, 100),
    first,
    ...messages(101, 99),
    outage,
    ...messages(200, 100),
    last,
    ...messages(301, 1_600),
  ]);
  const later = append(held, messages(1_901, more));
  expect(held.rows[0]).toEqual(tail(0));
  expect(later.rows[0]).toEqual({ type: "dropped" });
  expect(later.rows).toHaveLength(FULL);
  return { held, later };
}

describe("error jumps when old rows are dropped", () => {
  it("goes on from the marked row after the rows before it moved up", () => {
    const { held, later } = heldAndDropped(150);
    const marked = findErrorJump(held.rows, held.rows, null, true);
    expect(marked).toBe(first);
    expect(later.rows.indexOf(first)).toBeGreaterThan(0);
    expect(later.rows.indexOf(first)).toBeLessThan(held.rows.indexOf(first));

    expect(findErrorJump(later.rows, later.rows, first, true)).toBe(outage);
    expect(findErrorJump(later.rows, later.rows, outage, true)).toBe(last);
    expect(findErrorJump(later.rows, later.rows, last, true)).toBeNull();
    expect(findErrorJump(later.rows, later.rows, last, false)).toBe(outage);
    expect(findErrorJump(later.rows, later.rows, outage, false)).toBe(first);
    expect(findErrorJump(later.rows, later.rows, first, false)).toBeNull();
  });

  it("goes to the oldest or the newest held error when the marked row was dropped itself", () => {
    const { later } = heldAndDropped(250);
    expect(later.rows).not.toContain(first);
    expect(findErrorJump(later.rows, later.rows, first, true)).toBe(outage);
    expect(findErrorJump(later.rows, later.rows, first, false)).toBe(last);
  });

  it("starts at the oldest or the newest error when no row is marked", () => {
    const { rows } = append(emptyTailBuffer, [first, outage, last]);
    expect(findErrorJump(rows, rows, null, true)).toBe(first);
    expect(findErrorJump(rows, rows, null, false)).toBe(last);
  });

  it("jumps only to shown rows, also from a marked row the filter hides", () => {
    const buffer = append(emptyTailBuffer, [first, outage, tail(200), last]);
    const shown = filterTailEvents(buffer, { kind: "error" });
    expect(findErrorJump(buffer.rows, shown, first, true)).toBe(last);
    expect(findErrorJump(buffer.rows, shown, outage, true)).toBe(last);
    expect(findErrorJump(buffer.rows, shown, outage, false)).toBe(first);
  });
});

describe("row keys", () => {
  it("keeps the key of every held row when the oldest rows are dropped", () => {
    const { held, later } = heldAndDropped(150);
    const rowKey = createRowKeys();
    const before = new Map(held.rows.map((row) => [row, rowKey(row)]));
    const kept = later.rows.filter((row) => before.has(row));
    expect(kept).toContain(outage);
    expect(kept.map((row) => rowKey(row))).toEqual(kept.map((row) => before.get(row)));
  });

  it("gives every held row its own key, equal controls and a gap at a held position included", () => {
    const gap: TailEventFrame = { ...tail(1, "gap"), summary: { missing: 2 } };
    const { rows } = append(emptyTailBuffer, [tail(1), gap, control("gap"), control("gap")]);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map(createRowKeys())).size).toBe(4);
  });
});
