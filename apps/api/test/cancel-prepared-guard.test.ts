import { describe, expect, it } from "vitest";

import type {
  CancelPreparedAttemptPort,
  CancelPreparedAttemptRequest,
  CancelPreparedAttemptResult,
} from "@fleet/work-execution";
import {
  MAX_LIVE_RUN_JOURNAL_ENTRIES,
  MAX_LIVE_RUN_SCAN_RUNS,
  MAX_RUN_ATTEMPT_IDS,
} from "@fleet/work-execution";
import { withRunActiveRefusal } from "../server/wiring/work/cancel-prepared-guard.js";

// Every `runId` below matches LANE_RUN_ID_PATTERN, otherwise
// `laneRunJournalState` short-circuits to 'ready' (a live state) regardless of
// the journal entries.
const RUN_A = "run-01J00000000000000000000001";
const RUN_B = "run-01J00000000000000000000002";
const ATTEMPT_ID = "attempt-01J0000000000000000000000A";
const NOW = "2026-11-30T00:00:00.000Z";

const REQUEST: CancelPreparedAttemptRequest = { attemptId: ATTEMPT_ID, nowIso: NOW };

function conductEntry(runId: string, state: string): Record<string, unknown> {
  return { kind: "conduct", runId, state, at: NOW };
}

function runRecord(runId: string, attemptIds: unknown): Record<string, unknown> {
  return { runId, attemptIds, createdAt: NOW };
}

function stubUseCase(result: unknown, calls: string[]): Pick<CancelPreparedAttemptPort, "cancelPreparedAttempt"> {
  return {
    cancelPreparedAttempt: async (request: CancelPreparedAttemptRequest) => {
      calls.push(`useCase:${request.attemptId}`);
      return result as CancelPreparedAttemptResult;
    },
  };
}

function makeGuard(options: {
  runs: unknown;
  entriesFor?: (runId: string) => unknown;
  useCaseResult?: unknown;
  calls?: string[];
  list?: unknown;
  listForRun?: unknown;
}) {
  const calls = options.calls ?? [];
  const runRepo = {
    list:
      options.list ??
      (async () => options.runs),
  };
  const runJournal = {
    listForRun:
      options.listForRun ??
      (async (runId: string) => (options.entriesFor ?? (() => []))(runId)),
  };
  return withRunActiveRefusal(
    stubUseCase(options.useCaseResult ?? { outcome: "refused", reason: "not-prepared" }, calls),
    runRepo as never,
    runJournal as never,
  );
}

describe("withRunActiveRefusal", () => {
  it("delegates to useCase.cancelPreparedAttempt and returns its result unchanged when runRepo.list() is empty", async () => {
    const calls: string[] = [];
    const delegated = { outcome: "refused", reason: "not-prepared" } as const;
    const guard = makeGuard({ runs: [], useCaseResult: delegated, calls });
    const result = await guard.cancelPreparedAttempt(REQUEST);
    expect(calls).toEqual([`useCase:${ATTEMPT_ID}`]);
    expect(result).toBe(delegated);
  });

  it("treats runs whose latest conduct state is terminal ('merged' or 'stopped') as not live and delegates", async () => {
    for (const terminalState of ["merged", "stopped"]) {
      const calls: string[] = [];
      const delegated = { outcome: "refused", reason: "not-prepared" } as const;
      const guard = makeGuard({
        runs: [runRecord(RUN_A, [ATTEMPT_ID])],
        entriesFor: () => [conductEntry(RUN_A, terminalState)],
        useCaseResult: delegated,
        calls,
      });
      const result = await guard.cancelPreparedAttempt(REQUEST);
      expect(calls).toEqual([`useCase:${ATTEMPT_ID}`]);
      expect(result).toBe(delegated);
    }
  });

  it("refuses with run-active and runId when a matching run is in a non-terminal state", async () => {
    // A run with no conduct entries defaults to 'ready', which is live.
    const calls: string[] = [];
    const guard = makeGuard({ runs: [runRecord(RUN_A, [ATTEMPT_ID])], entriesFor: () => [], calls });
    await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
      outcome: "refused",
      reason: "run-active",
      runId: RUN_A,
    });
    expect(calls).toEqual([]);

    // Non-terminal latest conduct states are live too.
    for (const liveState of ["running", "parked"]) {
      const liveCalls: string[] = [];
      const liveGuard = makeGuard({
        runs: [runRecord(RUN_A, [ATTEMPT_ID])],
        entriesFor: () => [conductEntry(RUN_A, "stopped"), conductEntry(RUN_A, liveState)],
        calls: liveCalls,
      });
      await expect(liveGuard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
        outcome: "refused",
        reason: "run-active",
        runId: RUN_A,
      });
      expect(liveCalls).toEqual([]);
    }
  });

  it("refuses with the second run's runId when the first matching run is terminal and a later one is live", async () => {
    const calls: string[] = [];
    const guard = makeGuard({
      runs: [runRecord(RUN_A, [ATTEMPT_ID]), runRecord(RUN_B, [ATTEMPT_ID])],
      entriesFor: (runId) => [conductEntry(runId, runId === RUN_A ? "stopped" : "running")],
      calls,
    });
    await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
      outcome: "refused",
      reason: "run-active",
      runId: RUN_B,
    });
    expect(calls).toEqual([]);
  });

  it("forwards use-case refusal when all matching runs are terminal or absent", async () => {
    for (const reason of ["not-prepared", "attempt-missing", "changed"] as const) {
      const calls: string[] = [];
      const delegated = { outcome: "refused", reason } as const;
      const guard = makeGuard({
        runs: [runRecord(RUN_A, [ATTEMPT_ID])],
        entriesFor: () => [conductEntry(RUN_A, "merged")],
        useCaseResult: delegated,
        calls,
      });
      await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual(delegated);
      expect(calls).toEqual([`useCase:${ATTEMPT_ID}`]);
    }
  });

  it("forwards the use-case 'cancelled' result unchanged when no run is live", async () => {
    const calls: string[] = [];
    const delegated = {
      outcome: "cancelled",
      attempt: { attemptId: ATTEMPT_ID },
      capacity: "none-held",
    } as unknown as CancelPreparedAttemptResult;
    const guard = makeGuard({ runs: [], useCaseResult: delegated, calls });
    await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toBe(delegated);
    expect(calls).toEqual([`useCase:${ATTEMPT_ID}`]);
  });

  it("propagates runRepo.list and runJournal.listForRun rejections without calling useCase", async () => {
    const listFailure = new Error("run store unavailable");
    const calls: string[] = [];
    const guard = makeGuard({ runs: undefined, list: async () => Promise.reject(listFailure), calls });
    await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toBe(listFailure);
    expect(calls).toEqual([]);

    const journalFailure = new Error("journal unavailable");
    const journalCalls: string[] = [];
    const journalGuard = makeGuard({
      runs: [runRecord(RUN_A, [ATTEMPT_ID])],
      listForRun: async () => Promise.reject(journalFailure),
      calls: journalCalls,
    });
    await expect(journalGuard.cancelPreparedAttempt(REQUEST)).rejects.toBe(journalFailure);
    expect(journalCalls).toEqual([]);
  });

  it("throws TypeError for invalid ports, accessor methods, or prototype chains past depth 16", async () => {
    const calls: string[] = [];
    // Cost bound: the port walk covers at most 16 prototype links
    // (MAX_PROTOTYPE_DEPTH in cancel-prepared-run-active.ts).
    const deepTail = { list: async () => [] };
    let deep: object = deepTail;
    for (let depth = 0; depth < 20; depth += 1) {
      deep = Object.create(deep);
    }
    const accessorRepo: Record<string, unknown> = {};
    Object.defineProperty(accessorRepo, "list", {
      get() {
        throw new Error("port accessor getter must never be invoked");
      },
      enumerable: true,
    });

    const invalidRepos: unknown[] = [null, "repo", 42, {}, accessorRepo, deep];
    for (const runRepo of invalidRepos) {
      const guard = withRunActiveRefusal(
        stubUseCase({ outcome: "refused", reason: "not-prepared" }, calls),
        runRepo as never,
        { listForRun: async () => [] } as never,
      );
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }

    // runJournal gets its own fixtures: each one is a valid runRepo shape, so
    // a failure here can only come from runJournal's own `listForRun` check.
    const accessorJournal: Record<string, unknown> = {};
    Object.defineProperty(accessorJournal, "listForRun", {
      get() {
        throw new Error("port accessor getter must never be invoked");
      },
      enumerable: true,
    });
    const journalTail = { listForRun: async () => [] };
    let deepJournal: object = journalTail;
    for (let depth = 0; depth < 20; depth += 1) {
      deepJournal = Object.create(deepJournal);
    }
    const invalidJournals: unknown[] = [null, "journal", 42, {}, accessorJournal, deepJournal];
    for (const runJournal of invalidJournals) {
      const guard = withRunActiveRefusal(
        stubUseCase({ outcome: "refused", reason: "not-prepared" }, calls),
        { list: async () => [] } as never,
        runJournal as never,
      );
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }
    expect(calls).toEqual([]);
  });

  it("throws TypeError or RangeError for malformed runJournal.listForRun() results without invoking element getters", async () => {
    const calls: string[] = [];
    // Cost bound: MAX_LIVE_RUN_JOURNAL_ENTRIES = 100_000 bounds one run's
    // journal (cancel-prepared-run-active.ts). MAX_RUN_ATTEMPT_IDS = 1_000
    // bounds one run's attemptIds.
    let elementGetterRan = false;
    const withGetter = [conductEntry(RUN_A, "running")];
    Object.defineProperty(withGetter, 0, {
      get() {
        elementGetterRan = true;
        return conductEntry(RUN_A, "running");
      },
      enumerable: true,
    });
    const sparse = new Array(2);
    sparse[1] = conductEntry(RUN_A, "running");
    const badEntryLists: unknown[] = [
      null,
      "not-an-array",
      42,
      { length: 1, 0: conductEntry(RUN_A, "running") },
      sparse,
      withGetter,
    ];
    for (const entries of badEntryLists) {
      const guard = makeGuard({
        runs: [runRecord(RUN_A, [ATTEMPT_ID])],
        listForRun: async () => entries,
        calls,
      });
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }
    // MAX_LIVE_RUN_JOURNAL_ENTRIES (100_000) bounds one run's journal; the
    // length check runs before any entry is read, so filler entries suffice.
    const oversized = Array.from({ length: MAX_LIVE_RUN_JOURNAL_ENTRIES + 1 }, () => null);
    const oversizedGuard = makeGuard({
      runs: [runRecord(RUN_A, [ATTEMPT_ID])],
      listForRun: async () => oversized,
      calls,
    });
    await expect(oversizedGuard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(RangeError);
    expect(elementGetterRan).toBe(false);
    expect(calls).toEqual([]);
  });

  it("throws TypeError for an empty or reserved-key attemptId", async () => {
    const calls: string[] = [];
    for (const attemptId of ["", "__proto__", "constructor", "prototype"]) {
      const guard = makeGuard({
        runs: [],
        calls,
        useCaseResult: { outcome: "refused", reason: "not-prepared" },
      });
      await expect(guard.cancelPreparedAttempt({ attemptId, nowIso: NOW })).rejects.toThrow(TypeError);
    }
    expect(calls).toEqual([]);
  });

  it("throws TypeError or RangeError for invalid attemptIds, non-arrays, holes, element getters, and oversized attemptIds", async () => {
    const calls: string[] = [];
    // Cost bounds: MAX_RUN_ATTEMPT_IDS = 1_000 per run, MAX_LIVE_RUN_SCAN_RUNS
    // = 10_000 for runRepo.list(), MAX_LIVE_RUN_JOURNAL_ENTRIES = 100_000 for
    // runJournal.listForRun() (cancel-prepared-run-active.ts).
    const badLists: unknown[] = [
      "not-an-array",
      42,
      { length: 1, 0: runRecord(RUN_A, [ATTEMPT_ID]) },
      (() => {
        const sparse = new Array(2);
        sparse[1] = runRecord(RUN_A, [ATTEMPT_ID]);
        return sparse;
      })(),
      (() => {
        const withGetter = [runRecord(RUN_A, [ATTEMPT_ID])];
        Object.defineProperty(withGetter, 0, {
          get() {
            throw new Error("element getter must never be invoked");
          },
          enumerable: true,
        });
        return withGetter;
      })(),
    ];
    for (const runs of badLists) {
      const guard = makeGuard({ runs, calls });
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }
    // MAX_LIVE_RUN_SCAN_RUNS (10_000) bounds runRepo.list().
    const oversizedRuns = Array.from({ length: MAX_LIVE_RUN_SCAN_RUNS + 1 }, () => null);
    const oversizedListGuard = makeGuard({ runs: oversizedRuns, calls });
    await expect(oversizedListGuard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(RangeError);

    const badAttemptIds: unknown[] = [
      "not-an-array",
      null,
      { length: 1, 0: ATTEMPT_ID },
      (() => {
        const sparse = new Array(2);
        sparse[1] = ATTEMPT_ID;
        return sparse;
      })(),
      (() => {
        const withGetter = [ATTEMPT_ID];
        Object.defineProperty(withGetter, 0, {
          get() {
            throw new Error("element getter must never be invoked");
          },
          enumerable: true,
        });
        return withGetter;
      })(),
    ];
    for (const attemptIds of badAttemptIds) {
      const guard = makeGuard({ runs: [runRecord(RUN_A, attemptIds)], calls });
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }
    // MAX_RUN_ATTEMPT_IDS (1_000) bounds one run's attemptIds.
    const oversizedAttemptIds = Array.from({ length: MAX_RUN_ATTEMPT_IDS + 1 }, (_v, index) => `attempt-${index}`);
    const oversizedGuard = makeGuard({ runs: [runRecord(RUN_A, oversizedAttemptIds)], calls });
    await expect(oversizedGuard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("refuses malformed required fields and journal entries without invoking getters", async () => {
    const calls: string[] = [];
    const getterThatMustNotRun = () => {
      throw new Error("getter must never be invoked");
    };
    const badRuns: unknown[] = [
      null,
      "run",
      42,
      [runRecord(RUN_A, [ATTEMPT_ID])],
      { attemptIds: [ATTEMPT_ID] },
      { runId: "", attemptIds: [ATTEMPT_ID] },
      { runId: 42, attemptIds: [ATTEMPT_ID] },
      { runId: "__proto__", attemptIds: [ATTEMPT_ID] },
      (() => {
        const record: Record<string, unknown> = {};
        Object.defineProperty(record, "runId", { get: getterThatMustNotRun, enumerable: true });
        record.attemptIds = [ATTEMPT_ID];
        return record;
      })(),
      (() => {
        // The own `attemptIds` accessor is refused without being read.
        const record: Record<string, unknown> = { runId: RUN_A };
        Object.defineProperty(record, "attemptIds", { get: getterThatMustNotRun, enumerable: true });
        return record;
      })(),
      runRecord(RUN_A, { length: 1, 0: ATTEMPT_ID }),
      runRecord(RUN_A, [ATTEMPT_ID, ""]),
    ];
    for (const runs of badRuns) {
      const guard = makeGuard({ runs: [runs], calls });
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }

    // Journal entries are copied getter-free. Each getter below is
    // instrumented with a flag so the assertions prove it was never invoked,
    // and the exact error type is asserted rather than any thrown error.
    let kindGetterRan = false;
    const accessorEntry: Record<string, unknown> = {};
    Object.defineProperty(accessorEntry, "kind", {
      get() {
        kindGetterRan = true;
        return "conduct";
      },
      enumerable: true,
    });
    const badEntryLists: unknown[] = [
      [null],
      [[conductEntry(RUN_A, "running")]],
      [accessorEntry],
      // An own reserved key (as JSON.parse produces) is refused.
      [JSON.parse('{"kind":"conduct","__proto__":{"polluted":true}}') as Record<string, unknown>],
    ];
    for (const entries of badEntryLists) {
      const guard = makeGuard({
        runs: [runRecord(RUN_A, [ATTEMPT_ID])],
        entriesFor: () => entries,
        calls,
      });
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
    }
    // The Proxy's getOwnPropertyDescriptor trap error propagates exactly, which
    // both asserts the named error and proves the trap was the failure point.
    const trapError = new Error("getOwnPropertyDescriptor trap");
    const trapGuard = makeGuard({
      runs: [runRecord(RUN_A, [ATTEMPT_ID])],
      entriesFor: () => [new Proxy({ kind: "conduct" }, { getOwnPropertyDescriptor() { throw trapError; } })],
      calls,
    });
    await expect(trapGuard.cancelPreparedAttempt(REQUEST)).rejects.toBe(trapError);
    expect(kindGetterRan).toBe(false);
    expect(calls).toEqual([]);
    // Known gap (not fixed in this tests-only lane): a run record may still
    // carry unrelated own accessors or own reserved keys; only 'runId' and
    // 'attemptIds' are inspected today.
  });
});
