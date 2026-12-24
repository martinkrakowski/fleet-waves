import { describe, expect, it } from "vitest";
import { questionListPath } from "./coordination";

describe("questionListPath", () => {
  it("returns /v1/questions for an empty query", () => {
    expect(questionListPath({})).toBe("/v1/questions");
  });

  it("appends the state query to /v1/questions", () => {
    expect(questionListPath({ state: "open" })).toBe("/v1/questions?state=open");
  });

  it("writes the page size and the cursor into the path", () => {
    expect(questionListPath({ limit: 100 })).toBe("/v1/questions?limit=100");

    const path = questionListPath({ limit: 100, before: "q 1&limit=500#x" });
    const params = new URL(path, "http://api.test").searchParams;
    expect([...params]).toEqual([
      ["limit", "100"],
      ["before", "q 1&limit=500#x"],
    ]);
  });
});
