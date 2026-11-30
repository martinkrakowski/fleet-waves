// Direct unit tests for the cancel-prepared guard (withRunActiveRefusal) and
// the shared findLiveRunForAttempt helper it delegates to. Cost bounds of the
// checked paths: MAX_LIVE_RUN_SCAN_RUNS (10_000) on runRepo.list(),
// MAX_RUN_ATTEMPT_IDS (1_000) on one run's attemptIds,
// MAX_LIVE_RUN_JOURNAL_ENTRIES (100_000) on one run's journal, and
// MAX_PROTOTYPE_DEPTH (16) on the port prototype walk.
import { describe, expect, it, vi } from "vitest";

import {
  MAX_LIVE_RUN_JOURNAL_ENTRIES,
  MAX_LIVE_RUN_SCAN_RUNS,
  MAX_RUN_ATTEMPT_IDS,
  type CancelPreparedAttemptRequest,
  type CancelPreparedAttemptResult,
  type LaneRunJournalPort,
  type LaneRunRepositoryPort,
} from "@fleet/work-execution";

import { withRunActiveRefusal } from "../server/wiring/work/cancel-prepared-guard.js";

const ATTEMPT_ID = "att-1";
const RUN_ID = "run-0AAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_RUN_ID = "run-0BBBBBBBBBBBBBBBBBBBBBBBBB";
const NOW_ISO = "2026-11-30T00:00:00.000Z";

/** Test doubles are plain objects; the port shape is asserted by the guard itself. */
function asRepo(port: unknown): Pick<LaneRunRepositoryPort, "list"> {
  return port as Pick<LaneRunRepositoryPort, "list">;
}

function asJournal(port: unknown): Pick<LaneRunJournalPort, "listForRun"> {
  return port as Pick<LaneRunJournalPort, "listForRun">;
}

function makeRun(runId: string, attemptIds: unknown): Record<string, unknown> {
  return { runId, attemptIds };
}

function conductEntry(runId: string, state: string): Record<string, unknown> {
  return {
    version: 1,
    entryId: "01ARZ3NDEKTSV4RRFFAZ20X4AB",
    kind: "conduct",
    key: null,
    runId,
    recordedAtIso: NOW_ISO,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  };
}

function makeUseCase(
  result: CancelPreparedAttemptResult = { outcome: "cancelled", capacity: "none-held", attempt: {} as never },
) {
  const cancelPreparedAttempt = vi.fn(
    async (_request: CancelPreparedAttemptRequest): Promise<CancelPreparedAttemptResult> =>
      result,
  );
  return { cancelPreparedAttempt };
}

function makeRepos(
  runs: unknown,
  journal: (runId: string) => unknown = () => [],
): {
  runRepo: Pick<LaneRunRepositoryPort, "list">;
  runJournal: Pick<LaneRunJournalPort, "listForRun">;
} {
  return {
    runRepo: asRepo({ list: async () => runs }),
    runJournal: asJournal({ listForRun: async (runId: string) => journal(runId) }),
  };
}

const REQUEST = { attemptId: ATTEMPT_ID, nowIso: NOW_ISO };

describe("withRunActiveRefusal", () => {
  it("delegates to the use case and returns its result unchanged when runRepo.list() is empty", async () => {
    const cancelled = {
      outcome: "cancelled",
      capacity: "none-held",
      attempt: { id: ATTEMPT_ID },
    } as CancelPreparedAttemptResult;
    const refused = { outcome: "refused", reason: "not-prepared" } as CancelPreparedAttemptResult;
    for (const result of [cancelled, refused]) {
      const useCase = makeUseCase(result);
      const { runRepo, runJournal } = makeRepos([]);
      const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
      await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual(result);
      expect(useCase.cancelPreparedAttempt).toHaveBeenCalledTimes(1);
      expect(useCase.cancelPreparedAttempt).toHaveBeenCalledWith(REQUEST);
    }
  });

  it("delegates to the use case when matching runs have only terminal journal state", async () => {
    for (const terminalState of ["merged", "stopped"]) {
      const useCase = makeUseCase();
      const { runRepo, runJournal } = makeRepos(
        [makeRun(RUN_ID, [ATTEMPT_ID])],
        () => [conductEntry(RUN_ID, terminalState)],
      );
      const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
      await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
        outcome: "cancelled",
        capacity: "none-held",
        attempt: {},
      });
      expect(useCase.cancelPreparedAttempt).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses with run-active and runId when a matching run is in a non-terminal state", async () => {
    // No conduct entries: the journal state defaults to "ready", which is live.
    for (const { runs, journal } of [
      { runs: [makeRun(RUN_ID, [ATTEMPT_ID])], journal: [] as unknown[] },
      { runs: [makeRun(RUN_ID, [ATTEMPT_ID])], journal: [conductEntry(RUN_ID, "running")] },
      { runs: [makeRun(RUN_ID, [ATTEMPT_ID])], journal: [conductEntry(RUN_ID, "parked")] },
      {
        // A terminal entry followed by a non-terminal one: the latest conduct state is live.
        runs: [makeRun(RUN_ID, [ATTEMPT_ID])],
        journal: [conductEntry(RUN_ID, "merged"), conductEntry(RUN_ID, "running")],
      },
    ]) {
      const useCase = makeUseCase();
      const { runRepo, runJournal } = makeRepos(runs, () => journal);
      const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
      await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
        outcome: "refused",
        reason: "run-active",
        runId: RUN_ID,
      });
      expect(useCase.cancelPreparedAttempt).not.toHaveBeenCalled();
    }
  });

  it("refuses with the second run's runId when the first matching run is terminal", async () => {
    const useCase = makeUseCase();
    const { runRepo, runJournal } = makeRepos(
      [makeRun(RUN_ID, [ATTEMPT_ID]), makeRun(OTHER_RUN_ID, [ATTEMPT_ID])],
      (runId: string) => [conductEntry(runId, runId === RUN_ID ? "stopped" : "running")],
    );
    const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
    await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
      outcome: "refused",
      reason: "run-active",
      runId: OTHER_RUN_ID,
    });
    expect(useCase.cancelPreparedAttempt).not.toHaveBeenCalled();
  });

  it("forwards use-case refusal when all matching runs are terminal or absent", async () => {
    for (const reason of ["not-prepared", "attempt-missing", "changed"] as const) {
      const useCase = makeUseCase({ outcome: "refused", reason });
      const { runRepo, runJournal } = makeRepos(
        [makeRun(RUN_ID, ["other-attempt"])],
        (runId: string) => [conductEntry(runId, "stopped")],
      );
      const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
      await expect(guard.cancelPreparedAttempt(REQUEST)).resolves.toEqual({
        outcome: "refused",
        reason,
      });
      expect(useCase.cancelPreparedAttempt).toHaveBeenCalledTimes(1);
    }
  });

  it("propagates runRepo.list and runJournal.listForRun rejections without calling useCase", async () => {
    // Reads are fail-closed: a failed scan propagates, it is never a clean null.
    const boom = new Error("read failed");
    const useCase = makeUseCase();
    const failingRepo = {
      list: async () => {
        throw boom;
      },
    };
    const guard = withRunActiveRefusal(
      useCase,
      asRepo(failingRepo),
      makeRepos([]).runJournal,
    );
    await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toBe(boom);
    expect(useCase.cancelPreparedAttempt).not.toHaveBeenCalled();

    const useCase2 = makeUseCase();
    const failingJournal = {
      listForRun: async () => {
        throw boom;
      },
    };
    const guard2 = withRunActiveRefusal(
      useCase2,
      makeRepos([makeRun(RUN_ID, [ATTEMPT_ID])]).runRepo,
      asJournal(failingJournal),
    );
    await expect(guard2.cancelPreparedAttempt(REQUEST)).rejects.toBe(boom);
    expect(useCase2.cancelPreparedAttempt).not.toHaveBeenCalled();
  });

  it("throws TypeError for invalid ports, accessor methods, or prototype chains past depth 16", async () => {
    const useCase = makeUseCase();
    const validJournal = makeRepos([]).runJournal;
    const validRepo = makeRepos([]).runRepo;

    // Null or primitive ports.
    await expect(
      withRunActiveRefusal(useCase, asRepo(null), validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    await expect(
      withRunActiveRefusal(useCase, asRepo(42), validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    await expect(
      withRunActiveRefusal(useCase, validRepo, asJournal(null)).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    await expect(
      withRunActiveRefusal(useCase, validRepo, asJournal("x")).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);

    // Missing list or listForRun.
    await expect(
      withRunActiveRefusal(useCase, asRepo({}), validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    await expect(
      withRunActiveRefusal(useCase, validRepo, asJournal({})).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);

    // An accessor "method" is refused and its getter is never invoked.
    let repoGetterRuns = 0;
    const accessorRepo = {
      get list(): () => Promise<unknown> {
        repoGetterRuns += 1;
        return async () => [];
      },
    };
    await expect(
      withRunActiveRefusal(useCase, asRepo(accessorRepo), validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(repoGetterRuns).toBe(0);

    let journalGetterRuns = 0;
    const accessorJournal = {
      get listForRun(): (runId: string) => Promise<unknown> {
        journalGetterRuns += 1;
        return async () => [];
      },
    };
    await expect(
      withRunActiveRefusal(useCase, validRepo, asJournal(accessorJournal)).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(journalGetterRuns).toBe(0);

    // A method deeper than MAX_PROTOTYPE_DEPTH (16) is not found: TypeError, getter never invoked.
    let deepGetterRuns = 0;
    const deepRoot = {
      get list(): () => Promise<unknown> {
        deepGetterRuns += 1;
        return async () => [];
      },
    };
    let deepPort: object = deepRoot;
    for (let index = 0; index < 17; index += 1) {
      deepPort = Object.create(deepPort);
    }
    await expect(
      withRunActiveRefusal(useCase, asRepo(deepPort), validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(deepGetterRuns).toBe(0);
  });

  it("throws TypeError or RangeError for invalid attemptId, non-arrays, holes, element getters, and oversized attemptIds", async () => {
    const useCase = makeUseCase();
    const validJournal = makeRepos([]).runJournal;
    const { runRepo } = makeRepos([]);

    // Invalid attemptId: empty or a polluting key.
    for (const badAttemptId of ["", "__proto__", "constructor", "prototype"]) {
      await expect(
        withRunActiveRefusal(useCase, runRepo, validJournal).cancelPreparedAttempt({
          attemptId: badAttemptId,
          nowIso: NOW_ISO,
        }),
      ).rejects.toThrow(TypeError);
    }

    // runRepo.list() results that are not plain dense arrays.
    const sparse: unknown[] = [makeRun(RUN_ID, [ATTEMPT_ID])];
    sparse.length = 2; // a hole at index 1
    for (const bad of [
      undefined,
      null,
      "nope",
      { length: 1, 0: makeRun(RUN_ID, [ATTEMPT_ID]) }, // array-like
      sparse,
    ]) {
      const { runRepo: badRepo } = makeRepos(bad);
      await expect(
        withRunActiveRefusal(useCase, badRepo, validJournal).cancelPreparedAttempt(REQUEST),
      ).rejects.toThrow(TypeError);
    }

    // An element accessor on the runs array is refused and never invoked.
    let elementGetterRuns = 0;
    const getterArray: unknown[] = [];
    getterArray.length = 1;
    Object.defineProperty(getterArray, 0, {
      enumerable: true,
      get() {
        elementGetterRuns += 1;
        return makeRun(RUN_ID, [ATTEMPT_ID]);
      },
    });
    const { runRepo: getterRepo } = makeRepos(getterArray);
    await expect(
      withRunActiveRefusal(useCase, getterRepo, validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(elementGetterRuns).toBe(0);

    // One run's attemptIds: non-array, array-like, hole, or invalid element.
    const sparseAttemptIds: string[] = [ATTEMPT_ID];
    sparseAttemptIds.length = 2;
    for (const badAttemptIds of [
      "x",
      { length: 1, 0: ATTEMPT_ID },
      sparseAttemptIds,
      [""],
      ["__proto__"],
      ["constructor"],
      ["prototype"],
    ]) {
      const { runRepo: badRepo } = makeRepos([makeRun(RUN_ID, badAttemptIds)]);
      await expect(
        withRunActiveRefusal(useCase, badRepo, validJournal).cancelPreparedAttempt(REQUEST),
      ).rejects.toThrow(TypeError);
    }

    // An accessor-valued run.attemptIds is refused and its getter is never run.
    let attemptIdsGetterRuns = 0;
    const accessorAttemptIdsRun: Record<string, unknown> = { runId: RUN_ID };
    Object.defineProperty(accessorAttemptIdsRun, "attemptIds", {
      enumerable: true,
      get() {
        attemptIdsGetterRuns += 1;
        return [ATTEMPT_ID];
      },
    });
    const { runRepo: accessorAttemptIdsRepo } = makeRepos([accessorAttemptIdsRun]);
    await expect(
      withRunActiveRefusal(useCase, accessorAttemptIdsRepo, validJournal).cancelPreparedAttempt(
        REQUEST,
      ),
    ).rejects.toThrow(TypeError);
    expect(attemptIdsGetterRuns).toBe(0);

    // An attemptIds element accessor is refused and never invoked.
    let attemptElementGetterRuns = 0;
    const getterAttemptIds: unknown[] = [];
    getterAttemptIds.length = 1;
    Object.defineProperty(getterAttemptIds, 0, {
      enumerable: true,
      get() {
        attemptElementGetterRuns += 1;
        return ATTEMPT_ID;
      },
    });
    const { runRepo: getterAttemptIdsRepo } = makeRepos([makeRun(RUN_ID, getterAttemptIds)]);
    await expect(
      withRunActiveRefusal(useCase, getterAttemptIdsRepo, validJournal).cancelPreparedAttempt(
        REQUEST,
      ),
    ).rejects.toThrow(TypeError);
    expect(attemptElementGetterRuns).toBe(0);

    // Oversized attemptIds: 1001 entries exceeds MAX_RUN_ATTEMPT_IDS (1_000),
    // a RangeError rather than a TypeError. (The other scan bounds,
    // MAX_LIVE_RUN_SCAN_RUNS = 10_000 runs and
    // MAX_LIVE_RUN_JOURNAL_ENTRIES = 100_000 journal entries, are the same
    // requirePlainArray check at their own limits.)
    const oversized = Array.from({ length: MAX_RUN_ATTEMPT_IDS + 1 }, () => "att");
    const { runRepo: oversizedRepo } = makeRepos([makeRun(RUN_ID, oversized)]);
    await expect(
      withRunActiveRefusal(useCase, oversizedRepo, validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(RangeError);

    // The bounds themselves are the documented constants.
    expect(MAX_RUN_ATTEMPT_IDS).toBe(1_000);
    expect(MAX_LIVE_RUN_SCAN_RUNS).toBe(10_000);
    expect(MAX_LIVE_RUN_JOURNAL_ENTRIES).toBe(100_000);

    // Malformed runJournal.listForRun() results: non-array, array-like,
    // a hole, or an element accessor (never invoked) — TypeError each.
    const sparseJournal: unknown[] = [conductEntry(RUN_ID, "running")];
    sparseJournal.length = 2; // a hole at index 1
    let journalElementGetterRuns = 0;
    const getterJournal: unknown[] = [];
    getterJournal.length = 1;
    Object.defineProperty(getterJournal, 0, {
      enumerable: true,
      get() {
        journalElementGetterRuns += 1;
        return conductEntry(RUN_ID, "running");
      },
    });
    const { runRepo: matchingRepo, runJournal: validJournalForMalformed } = makeRepos(
      [makeRun(RUN_ID, [ATTEMPT_ID])],
    );
    for (const badJournal of [
      undefined,
      null,
      "nope",
      { length: 1, 0: conductEntry(RUN_ID, "running") }, // array-like
      sparseJournal,
      getterJournal,
    ]) {
      const journal = asJournal({ listForRun: async () => badJournal });
      await expect(
        withRunActiveRefusal(useCase, matchingRepo, journal).cancelPreparedAttempt(REQUEST),
      ).rejects.toThrow(TypeError);
    }
    expect(journalElementGetterRuns).toBe(0);
  });

  it("refuses malformed required fields and journal entries without invoking getters", async () => {
    const useCase = makeUseCase();
    const validJournal = makeRepos([]).runJournal;

    // A run record with an accessor-valued runId: TypeError, getter never run.
    let runIdGetterRuns = 0;
    const accessorRun: Record<string, unknown> = {};
    Object.defineProperty(accessorRun, "runId", {
      enumerable: true,
      get() {
        runIdGetterRuns += 1;
        return RUN_ID;
      },
    });
    accessorRun.attemptIds = [ATTEMPT_ID];
    const { runRepo: accessorRepo } = makeRepos([accessorRun]);
    await expect(
      withRunActiveRefusal(useCase, accessorRepo, validJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(runIdGetterRuns).toBe(0);

    // Invalid runId and attemptIds values on a plain record.
    for (const bad of [
      makeRun("", [ATTEMPT_ID]),
      makeRun(RUN_ID, "nope"),
      makeRun(RUN_ID, [42]),
    ]) {
      const { runRepo: badRepo } = makeRepos([bad]);
      await expect(
        withRunActiveRefusal(useCase, badRepo, validJournal).cancelPreparedAttempt(REQUEST),
      ).rejects.toThrow(TypeError);
    }

    // Journal entries that are null, arrays, accessor-carrying, polluting-key
    // carrying, or a Proxy throwing in getOwnPropertyDescriptor: a named
    // error, never a pass.
    const accessorEntry: Record<string, unknown> = { ...conductEntry(RUN_ID, "running") };
    Object.defineProperty(accessorEntry, "state", {
      enumerable: true,
      get() {
        return "stopped";
      },
    });
    for (const badEntry of [
      null,
      [conductEntry(RUN_ID, "running")],
      accessorEntry,
      // An own polluting key, via JSON.parse so it lands as a plain data property.
      JSON.parse('{"kind":"conduct","__proto__":{"x":1}}'),
    ]) {
      const { runRepo, runJournal } = makeRepos(
        [makeRun(RUN_ID, [ATTEMPT_ID])],
        () => [badEntry],
      );
      const guard = withRunActiveRefusal(useCase, runRepo, runJournal);
      await expect(guard.cancelPreparedAttempt(REQUEST)).rejects.toThrow(TypeError);
      expect(useCase.cancelPreparedAttempt).not.toHaveBeenCalled();
    }

    // A Proxy journal entry whose getOwnPropertyDescriptor trap throws (the
    // target carries an own key so the trap is reached).
    const hostileProxy = new Proxy(
      { a: 1 },
      {
        getOwnPropertyDescriptor() {
          throw new TypeError("trap fired");
        },
      },
    );
    const { runRepo, runJournal } = makeRepos(
      [makeRun(RUN_ID, [ATTEMPT_ID])],
      () => [hostileProxy],
    );
    await expect(
      withRunActiveRefusal(useCase, runRepo, runJournal).cancelPreparedAttempt(REQUEST),
    ).rejects.toThrow(TypeError);
    expect(useCase.cancelPreparedAttempt).not.toHaveBeenCalled();
  });
});
