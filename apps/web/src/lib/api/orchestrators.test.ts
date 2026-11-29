import { describe, expect, it } from "vitest";
import {
  ORCHESTRATORS_PATH,
  createOrchestratorReaders,
  orchestratorsPath,
} from "./orchestrators";

describe("orchestratorsPath", () => {
  it("is the bare path with no query", () => {
    expect(ORCHESTRATORS_PATH).toBe("/v1/orchestrators");
    expect(orchestratorsPath({})).toBe("/v1/orchestrators");
  });

  it("carries the status query when given", () => {
    expect(orchestratorsPath({ status: "active" })).toBe(
      "/v1/orchestrators?status=active",
    );
    expect(orchestratorsPath({ status: "retired" })).toBe(
      "/v1/orchestrators?status=retired",
    );
  });
});

describe("createOrchestratorReaders", () => {
  it("calls read with the requested path", async () => {
    const paths: string[] = [];
    const read = async <T>(path: string, fallback: T) => {
      paths.push(path);
      return {
        source: "fixture-fallback" as const,
        status: null,
        data: fallback,
        fallbackReason: "unused",
      };
    };
    const readers = createOrchestratorReaders(read);
    const result = await readers.fetchOrchestratorList?.(
      { status: "active" },
      null,
    );

    expect(paths).toEqual(["/v1/orchestrators?status=active"]);
    expect(result?.data).toBeNull();
  });
});
