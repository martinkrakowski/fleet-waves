import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import {
  NOT_CONFIGURED_REASON,
  shouldRefresh,
  shouldSubscribe,
} from "./use-auto-refresh";

describe("shouldSubscribe", () => {
  it("an unconfigured API does not subscribe", () => {
    expect(shouldSubscribe("fixture-fallback", NOT_CONFIGURED_REASON)).toBe(
      false,
    );
  });

  it("a failed configured API still subscribes", () => {
    expect(
      shouldSubscribe(
        "fixture-fallback",
        "api boundary is unreachable: ECONNREFUSED",
      ),
    ).toBe(true);
  });

  it("the live API subscribes", () => {
    expect(shouldSubscribe("api", null)).toBe(true);
  });
});

describe("shouldRefresh", () => {
  it("refreshes the live API or a failed configured API while the tab is visible", () => {
    expect(shouldRefresh("api", null, "visible")).toBe(true);
    expect(shouldRefresh("api", null, "hidden")).toBe(false);
    expect(
      shouldRefresh("fixture-fallback", NOT_CONFIGURED_REASON, "visible"),
    ).toBe(false);
    expect(
      shouldRefresh(
        "fixture-fallback",
        "api boundary is unreachable: ECONNREFUSED",
        "visible",
      ),
    ).toBe(true);
    expect(
      shouldRefresh(
        "fixture-fallback",
        "api boundary is unreachable: ECONNREFUSED",
        "hidden",
      ),
    ).toBe(false);
  });

  it("refresh and subscription follow one rule", () => {
    const cases = [
      ["api", null],
      ["fixture-fallback", NOT_CONFIGURED_REASON],
      ["fixture-fallback", "api boundary is unreachable: ECONNREFUSED"],
    ] as const;

    for (const [source, fallbackReason] of cases) {
      expect(shouldRefresh(source, fallbackReason, "visible")).toBe(
        shouldSubscribe(source, fallbackReason),
      );
    }
    expect(shouldRefresh("api", null, "hidden")).toBe(false);
  });
});
