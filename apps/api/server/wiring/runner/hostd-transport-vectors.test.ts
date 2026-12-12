import { describe, expect, it } from "vitest";
import {
  RUNNER_ID_PATTERN,
  RUNNER_PULL_PATH,
  RUNNER_TOKEN_PATTERN,
  classifyRunnerPath,
  readBearerToken,
} from "./runner-credentials.js";

// The host agent's pull transport (apps/hostd/src/pull-transport.ts) cannot import this module, so it
// carries copies of the id and token patterns, the pull path and the job frames path layout. This test pins
// the guard's side of the same vectors (apps/hostd/src/pull-transport.test.ts holds the other half):
// if either side changes alone, one of the two tests fails.
const TOKEN_OK = "a".repeat(32);

describe("pull transport vectors shared with the host agent", () => {
  it("pins the pattern sources and the pull path the transport copies", () => {
    expect(RUNNER_PULL_PATH).toBe("/runner/v1/leases");
    expect(RUNNER_ID_PATTERN.source).toBe("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$");
    expect(RUNNER_TOKEN_PATTERN.source).toBe("^[A-Za-z0-9_-]{32,256}$");
  });

  it("classifies the transport's job frames path as a job path for every accepted job id", () => {
    for (const jobId of ["job-1", "job:2.b", "A", "a.b_c-d", "x".repeat(128)]) {
      expect(classifyRunnerPath(`/runner/v1/jobs/${jobId}/frames`)).toBe("job");
    }
  });

  it("refuses the job ids the transport refuses at send", () => {
    for (const jobId of ["..", ".", "a%2Fb", "a\\b", "a\nb", "x".repeat(129), "-a", "a~b"]) {
      expect(RUNNER_ID_PATTERN.test(jobId)).toBe(false);
      expect(classifyRunnerPath(`/runner/v1/jobs/${jobId}/frames`)).not.toBe("job");
    }
    // A slash would make the id a different path, so the transport refuses it at send as well.
    expect(RUNNER_ID_PATTERN.test("a/b")).toBe(false);
  });

  it("refuses the old transport layout and a base path prefix", () => {
    for (const path of ["/v1/runner/pull", "/v1/runner/frames", "/api/runner/v1/leases", "/runner/v1/frames"]) {
      expect(classifyRunnerPath(path)).not.toBe("pull");
      expect(classifyRunnerPath(path)).not.toBe("job");
    }
    expect(classifyRunnerPath("/runner/v1/leases")).toBe("pull");
  });

  it("accepts bearer tokens of 32 and 256 characters and refuses 31 and 257, as the transport does", () => {
    for (const length of [32, 256]) {
      expect(RUNNER_TOKEN_PATTERN.test("a".repeat(length))).toBe(true);
      expect(readBearerToken(`Bearer ${"a".repeat(length)}`)).toBe("a".repeat(length));
    }
    for (const length of [31, 257]) {
      expect(RUNNER_TOKEN_PATTERN.test("a".repeat(length))).toBe(false);
      expect(readBearerToken(`Bearer ${"a".repeat(length)}`)).toBeNull();
    }
  });

  it("accepts exactly the bearer shapes the transport emits and refuses its near misses", () => {
    expect(readBearerToken(`Bearer ${TOKEN_OK}`)).toBe(TOKEN_OK);
    for (const header of [
      `bearer ${TOKEN_OK}`,
      `Bearer  ${TOKEN_OK}`,
      `Bearer ${TOKEN_OK} `,
      `Bearer ${"a".repeat(31)}`,
      `Bearer ${"a".repeat(257)}`,
      `Bearer ${TOKEN_OK}!`,
      `Basic ${TOKEN_OK}`,
    ]) {
      expect(readBearerToken(header)).toBeNull();
    }
  });
});
