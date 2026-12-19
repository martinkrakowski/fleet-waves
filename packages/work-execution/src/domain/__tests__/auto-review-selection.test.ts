import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  AUTO_REVIEW_MAX_CHECKS,
  AUTO_REVIEW_MAX_LABELS,
  AUTO_REVIEW_MAX_PULL_REQUESTS,
  AUTO_REVIEW_MAX_REVIEWS,
  AUTO_REVIEW_SKIP_REASONS,
  selectPullRequestsForAutomaticReview,
} from "../auto-review-selection.js";

const isProxy = types.isProxy;
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function pullRequest(
  number = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number,
    headSha: HEAD_A,
    baseRef: "main",
    labels: ["tier:2"],
    checks: [{ name: "ci", state: "passed", required: true }],
    draft: false,
    ...overrides,
  };
}

function review(number = 1, headSha = HEAD_A): Record<string, unknown> {
  return { number, headSha };
}

function select(
  pullRequests: unknown,
  ...rest: readonly unknown[]
): ReturnType<typeof selectPullRequestsForAutomaticReview> {
  const recordedReviews = rest.length > 0 ? rest[0] : [];
  const maxPerPass = rest.length > 1 ? rest[1] : 10;
  return selectPullRequestsForAutomaticReview(
    pullRequests,
    recordedReviews,
    maxPerPass,
    isProxy,
  );
}

function expectInvalid(
  result: ReturnType<typeof selectPullRequestsForAutomaticReview>,
): void {
  expect(result).toEqual({
    ok: false,
    reason: "invalid-input",
    selected: [],
    skipped: [],
  });
}

function expectOverBound(
  result: ReturnType<typeof selectPullRequestsForAutomaticReview>,
): void {
  expect(result).toEqual({
    ok: false,
    reason: "over-bound",
    selected: [],
    skipped: [],
  });
}

describe("selectPullRequestsForAutomaticReview", () => {
  it("selects a green tier 2 head with no recorded review", () => {
    expect(select([pullRequest(7)])).toEqual({
      ok: true,
      selected: [{ number: 7, headSha: HEAD_A, baseRef: "main" }],
      skipped: [],
    });
  });

  it("skips a head that already has a review", () => {
    expect(select([pullRequest(7)], [review(7, HEAD_A)])).toEqual({
      ok: true,
      selected: [],
      skipped: [{ number: 7, reason: "already-reviewed" }],
    });
  });

  it("selects the same pull request again after its head moved", () => {
    expect(
      select([pullRequest(7, { headSha: HEAD_B })], [review(7, HEAD_A)]),
    ).toEqual({
      ok: true,
      selected: [{ number: 7, headSha: HEAD_B, baseRef: "main" }],
      skipped: [],
    });
  });

  it("never selects a pending or failed check", () => {
    const pending = pullRequest(5, {
      checks: [{ name: "ci", state: "pending", required: true }],
    });
    const failed = pullRequest(9, {
      checks: [{ name: "ci", state: "failed", required: true }],
    });

    expect(select([pending, failed])).toEqual({
      ok: true,
      selected: [],
      skipped: [
        { number: 5, reason: "checks-not-passed" },
        { number: 9, reason: "checks-not-passed" },
      ],
    });
  });

  it("selects nothing from over-bound input", () => {
    const pullRequests = Array.from(
      { length: AUTO_REVIEW_MAX_PULL_REQUESTS + 1 },
      (_, index) => pullRequest(index + 1),
    );
    const reviews = Array.from(
      { length: AUTO_REVIEW_MAX_REVIEWS + 1 },
      (_, index) => review(index + 1),
    );

    expectOverBound(select(pullRequests));
    expectOverBound(select([pullRequest()], reviews));
  });

  it("selects eligible pull requests oldest first and bounds the pass", () => {
    const result = select(
      [pullRequest(9), pullRequest(2), pullRequest(5)],
      [],
      2,
    );

    expect(result).toEqual({
      ok: true,
      selected: [
        { number: 2, headSha: HEAD_A, baseRef: "main" },
        { number: 5, headSha: HEAD_A, baseRef: "main" },
      ],
      skipped: [{ number: 9, reason: "max-per-pass" }],
    });
  });

  it("orders the full safe-integer pull request number range oldest first", () => {
    const older = Number.MAX_SAFE_INTEGER - 1;
    const newer = Number.MAX_SAFE_INTEGER;
    const result = select([pullRequest(newer), pullRequest(older)], [], 2);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selected.map((entry) => entry.number)).toEqual([
        older,
        newer,
      ]);
    }
  });

  it("gives every skipped pull request one fixed reason code", () => {
    const result = select(
      [
        pullRequest(1, { draft: true }),
        pullRequest(2, { labels: ["area:api"] }),
        pullRequest(3, { labels: ["tier:1", "tier:2"] }),
        pullRequest(4, { labels: ["tier:1"] }),
        pullRequest(5, {
          checks: [{ name: "ci", state: "failed", required: true }],
        }),
        pullRequest(6),
      ],
      [review(6)],
    );

    expect(result).toEqual({
      ok: true,
      selected: [],
      skipped: [
        { number: 1, reason: "draft" },
        { number: 2, reason: "tier-unclear" },
        { number: 3, reason: "tier-unclear" },
        { number: 4, reason: "tier-not-2" },
        { number: 5, reason: "checks-not-passed" },
        { number: 6, reason: "already-reviewed" },
      ],
    });
    expect(
      result.ok &&
        result.skipped.every((entry) =>
          AUTO_REVIEW_SKIP_REASONS.includes(entry.reason),
        ),
    ).toBe(true);
  });

  it("ignores a failing premerge check because premerge is not a required check", () => {
    const result = select([
      pullRequest(1, {
        checks: [{ name: "premerge", state: "failed", required: true }],
      }),
    ]);

    expect(result).toEqual({
      ok: true,
      selected: [{ number: 1, headSha: HEAD_A, baseRef: "main" }],
      skipped: [],
    });
  });

  it("never selects a required check with an unknown state", () => {
    const result = select([
      pullRequest(1, {
        checks: [{ name: "ci", state: "unknown", required: true }],
      }),
    ]);

    expect(result).toEqual({
      ok: true,
      selected: [],
      skipped: [{ number: 1, reason: "checks-not-passed" }],
    });
  });

  it("skips a pull request with two tier labels, even when only one is tier:2", () => {
    const result = select([
      pullRequest(1, { labels: ["tier:2", "tier:3"] }),
    ]);

    expect(result).toEqual({
      ok: true,
      selected: [],
      skipped: [{ number: 1, reason: "tier-unclear" }],
    });
  });

  it("selects nothing when maxPerPass is zero", () => {
    expect(select([pullRequest(1)], [], 0)).toEqual({
      ok: true,
      selected: [],
      skipped: [{ number: 1, reason: "max-per-pass" }],
    });
  });

  it("refuses null, undefined, a wrong primitive, a non-iterable, and an array-like pull request list", () => {
    for (const value of [
      null,
      undefined,
      42,
      "pull-request",
      true,
      { 0: pullRequest(), length: 1 },
    ]) {
      expectInvalid(select(value));
    }
  });

  it("refuses a pull request with a missing, extra, or wrong-primitive field", () => {
    const missing = pullRequest();
    delete missing["headSha"];
    expectInvalid(select([missing]));

    expectInvalid(select([pullRequest(1, { extra: true })]));
    expectInvalid(select([pullRequest(1, { number: "1" })]));
    expectInvalid(select([pullRequest(1, { headSha: "not-a-sha" })]));
    expectInvalid(select([pullRequest(1, { baseRef: 7 })]));
    expectInvalid(select([pullRequest(1, { labels: "tier:2" })]));
    expectInvalid(select([pullRequest(1, { checks: {} })]));
    expectInvalid(select([pullRequest(1, { draft: "false" })]));
  });

  it("refuses a missing or unknown check state and a duplicate check name", () => {
    expectInvalid(
      select([pullRequest(1, { checks: [{ name: "ci", required: true }] })]),
    );
    expectInvalid(
      select([
        pullRequest(1, {
          checks: [{ name: "ci", state: "queued", required: true }],
        }),
      ]),
    );
    expectInvalid(
      select([
        pullRequest(1, {
          checks: [
            { name: "ci", state: "passed", required: true },
            { name: "ci", state: "failed", required: true },
          ],
        }),
      ]),
    );
  });

  it("refuses over-bound labels, checks, and duplicate pull request numbers", () => {
    expectInvalid(
      select([
        pullRequest(1, {
          labels: new Array(AUTO_REVIEW_MAX_LABELS + 1).fill("area:api"),
        }),
      ]),
    );
    expectInvalid(
      select([
        pullRequest(1, {
          checks: new Array(AUTO_REVIEW_MAX_CHECKS + 1).fill({
            name: "ci",
            state: "passed",
            required: true,
          }),
        }),
      ]),
    );
    expectInvalid(select([pullRequest(1), pullRequest(1)]));
  });

  it("refuses malformed recorded reviews", () => {
    expectInvalid(select([pullRequest()], [null]));
    expectInvalid(select([pullRequest()], [review(1, "not-a-sha")]));
    expectInvalid(
      select([pullRequest()], [{ number: 1, headSha: HEAD_A, extra: true }]),
    );
    const missing = review();
    delete missing["headSha"];
    expectInvalid(select([pullRequest()], [missing]));
  });

  it("refuses null, undefined, a wrong primitive, a non-iterable, and an array-like recorded review list", () => {
    for (const value of [
      null,
      undefined,
      42,
      "review",
      true,
      { 0: review(), length: 1 },
    ]) {
      expectInvalid(select([pullRequest()], value));
    }
  });

  it("refuses a hole in the recorded review list", () => {
    const holey = new Array(2);
    holey[1] = review(2);
    expectInvalid(select([pullRequest()], holey));
  });

  it("refuses a getter-bearing recorded review without running the getter", () => {
    let getterRuns = 0;
    const withGetter = review();
    Object.defineProperty(withGetter, "headSha", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return HEAD_A;
      },
    });

    expectInvalid(select([pullRequest()], [withGetter]));
    expect(getterRuns).toBe(0);
  });

  it("refuses a Proxy recorded review list before any trap runs", () => {
    let trapRuns = 0;
    const hostile = new Proxy([review()], {
      get() {
        trapRuns += 1;
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        trapRuns += 1;
        throw new Error("trap");
      },
      ownKeys() {
        trapRuns += 1;
        throw new Error("trap");
      },
    });

    expectInvalid(select([pullRequest()], hostile));
    expect(trapRuns).toBe(0);
  });

  it("refuses a nested Proxy recorded review before any trap runs", () => {
    let trapRuns = 0;
    const hostile = new Proxy(review(), {
      get() {
        trapRuns += 1;
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        trapRuns += 1;
        throw new Error("trap");
      },
      ownKeys() {
        trapRuns += 1;
        throw new Error("trap");
      },
    });

    expectInvalid(select([pullRequest()], [hostile]));
    expect(trapRuns).toBe(0);
  });

  it("refuses prototype-polluting recorded review keys", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const polluted = review();
      Object.defineProperty(polluted, key, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: { polluted: true },
      });
      expectInvalid(select([pullRequest()], [polluted]));
    }
  });

  it("refuses an invalid maxPerPass", () => {
    for (const value of [
      null,
      undefined,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
    ]) {
      expectInvalid(select([pullRequest()], [], value));
    }
  });

  it("refuses a hole in the pull request list", () => {
    const holey = new Array(2);
    holey[1] = pullRequest(2);
    expectInvalid(select(holey));
  });

  it("refuses a getter-bearing pull request without running the getter", () => {
    let getterRuns = 0;
    const withGetter = pullRequest();
    Object.defineProperty(withGetter, "labels", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return ["tier:2"];
      },
    });

    expectInvalid(select([withGetter]));
    expect(getterRuns).toBe(0);
  });

  it("refuses a getter-bearing check without running the getter", () => {
    let getterRuns = 0;
    const check = { name: "ci", required: true };
    Object.defineProperty(check, "state", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return "passed";
      },
    });

    expectInvalid(select([pullRequest(1, { checks: [check] })]));
    expect(getterRuns).toBe(0);
  });

  it("refuses a Proxy pull request list before any trap runs", () => {
    let trapRuns = 0;
    const hostile = new Proxy([pullRequest()], {
      get() {
        trapRuns += 1;
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        trapRuns += 1;
        throw new Error("trap");
      },
      ownKeys() {
        trapRuns += 1;
        throw new Error("trap");
      },
    });

    expectInvalid(select(hostile));
    expect(trapRuns).toBe(0);
  });

  it("refuses a nested Proxy before any trap runs", () => {
    let trapRuns = 0;
    const hostile = new Proxy(pullRequest(), {
      get() {
        trapRuns += 1;
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        trapRuns += 1;
        throw new Error("trap");
      },
      ownKeys() {
        trapRuns += 1;
        throw new Error("trap");
      },
    });

    expectInvalid(select([hostile]));
    expect(trapRuns).toBe(0);
  });

  it("refuses prototype-polluting pull request keys", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const polluted = pullRequest();
      Object.defineProperty(polluted, key, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: { polluted: true },
      });
      expectInvalid(select([polluted]));
    }
  });

  it("refuses an enormous pull request list length before reading its items", () => {
    const enormous = new Array(2 ** 32 - 1);
    expectOverBound(select(enormous));
  });

  it("refuses an enormous recorded review list length before reading its items", () => {
    const enormous = new Array(2 ** 32 - 1);
    expectOverBound(select([pullRequest()], enormous));
  });

  it("refuses a hostile detector without throwing", () => {
    const throwing = (): boolean => {
      throw new Error("detector");
    };
    expectInvalid(
      selectPullRequestsForAutomaticReview([pullRequest()], [], 1, throwing),
    );
    expectInvalid(
      selectPullRequestsForAutomaticReview(
        [pullRequest()],
        [],
        1,
        undefined as never,
      ),
    );
  });
});
