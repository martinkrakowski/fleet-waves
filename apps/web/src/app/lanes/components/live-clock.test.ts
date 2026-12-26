import { describe, expect, it } from "vitest";

import { advanceClock, clockText } from "./live-clock";

describe("LiveClock", () => {
  it("the clock restarts from zero when the start time changes", () => {
    expect(advanceClock({ startMinutes: 3, elapsed: 12 }, 4)).toEqual({
      startMinutes: 4,
      elapsed: 1,
    });
  });

  it("the clock keeps counting while the start time is unchanged", () => {
    expect(advanceClock({ startMinutes: 3, elapsed: 12 }, 3)).toEqual({
      startMinutes: 3,
      elapsed: 13,
    });
  });

  it("a start time that is not a usable number reads as zero", () => {
    expect(
      advanceClock({ startMinutes: 3, elapsed: 12 }, Number.NaN),
    ).toEqual({ startMinutes: 0, elapsed: 1 });
    expect(clockText(Number.NaN, 7)).toBe("00:07");
    expect(clockText(Number.POSITIVE_INFINITY, 7)).toBe("00:07");
    expect(clockText(-1, 7)).toBe("00:07");
    expect(clockText(null as unknown as number, 7)).toBe("00:07");
    expect(clockText(undefined as unknown as number, 7)).toBe("00:07");
    expect(clockText("not a number" as unknown as number, 7)).toBe("00:07");
  });

  it("the clock text pads minutes and seconds", () => {
    expect(clockText(2, 5)).toBe("02:05");
    expect(clockText(12, 5)).toBe("12:05");
  });
});
