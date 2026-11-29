/**
 * Unit tests for the W8b disposition helpers: request building, confirmation
 * copy, and typed response parsing. Every refusal path named in the brief is
 * covered; no path may throw.
 */

import { describe, expect, it } from "vitest";
import {
  DISPOSITION_STATES,
  TERMINAL_ASSESSMENT_STATES,
  buildDispositionRequest,
  canDisposeOnAssessment,
  confirmCopy,
  canPersistDispositionLock,
  clearDispositionLock,
  dispositionLockKey,
  mintDispositionId,
  parseDispositionResponse,
  readDispositionLock,
  writeDispositionLock,
  type DispositionFormInput,
  type DispositionLockStorage,
} from "./disposition-view";

function input(overrides: Partial<DispositionFormInput> = {}): DispositionFormInput {
  return {
    assessmentId: "as-1",
    findingId: "finding-1",
    candidateHeadSha: "0123abc",
    state: "fixed",
    reason: "The null check at line 40 was missing and the fix adds it",
    evidenceRef: "review receipt rr-1",
    recordedBy: undefined,
    recordedAtIso: "2026-11-29T10:00:00.000Z",
    id: "disposition-1",
    ...overrides,
  };
}

describe("buildDispositionRequest", () => {
  it("builds the proxy request for every disposition state", () => {
    for (const state of DISPOSITION_STATES) {
      const request = buildDispositionRequest(input({ state }));
      expect(request.ok).toBe(true);
      if (!request.ok) {
        continue;
      }
      expect(request.findingId).toBe("finding-1");
      expect(request.body.assessmentId).toBe("as-1");
      expect(request.body.disposition).toEqual({
        id: "disposition-1",
        assessmentId: "as-1",
        findingId: "finding-1",
        candidateHeadSha: "0123abc",
        state,
        reason: "The null check at line 40 was missing and the fix adds it",
        evidenceRef: "review receipt rr-1",
        recordedBy: "owner",
        recordedAtIso: "2026-11-29T10:00:00.000Z",
      });
    }
  });

  it("trims values and keeps an injected recordedBy", () => {
    const request = buildDispositionRequest(
      input({
        assessmentId: " as-1 ",
        findingId: " finding-1 ",
        reason: "  fixed by rebasing the branch  ",
        evidenceRef: "  review receipt rr-1  ",
        recordedBy: "reviewer-7",
      }),
    );
    expect(request.ok).toBe(true);
    if (!request.ok) {
      return;
    }
    expect(request.body.assessmentId).toBe("as-1");
    expect(request.body.disposition.findingId).toBe("finding-1");
    expect(request.body.disposition.reason).toBe("fixed by rebasing the branch");
    expect(request.body.disposition.evidenceRef).toBe("review receipt rr-1");
    expect(request.body.disposition.recordedBy).toBe("reviewer-7");
  });

  it("refuses empty or whitespace required fields", () => {
    for (const field of [
      "assessmentId",
      "findingId",
      "candidateHeadSha",
      "reason",
      "evidenceRef",
      "recordedAtIso",
      "id",
    ] as const) {
      for (const value of ["", "   "]) {
        const request = buildDispositionRequest(input({ [field]: value }));
        expect(request.ok).toBe(false);
        if (!request.ok) {
          expect(request.reason).toContain(field);
        }
      }
    }
  });

  it("refuses invalid candidateHeadSha", () => {
    for (const value of [
      "0123ab",
      "a".repeat(41),
      "0123ABC",
      "../escape",
      "not-a-sha",
    ]) {
      const request = buildDispositionRequest(input({ candidateHeadSha: value }));
      expect(request.ok).toBe(false);
      if (!request.ok) {
        expect(request.reason).toContain("candidateHeadSha");
      }
    }
  });

  it("refuses unresolved or unknown disposition state", () => {
    for (const state of ["unresolved", "resolved", "", "FIXED", "whatever"]) {
      const request = buildDispositionRequest(input({ state }));
      expect(request.ok).toBe(false);
      if (!request.ok) {
        expect(request.reason).toContain("disposition");
      }
    }
  });

  it("refuses placeholder reason or evidenceRef", () => {
    for (const value of [
      "tbd",
      "todo",
      "n/a",
      "na",
      "should work",
      "looks right",
      "looks good",
      "lgtm",
      "none",
      "seems",
      "probably",
      "i think",
      "Looks good!",
    ]) {
      const reasonRequest = buildDispositionRequest(input({ reason: value }));
      expect(reasonRequest.ok).toBe(false);
      if (!reasonRequest.ok) {
        expect(reasonRequest.reason).toContain("reason");
      }
      const evidenceRequest = buildDispositionRequest(
        input({ evidenceRef: value }),
      );
      expect(evidenceRequest.ok).toBe(false);
      if (!evidenceRequest.ok) {
        expect(evidenceRequest.reason).toContain("evidenceRef");
      }
    }
    // A sentence that carries evidence is accepted, even one that merely
    // mentions a placeholder word later.
    expect(
      buildDispositionRequest(
        input({
          reason: "The fix reorders the null check; the TODO list was stale",
        }),
      ).ok,
    ).toBe(true);
    expect(
      buildDispositionRequest(
        input({ evidenceRef: "todo.ts:40" }),
      ).ok,
    ).toBe(true);
  });

  it("refuses an over-long reason or evidenceRef", () => {
    expect(buildDispositionRequest(input({ reason: "a".repeat(2001) })).ok).toBe(false);
    expect(buildDispositionRequest(input({ reason: "a".repeat(2000) })).ok).toBe(true);
    expect(
      buildDispositionRequest(input({ evidenceRef: "a".repeat(513) })).ok,
    ).toBe(false);
    expect(
      buildDispositionRequest(input({ evidenceRef: "a".repeat(512) })).ok,
    ).toBe(true);
  });
});

describe("canDisposeOnAssessment", () => {
  it("refuses terminal assessment states", () => {
    for (const state of TERMINAL_ASSESSMENT_STATES) {
      const verdict = canDisposeOnAssessment(state);
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.reason).toContain(state);
      }
    }
  });

  it("allows open assessment states", () => {
    expect(canDisposeOnAssessment("pending")).toEqual({ allowed: true });
    expect(canDisposeOnAssessment("blocked")).toEqual({ allowed: true });
  });
});

describe("confirmCopy", () => {
  it("states what the write does, does not do, and the route that backs it", () => {
    const copy = confirmCopy({
      findingId: "finding-1",
      candidateHeadSha: "0123abcdef",
      assessmentId: "as-1",
      state: "fixed",
    });
    expect(copy.title).toBe("Record this disposition?");
    expect(copy.does).toBe(
      "Records a fixed disposition for finding finding-1 on head 0123abcdef (assessment as-1), and recomputes assessment blockers.",
    );
    expect(copy.doesNot).toBe(
      "Does not modify other findings, start a fix attempt, request acceptance, or merge anything.",
    );
    expect(copy.routeNote).toBe(
      "Live route: POST /v1/findings/finding-1/disposition (operate scope).",
    );
  });

  it("truncates the head to twelve characters in the copy", () => {
    const copy = confirmCopy({
      findingId: "f",
      candidateHeadSha: "a".repeat(40),
      assessmentId: "as",
      state: "refuted",
    });
    expect(copy.does).toContain(`on head ${"a".repeat(12)} `);
  });
});

describe("mintDispositionId", () => {
  it("returns the injected id verbatim", () => {
    expect(mintDispositionId(() => "minted")).toBe("minted");
  });

  it("returns a non-empty id without a generator", () => {
    const id = mintDispositionId();
    expect(id.length).toBeGreaterThan(0);
    expect(mintDispositionId()).not.toBe(mintDispositionId());
  });
});

describe("disposition unknown-outcome lock persistence", () => {
  function memoryStorage(): DispositionLockStorage & {
    readonly map: Map<string, string>;
  } {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };
  }

  it("round-trips a lock record under the per-finding key", () => {
    const storage = memoryStorage();
    writeDispositionLock(
      "finding-1",
      { attemptId: "disposition-1", assessmentId: "as-1" },
      storage,
    );
    expect(readDispositionLock("finding-1", storage)).toEqual({
      attemptId: "disposition-1",
      assessmentId: "as-1",
    });
    expect(storage.map.has(dispositionLockKey("finding-1"))).toBe(true);
  });

  it("reports whether the lock was stored", () => {
    const record = { attemptId: "a", assessmentId: "as-1" };
    expect(writeDispositionLock("finding-1", record, memoryStorage())).toBe(true);
    expect(writeDispositionLock("finding-1", record, null)).toBe(false);
    expect(
      writeDispositionLock(
        "finding-1",
        record,
        {
          getItem: () => null,
          setItem: () => {
            throw new Error("quota");
          },
          removeItem: () => undefined,
        },
      ),
    ).toBe(false);
  });

  it("reads as no lock when the store is null, empty, or malformed", () => {
    expect(readDispositionLock("finding-1", null)).toBeNull();
    expect(readDispositionLock("finding-1", memoryStorage())).toBeNull();
    const broken = memoryStorage();
    broken.setItem(dispositionLockKey("finding-1"), "{not json");
    expect(readDispositionLock("finding-1", broken)).toBeNull();
    const wrongShape = memoryStorage();
    wrongShape.setItem(dispositionLockKey("finding-1"), "[1,2,3]");
    expect(readDispositionLock("finding-1", wrongShape)).toBeNull();
    const missingFields = memoryStorage();
    missingFields.setItem(dispositionLockKey("finding-1"), '{"attemptId":""}');
    expect(readDispositionLock("finding-1", missingFields)).toBeNull();
  });

  it("clears the persisted lock once a definite outcome closes the attempt", () => {
    const storage = memoryStorage();
    writeDispositionLock(
      "finding-1",
      { attemptId: "disposition-1", assessmentId: "as-1" },
      storage,
    );
    clearDispositionLock("finding-1", storage);
    expect(readDispositionLock("finding-1", storage)).toBeNull();
    expect(() => clearDispositionLock("finding-1", null)).not.toThrow();
  });
});

const OK_RECORDED = {
  code: "OK",
  result: {
    outcome: "recorded",
    assessment: { id: "as-1", state: "blocked", revision: 3 },
  },
};

describe("parseDispositionResponse", () => {
  it("parses a recorded envelope into the new assessment state and revision", () => {
    expect(parseDispositionResponse(200, OK_RECORDED)).toEqual({
      kind: "recorded",
      assessmentId: "as-1",
      state: "blocked",
      revision: 3,
    });
  });

  it("returns server rejection reason verbatim", () => {
    expect(
      parseDispositionResponse(200, {
        code: "OK",
        result: { outcome: "rejected", reason: "Assessment not found" },
      }),
    ).toEqual({ kind: "rejected", reason: "Assessment not found" });
    expect(
      parseDispositionResponse(200, {
        code: "OK",
        result: { outcome: "rejected" },
      }),
    ).toEqual({
      kind: "rejected",
      reason: "the API refused the disposition without a reason",
    });
  });

  it("returns typed error for 401, 403, 501 and unexpected HTTP statuses", () => {
    for (const [status, needle] of [
      [401, "401"],
      [403, "403"],
      [501, "501"],
      [418, "418"],
    ] as const) {
      const parsed = parseDispositionResponse(status, null);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") {
        expect(parsed.reason).toContain(needle);
      }
    }
    const notImplemented = parseDispositionResponse(501, {
      code: "NOT_IMPLEMENTED",
      result: null,
    });
    expect(notImplemented.kind).toBe("error");
    if (notImplemented.kind === "error") {
      expect(notImplemented.reason).toContain("NOT_IMPLEMENTED");
    }
  });

  it("reports a 5xx answer as unknown, since the write may have committed", () => {
    for (const status of [500, 502, 503, 504]) {
      const parsed = parseDispositionResponse(status, {
        code: "INTERNAL_ERROR",
        result: null,
      });
      expect(parsed.kind).toBe("unknown");
      if (parsed.kind === "unknown") {
        expect(parsed.reason).toContain(String(status));
      }
    }
    expect(parseDispositionResponse(501, null).kind).toBe("error");
  });

  it("returns typed error when the transport did not answer", () => {
    const parsed = parseDispositionResponse(null, OK_RECORDED);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") {
      expect(parsed.reason).toContain("did not reach");
    }
  });

  it("never treats a non-2xx answer as success, whatever the envelope says", () => {
    const parsed = parseDispositionResponse(404, OK_RECORDED);
    expect(parsed.kind).toBe("error");
  });

  it("reports an unreadable 2xx answer as unknown, never as a definite failure", () => {
    const unreadable: unknown[] = [
      null,
      "nope",
      [],
      {},
      { code: "OK" },
      { code: "INTERNAL_ERROR", result: null },
      { code: "OK", result: { outcome: "recorded", assessment: {} } },
      {
        code: "OK",
        result: {
          outcome: "recorded",
          assessment: { id: "as-1", state: "nope", revision: 1 },
        },
      },
      { code: "OK", result: { outcome: "something-else" } },
      {
        get code(): string {
          throw new Error("boom");
        },
      },
    ];
    for (const payload of unreadable) {
      const parsed = parseDispositionResponse(200, payload);
      expect(parsed.kind).toBe("unknown");
      if (parsed.kind === "unknown") {
        expect(parsed.reason).not.toBe("");
      }
    }
  });

  it("keeps a non-2xx answer a typed error", () => {
    expect(parseDispositionResponse(404, {}).kind).toBe("error");
  });
});

describe("disposition lock storage probe", () => {
  it("accepts working storage and refuses null or throwing storage", () => {
    const map = new Map<string, string>();
    const working = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    expect(canPersistDispositionLock(working)).toBe(true);
    expect(map.size).toBe(0);
    expect(canPersistDispositionLock(null)).toBe(false);
    expect(
      canPersistDispositionLock({
        ...working,
        setItem: () => {
          throw new Error("quota");
        },
      }),
    ).toBe(false);
    expect(
      canPersistDispositionLock({ ...working, setItem: () => undefined }),
    ).toBe(false);
  });
});
