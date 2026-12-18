import { describe, expect, it } from "vitest";
import type { LiveEndpointResult } from "../../lib/api/transport";
import { loadTokens, queryRefusedData } from "./live";

function endpoint(
  data: unknown,
  status: number | null,
  source: LiveEndpointResult<unknown>["source"],
  fallbackReason: string | null,
): LiveEndpointResult<unknown> {
  return { source, status, data, fallbackReason };
}

describe("token live loader", () => {
  it("an unconfigured boundary renders not-configured and never an empty token list", async () => {
    const result = await loadTokens(
      async () => endpoint(null, null, "fixture-fallback", "api boundary is not configured"),
      () => new Date("2027-01-01T00:00:00.000Z"),
    );

    expect(result.view).toBe("not-configured");
    expect(result.view).not.toBe("listed");
    expect(result.fallbackReason).toBe("api boundary is not configured");
    expect(result.observedAtIso).toBe("2027-01-01T00:00:00.000Z");
  });

  it("a 404 or 501 list read is unavailable and is not an empty list", async () => {
    for (const status of [404, 501]) {
      const result = await loadTokens(
        async () =>
          endpoint(null, status, "fixture-fallback", `api boundary returned ${status}`),
        () => new Date("2027-01-01T00:00:00.000Z"),
      );
      expect(result.view).toBe("unavailable");
      expect(result.view).not.toBe("listed");
      expect(result.fallbackReason).toBe(`api boundary returned ${status}`);
    }
  });

  it("a malformed list envelope is an error and is not success", async () => {
    const malformedAnswers = [
      { code: "NOPE", result: { tokens: [] } },
      null,
      { code: "OK", result: { tokens: [{ id: "not-safe" }] } },
    ];

    for (const data of malformedAnswers) {
      const result = await loadTokens(
        async () => endpoint(data, 200, "api", null),
        () => new Date("2027-01-01T00:00:00.000Z"),
      );
      expect(result.view).toBe("error");
      expect(result.view).not.toBe("listed");
    }

    const thrown = await loadTokens(
      async () => {
        throw new Error("reader failed");
      },
      () => new Date("2027-01-01T00:00:00.000Z"),
    );
    expect(thrown.view).toBe("error");
  });

  it("a successful empty token list remains a listed view", async () => {
    const result = await loadTokens(
      async () => endpoint({ code: "OK", result: { tokens: [] } }, 200, "api", null),
      () => new Date("2027-01-01T00:00:00.000Z"),
    );
    expect(result).toEqual({
      view: "listed",
      tokens: [],
      source: "api",
      fallbackReason: null,
      observedAtIso: "2027-01-01T00:00:00.000Z",
    });
    expect(loadTokens).toBeTypeOf("function");
  });

  it("a refused query is represented without reading a token list", () => {
    const result = queryRefusedData(() => new Date("2027-01-01T00:00:00.000Z"));
    expect(result.view).toBe("query-refused");
    expect(result.observedAtIso).toBe("2027-01-01T00:00:00.000Z");
  });
});
