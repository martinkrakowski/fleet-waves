/**
 * Unit tests for the write-operation map skeleton (UI-T6b).
 *
 * The production map holds the W5a attempt actions and the W8b finding
 * disposition action; every other lookup is refused. The safe-path helpers
 * are tested against the exact refusal table of the brief.
 */

import { describe, expect, it } from "vitest";
import {
  WRITE_OPERATIONS,
  isSafePathParam,
  isSafeTargetPath,
  lookupWriteOperation,
  type WriteOperationSpec,
} from "./write-operations";

describe("WRITE_OPERATIONS", () => {
  it("is a frozen map whose entries declare their fixed method and scope", () => {
    expect(Object.keys(WRITE_OPERATIONS)).toEqual([
      "reconcile",
      "stop",
      "collect",
      "recordFindingDisposition",
      "acceptance",
      "conductorHalt",
      "runStop",
      "resolveOwnerItem",
      "createApiToken",
      "rotateApiToken",
      "revokeApiToken",
      "answerOwnerQuestion",
      "probeProject",
      "retireProject",
    ]);
    expect(Object.isFrozen(WRITE_OPERATIONS)).toBe(true);
    for (const [id, spec] of Object.entries(WRITE_OPERATIONS)) {
      expect(spec.method).toBe("POST");
      expect(spec.scope).toBe(id === "answerOwnerQuestion" ? "message" : "operate");
    }
  });

  it("maps probeProject and retireProject to their fixed paths", () => {
    const probe = WRITE_OPERATIONS["probeProject"];
    const retire = WRITE_OPERATIONS["retireProject"];
    expect(probe.method).toBe("POST");
    expect(probe.scope).toBe("operate");
    expect(retire.method).toBe("POST");
    expect(retire.scope).toBe("operate");
    expect(probe.buildPath({ projectId: "project-1" })).toBe("/v1/projects/project-1/probe");
    expect(retire.buildPath({ projectId: "project-1" })).toBe("/v1/projects/project-1/retire");
    for (const buildPath of [probe.buildPath, retire.buildPath]) {
      expect(buildPath({})).toBeNull();
      expect(buildPath({ projectId: "" })).toBeNull();
      expect(buildPath({ projectId: ".." })).toBeNull();
      expect(buildPath({ projectId: "a/b" })).toBeNull();
      expect(buildPath({ projectId: null as unknown as string })).toBeNull();
    }
  });

  it("encodes a project id as one path segment and keeps traversal refused", () => {
    for (const suffix of ["probe", "retire"]) {
      const { buildPath } = WRITE_OPERATIONS[`${suffix}Project`];
      for (const projectId of ["my project", "50% #", "%2e%2e", "a..b", "é".repeat(128)]) {
        const path = buildPath({ projectId });
        expect(path).toBe(`/v1/projects/${encodeURIComponent(projectId)}/${suffix}`);
        expect(isSafeTargetPath(path)).toBe(true);
      }
      for (const projectId of [".", "..", "../x", "a\\b", "a?b", "?", "  ", "a\n", "\ud800", "a".repeat(129)]) {
        expect(buildPath({ projectId })).toBeNull();
      }
      for (const segment of [".", "..", "%2e%2e", "%2E%2E", "..%2Fx", "a%5Cb", "a%3Fb", "a b", "a?b", "%"]) {
        expect(isSafeTargetPath(`/v1/projects/${segment}/${suffix}`)).toBe(false);
      }
    }
    expect(isSafeTargetPath("/v1/attempts/my%20attempt/stop")).toBe(false);
  });

  it("createApiToken, rotateApiToken and revokeApiToken map to fixed /v1/tokens paths", () => {
    const create = WRITE_OPERATIONS["createApiToken"];
    const rotate = WRITE_OPERATIONS["rotateApiToken"];
    const revoke = WRITE_OPERATIONS["revokeApiToken"];

    expect(create.buildPath({})).toBe("/v1/tokens");
    expect(create.buildPath({ id: "tok-1" })).toBe("/v1/tokens");
    expect(rotate.buildPath({ id: "tok-1" })).toBe("/v1/tokens/tok-1/rotate");
    expect(revoke.buildPath({ id: "tok-1" })).toBe("/v1/tokens/tok-1/revoke");

    for (const buildPath of [rotate.buildPath, revoke.buildPath]) {
      expect(buildPath({})).toBeNull();
      expect(buildPath({ id: "" })).toBeNull();
      expect(buildPath({ id: ".." })).toBeNull();
      expect(buildPath({ id: "a/b" })).toBeNull();
      expect(buildPath({ id: null as unknown as string })).toBeNull();
    }
  });

  it("maps the W5a entries to their fixed /v1/attempts/:id paths", () => {
    const params = { attemptId: "attempt-1" };
    expect(WRITE_OPERATIONS["reconcile"].buildPath(params)).toBe("/v1/attempts/attempt-1/reconcile");
    expect(WRITE_OPERATIONS["stop"].buildPath(params)).toBe("/v1/attempts/attempt-1/stop");
    expect(WRITE_OPERATIONS["collect"].buildPath(params)).toBe("/v1/attempts/attempt-1/artifacts");
    expect(WRITE_OPERATIONS["reconcile"].buildPath({})).toBe(null);
    expect(WRITE_OPERATIONS["stop"].buildPath({ attemptId: "../escape" })).toBe(null);
  });

  it("maps the W8b entry to its fixed /v1/findings/:id/disposition path", () => {
    expect(WRITE_OPERATIONS["recordFindingDisposition"].buildPath({ id: "finding-1" })).toBe(
      "/v1/findings/finding-1/disposition",
    );
    expect(WRITE_OPERATIONS["recordFindingDisposition"].buildPath({})).toBe(null);
    expect(WRITE_OPERATIONS["recordFindingDisposition"].buildPath({ id: "../escape" })).toBe(null);
  });

  it("maps the W5b acceptance entry to its fixed /v1/attempts/:id/acceptance path", () => {
    const params = { attemptId: "attempt-1" };
    expect(WRITE_OPERATIONS["acceptance"].buildPath(params)).toBe(
      "/v1/attempts/attempt-1/acceptance",
    );
    expect(WRITE_OPERATIONS["acceptance"].buildPath({})).toBe(null);
    expect(WRITE_OPERATIONS["acceptance"].buildPath({ attemptId: "../escape" })).toBe(null);
  });

  it("maps the W7b conductorHalt and runStop entries", () => {
    expect(WRITE_OPERATIONS["conductorHalt"].buildPath({})).toBe("/v1/runs/halt");
    expect(WRITE_OPERATIONS["runStop"].buildPath({ runId: "run-1" })).toBe("/v1/runs/run-1/stop");
    expect(WRITE_OPERATIONS["runStop"].buildPath({})).toBe(null);
    expect(WRITE_OPERATIONS["runStop"].buildPath({ runId: "" })).toBe(null);
    expect(WRITE_OPERATIONS["runStop"].buildPath({ runId: ".." })).toBe(null);
    expect(WRITE_OPERATIONS["runStop"].buildPath({ runId: "../escape" })).toBe(null);
    expect(WRITE_OPERATIONS["runStop"].buildPath({ runId: "a/b" })).toBe(null);
  });

  it("maps the resolveOwnerItem entry to its fixed /v1/owner-items/:id/resolution path", () => {
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: "item-1" })).toBe(
      "/v1/owner-items/item-1/resolution",
    );
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({})).toBe(null);
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: "" })).toBe(null);
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: "." })).toBe(null);
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: ".." })).toBe(null);
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: "../escape" })).toBe(null);
    expect(WRITE_OPERATIONS["resolveOwnerItem"].buildPath({ id: "a/b" })).toBe(null);
  });

  it("maps answerOwnerQuestion to its fixed path and needs the message scope", () => {
    const spec = WRITE_OPERATIONS["answerOwnerQuestion"];
    expect(spec.scope).toBe("message");
    expect(spec.buildPath({ id: "question-1" })).toBe("/v1/questions/question-1/answers");
    expect(spec.buildPath({})).toBe(null);
    expect(spec.buildPath({ id: "" })).toBe(null);
    expect(spec.buildPath({ id: "." })).toBe(null);
    expect(spec.buildPath({ id: ".." })).toBe(null);
    expect(spec.buildPath({ id: "../escape" })).toBe(null);
    expect(spec.buildPath({ id: "a/b" })).toBe(null);
    expect(spec.buildPath({ id: null as unknown as string })).toBe(null);
  });
});

describe("isSafePathParam", () => {
  it("accepts ordinary identifiers of 1..128 safe characters", () => {
    expect(isSafePathParam("a")).toBe(true);
    expect(isSafePathParam("attempt-123.json")).toBe(true);
    expect(isSafePathParam("A_b.c-9")).toBe(true);
    expect(isSafePathParam("x".repeat(128))).toBe(true);
  });

  it("refuses non-strings and empty strings", () => {
    expect(isSafePathParam(undefined)).toBe(false);
    expect(isSafePathParam(null)).toBe(false);
    expect(isSafePathParam(123)).toBe(false);
    expect(isSafePathParam({})).toBe(false);
    expect(isSafePathParam(["a"])).toBe(false);
    expect(isSafePathParam("")).toBe(false);
  });

  it("refuses traversal and separator characters", () => {
    expect(isSafePathParam(".")).toBe(false);
    expect(isSafePathParam("..")).toBe(false);
    expect(isSafePathParam("a/b")).toBe(false);
    expect(isSafePathParam("a\\b")).toBe(false);
    expect(isSafePathParam("a?b")).toBe(false);
    expect(isSafePathParam("a#b")).toBe(false);
    expect(isSafePathParam("a b")).toBe(false);
    expect(isSafePathParam("a\tb")).toBe(false);
    expect(isSafePathParam("a\nb")).toBe(false);
    expect(isSafePathParam("a\u0000b")).toBe(false);
  });

  it("refuses strings longer than 128 characters", () => {
    expect(isSafePathParam("x".repeat(129))).toBe(false);
  });
});

describe("isSafeTargetPath", () => {
  it("accepts /v1/ paths with safe segments", () => {
    expect(isSafeTargetPath("/v1/attempts")).toBe(true);
    expect(isSafeTargetPath("/v1/projects/p1/attempts/a1/evidence.json")).toBe(true);
    // Long, but every segment stays within the 128-character parameter limit.
    expect(isSafeTargetPath(`/v1/${("a".repeat(120) + "/").repeat(4) + "b"}`)).toBe(true);
  });

  it("refuses non-strings and non-/v1/ paths", () => {
    expect(isSafeTargetPath(undefined)).toBe(false);
    expect(isSafeTargetPath(null)).toBe(false);
    expect(isSafeTargetPath(42)).toBe(false);
    expect(isSafeTargetPath("")).toBe(false);
    expect(isSafeTargetPath("/v1")).toBe(false);
    expect(isSafeTargetPath("/v1/")).toBe(false);
    expect(isSafeTargetPath("/v2/attempts")).toBe(false);
    expect(isSafeTargetPath("v1/attempts")).toBe(false);
    expect(isSafeTargetPath("//v1/attempts")).toBe(false);
    expect(isSafeTargetPath("/v1//attempts")).toBe(false);
  });

  it("refuses traversal, dot segments, trailing slashes and separators", () => {
    expect(isSafeTargetPath("/v1/..")).toBe(false);
    expect(isSafeTargetPath("/v1/a/../b")).toBe(false);
    expect(isSafeTargetPath("/v1/.")).toBe(false);
    expect(isSafeTargetPath("/v1/./a")).toBe(false);
    expect(isSafeTargetPath("/v1/a/.")).toBe(false);
    expect(isSafeTargetPath("/v1/a/")).toBe(false);
    expect(isSafeTargetPath("/v1/a?b")).toBe(false);
    expect(isSafeTargetPath("/v1/a#b")).toBe(false);
    expect(isSafeTargetPath("/v1/a\\b")).toBe(false);
    expect(isSafeTargetPath("/v1/a b")).toBe(false);
  });

  it("refuses paths longer than 512 characters", () => {
    expect(
      isSafeTargetPath(`/v1/${("a".repeat(120) + "/").repeat(4) + "b".repeat(25)}`),
    ).toBe(false);
    expect(isSafeTargetPath(`/v1/${"a".repeat(505)}`)).toBe(false);
  });
});

describe("lookupWriteOperation", () => {
  it("returns null for ids the production map does not own", () => {
    expect(lookupWriteOperation("attempt-append")).toBeNull();
    expect(lookupWriteOperation("")).toBeNull();
    expect(lookupWriteOperation(undefined)).toBeNull();
    expect(lookupWriteOperation(null)).toBeNull();
    expect(lookupWriteOperation(123)).toBeNull();
    expect(lookupWriteOperation({})).toBeNull();
  });

  it("refuses prototype-polluting ids even against a populated registry", () => {
    const registry = Object.freeze({
      "append-evidence": {
        id: "append-evidence",
        method: "POST",
        scope: "message",
        buildPath: () => "/v1/evidence",
      } satisfies WriteOperationSpec,
    });
    expect(lookupWriteOperation("append-evidence", registry)).not.toBeNull();
    expect(lookupWriteOperation("__proto__", registry)).toBeNull();
    expect(lookupWriteOperation("constructor", registry)).toBeNull();
    expect(lookupWriteOperation("prototype", registry)).toBeNull();
    expect(lookupWriteOperation("", registry)).toBeNull();
  });
});
