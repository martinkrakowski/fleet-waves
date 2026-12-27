import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import {
  createRetrySchedule,
  formatLastKnownAge,
  nextBackoffMs,
  offlineNotice,
  rememberLive,
  resolveLastKnown,
} from "./offline-state";
import { NOT_CONFIGURED_REASON } from "./use-auto-refresh";

interface Snapshot {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

const LIVE: Snapshot = {
  source: "api",
  fallbackReason: null,
  observedAtIso: "2026-12-22T12:00:00.000Z",
};

const FALLBACK: Snapshot = {
  source: "fixture-fallback",
  fallbackReason: "api boundary returned an unexpected attempt list shape",
  observedAtIso: "2026-12-22T12:01:00.000Z",
};

describe("last known snapshot age", () => {
  it("shows no age for an invalid time", () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");

    expect(formatLastKnownAge("not-a-time", nowMs)).toBeNull();
    expect(formatLastKnownAge("", nowMs)).toBeNull();
    expect(
      formatLastKnownAge("2026-12-22T12:00:00.000Z", Number.NaN),
    ).toBeNull();
    expect(
      formatLastKnownAge("2026-12-22T12:00:00.000Z", Number.POSITIVE_INFINITY),
    ).toBeNull();
  });

  it("formats the age of valid times", () => {
    const observedAt = "2026-12-22T12:00:00.000Z";
    const nowMs = Date.parse(observedAt);

    expect(formatLastKnownAge(observedAt, nowMs + 30_000)).toBe("just now");
    expect(formatLastKnownAge(observedAt, nowMs + 60_000)).toBe("1m ago");
    expect(formatLastKnownAge(observedAt, nowMs + 59 * 60_000)).toBe("59m ago");
    expect(formatLastKnownAge(observedAt, nowMs + 60 * 60_000)).toBe("1h ago");
    expect(formatLastKnownAge(observedAt, nowMs + 24 * 60 * 60_000)).toBe(
      "1d ago",
    );
    expect(formatLastKnownAge(observedAt, nowMs - 60_000)).toBe("just now");
  });
});

describe("last known snapshot selection", () => {
  it("does not call an unconfigured API offline", () => {
    const incoming: Snapshot = {
      ...FALLBACK,
      fallbackReason: NOT_CONFIGURED_REASON,
    };

    expect(rememberLive(incoming, LIVE)).toBe(LIVE);
    expect(resolveLastKnown(incoming, LIVE)).toEqual({
      shown: incoming,
      stale: false,
      reason: null,
    });
    expect(resolveLastKnown(incoming, rememberLive(incoming, LIVE))).toEqual({
      shown: incoming,
      stale: false,
      reason: null,
    });
  });

  it("never presents sample data as last known", () => {
    expect(rememberLive(FALLBACK, null)).toBeNull();
    expect(resolveLastKnown(FALLBACK, null)).toEqual({
      shown: FALLBACK,
      stale: false,
      reason: null,
    });
    expect(resolveLastKnown(FALLBACK, rememberLive(FALLBACK, null))).toEqual({
      shown: FALLBACK,
      stale: false,
      reason: null,
    });
    expect(resolveLastKnown(FALLBACK, FALLBACK)).toEqual({
      shown: FALLBACK,
      stale: false,
      reason: null,
    });
  });

  it("keeps the last live snapshot when a configured API fails", () => {
    expect(resolveLastKnown(FALLBACK, LIVE)).toEqual({
      shown: LIVE,
      stale: true,
      reason: FALLBACK.fallbackReason,
    });
  });

  it("keeps the last live value when a read falls back", () => {
    const remembered = rememberLive(LIVE, null);
    expect(remembered).toBe(LIVE);
    expect(rememberLive(FALLBACK, remembered)).toBe(LIVE);

    const resolved = resolveLastKnown(
      FALLBACK,
      rememberLive(FALLBACK, remembered),
    );
    expect(resolved).toEqual({
      shown: LIVE,
      stale: true,
      reason: FALLBACK.fallbackReason,
    });
    expect(
      offlineNotice(
        resolved.shown.observedAtIso,
        Date.parse(FALLBACK.observedAtIso),
      ),
    ).toBe("offline, last known 1m ago, retrying");
    expect(
      offlineNotice("not-a-time", Date.parse(FALLBACK.observedAtIso)),
    ).toBe("offline, last known at an unknown time, retrying");

    const recovered: Snapshot = {
      ...LIVE,
      observedAtIso: "2026-12-22T12:02:00.000Z",
    };
    expect(resolveLastKnown(recovered, remembered)).toEqual({
      shown: recovered,
      stale: false,
      reason: null,
    });
    expect(rememberLive(recovered, remembered)).toBe(recovered);
  });
});

describe("offline retry timing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("bounds the delay", () => {
    expect(nextBackoffMs(0)).toBe(1_000);
    expect(nextBackoffMs(1)).toBe(2_000);
    expect(nextBackoffMs(6)).toBe(64_000);
    expect(nextBackoffMs(7)).toBe(120_000);
    expect(nextBackoffMs(8)).toBe(120_000);
    expect(nextBackoffMs(100)).toBe(120_000);
    expect(nextBackoffMs(-1)).toBe(1_000);
    expect(nextBackoffMs(0.5)).toBe(1_000);
    expect(nextBackoffMs(Number.NaN)).toBe(1_000);
    expect(nextBackoffMs(Number.POSITIVE_INFINITY)).toBe(1_000);
  });

  it("waits longer after each error and starts again after an open", () => {
    const delays: number[] = [];
    const run = vi.fn();
    const schedule = createRetrySchedule(
      (callback, delayMs) => {
        delays.push(delayMs);
        return setTimeout(callback, delayMs);
      },
      (timer) => clearTimeout(timer),
    );

    schedule.failed(run);
    expect(delays).toEqual([1_000]);
    schedule.failed(run);
    expect(delays).toEqual([1_000]);
    vi.advanceTimersByTime(999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);

    schedule.failed(run);
    expect(delays).toEqual([1_000, 2_000]);
    vi.advanceTimersByTime(2_000);
    expect(run).toHaveBeenCalledTimes(2);

    schedule.failed(run);
    expect(delays).toEqual([1_000, 2_000, 4_000]);
    vi.advanceTimersByTime(4_000);
    expect(run).toHaveBeenCalledTimes(3);

    schedule.opened();
    schedule.failed(run);
    expect(delays).toEqual([1_000, 2_000, 4_000, 1_000]);
  });
});
