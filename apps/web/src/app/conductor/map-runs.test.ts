import { describe, expect, it } from "vitest";
import {
  parseRunCard,
  parseRunDetailEnvelope,
  parseRunsBoardEnvelope,
} from "./map-runs";

const CARD = {
  runId: "run-1",
  workOrderId: "wo-1",
  baseBranch: "main",
  tier: 2,
  state: "running",
  round: 0,
  revision: 1,
  seatPlanRef: "sp",
  cursors: { "first-pass": 0, fix: null, review: null },
  seatsByRole: { "first-pass": null, fix: null, review: null },
  prNumber: null,
  parked: null,
  parkDetail: null,
  parkCount: 0,
  stopMode: null,
  stopRequestedAtIso: null,
  pendingIntent: null,
  latestAttemptId: null,
  attemptCount: 0,
  lease: null,
  wouldAct: [],
  wouldActTruncated: false,
};

function boardEnvelope(runs: unknown[] = [CARD]): unknown {
  return {
    code: "OK",
    result: {
      outcome: "listed",
      schedule: { halt: "clear", driverLeaseLapsed: null },
      runs,
      runsTruncated: false,
    },
  };
}

const JOURNAL_ENTRY = {
  entryId: "e1",
  kind: "intent",
  key: "run-1/r0/dispatch",
  keyKind: "step",
  step: "dispatch",
  runId: "run-1",
  recordedAtIso: "2026-10-20T09:00:00.000Z",
  isWouldAct: false,
  mode: null,
  expectedRevision: null,
  mintedId: null,
  outcome: null,
  reasonCode: null,
  detail: null,
  grantId: null,
  state: null,
};

function detailEnvelope(): unknown {
  return {
    code: "OK",
    result: {
      outcome: "listed",
      halt: "clear",
      driverLeaseLapsed: false,
      run: CARD,
      journal: [JOURNAL_ENTRY],
      journalTruncated: false,
    },
  };
}

function detailEnvelopeWithRun(run: unknown): unknown {
  const envelope = detailEnvelope() as Record<string, unknown>;
  const result = envelope.result as Record<string, unknown>;
  result.run = run;
  return envelope;
}

describe("parseRunsBoardEnvelope", () => {
  it("lists a well-formed board", () => {
    const parsed = parseRunsBoardEnvelope(boardEnvelope());
    expect(parsed?.kind).toBe("listed");
    if (parsed?.kind === "listed") {
      expect(parsed.board.runs).toHaveLength(1);
      expect(parsed.board.runs[0]?.state).toBe("running");
      expect(parsed.board.halt).toBe("clear");
      expect(parsed.board.runsTruncated).toBe(false);
    }
  });

  it("preserves unknown outcome with reason", () => {
    const parsed = parseRunsBoardEnvelope({
      code: "OK",
      result: { outcome: "unknown", reason: "store-unreadable" },
    });
    expect(parsed).toEqual({ kind: "unknown", reason: "store-unreadable" });
  });

  it("refuses unknown outcome without a reason", () => {
    expect(
      parseRunsBoardEnvelope({ code: "OK", result: { outcome: "unknown" } }),
    ).toBeNull();
  });

  it("refuses null, non-object, non-OK code, and missing result", () => {
    expect(parseRunsBoardEnvelope(null)).toBeNull();
    expect(parseRunsBoardEnvelope(undefined)).toBeNull();
    expect(parseRunsBoardEnvelope(3)).toBeNull();
    expect(parseRunsBoardEnvelope("board")).toBeNull();
    expect(parseRunsBoardEnvelope({ code: "NOT_FOUND" })).toBeNull();
    expect(parseRunsBoardEnvelope({ code: "OK" })).toBeNull();
  });

  it("refuses non-array runs, sparse arrays, and a hole", () => {
    expect(
      parseRunsBoardEnvelope(boardEnvelope("nope" as unknown as unknown[])),
    ).toBeNull();
    const sparse = [CARD];
    (sparse as unknown[]).length = 2;
    expect(parseRunsBoardEnvelope(boardEnvelope(sparse))).toBeNull();
  });

  it("refuses wrong primitive types and unknown enums", () => {
    const badState = { ...CARD, state: "teleported" };
    expect(parseRunsBoardEnvelope(boardEnvelope([badState]))).toBeNull();
    const badTier = { ...CARD, tier: 3 };
    expect(parseRunsBoardEnvelope(boardEnvelope([badTier]))).toBeNull();
    const badStop = { ...CARD, stopMode: "sideways" };
    expect(parseRunsBoardEnvelope(boardEnvelope([badStop]))).toBeNull();
    const badTool = {
      ...CARD,
      seatsByRole: {
        "first-pass": {
          seatId: "s",
          model: "m",
          tool: "carrier-pigeon",
          seatIndex: 0,
          variant: null,
        },
        fix: null,
        review: null,
      },
    };
    expect(parseRunsBoardEnvelope(boardEnvelope([badTool]))).toBeNull();
    const badPr = { ...CARD, prNumber: "one" };
    expect(parseRunsBoardEnvelope(boardEnvelope([badPr]))).toBeNull();
  });

  it("refuses an unknown park class but ignores unknown extra fields", () => {
    const badClass = {
      ...CARD,
      parked: {
        reason: "halted",
        qualifier: null,
        parkedFrom: "running",
        questionId: null,
        findingCount: null,
        class: "weather",
      },
    };
    expect(parseRunsBoardEnvelope(boardEnvelope([badClass]))).toBeNull();
    const extra = { ...CARD, brandNewField: 42 };
    const parsed = parseRunsBoardEnvelope(boardEnvelope([extra]));
    expect(parsed?.kind).toBe("listed");
  });

  it("refuses an unknown park reason", () => {
    const badReason = {
      ...CARD,
      parked: {
        reason: "weather",
        qualifier: null,
        parkedFrom: "running",
        questionId: null,
        findingCount: null,
        class: "blocker",
      },
    };
    expect(parseRunsBoardEnvelope(boardEnvelope([badReason]))).toBeNull();
    expect(parseRunDetailEnvelope(detailEnvelopeWithRun(badReason))).toBeNull();
  });

  it("accepts the ci-unreadable park reason", () => {
    const parkedCard = {
      ...CARD,
      parked: {
        reason: "ci-unreadable",
        qualifier: null,
        parkedFrom: "watching-ci",
        questionId: null,
        findingCount: null,
        class: "blocker",
      },
    };
    expect(parseRunsBoardEnvelope(boardEnvelope([parkedCard]))?.kind).toBe("listed");
    expect(parseRunDetailEnvelope(detailEnvelopeWithRun(parkedCard))).not.toBeNull();
  });

  it("the web run map accepts the diff-too-large park reason", () => {
    const parkedCard = {
      ...CARD,
      parked: {
        reason: "diff-too-large",
        qualifier: null,
        parkedFrom: "collecting",
        questionId: null,
        findingCount: null,
        class: "other",
      },
    };
    expect(parseRunsBoardEnvelope(boardEnvelope([parkedCard]))?.kind).toBe("listed");
    expect(parseRunDetailEnvelope(detailEnvelopeWithRun(parkedCard))).not.toBeNull();
  });

  it("accepts a run parked while its result was received", () => {
    const parks = [
      { reason: "receive-refused", qualifier: "lane-head-moved", class: "blocker" },
      { reason: "ambiguous", qualifier: "receive", class: "other" },
    ];
    for (const park of parks) {
      const parkedCard = { ...CARD, parked: { ...park, parkedFrom: "collecting", questionId: null, findingCount: null } };
      expect(parseRunsBoardEnvelope(boardEnvelope([parkedCard]))?.kind).toBe("listed");
    }
    const wouldAct = [{
      entryId: "w1", keyKind: "step", step: "receive", round: 0, recordedAtIso: "2026-10-20T09:00:00.000Z", reasonCode: null, detail: null,
    }];
    expect(parseRunCard({ ...CARD, wouldAct })?.wouldAct).toEqual(wouldAct);
  });

  it("accepts the second-review-unavailable and base-refresh park reasons", () => {
    for (const reason of ["second-review-unavailable", "base-refresh-needed", "base-refresh-conflict"]) {
      const parkedCard = {
        ...CARD,
        parked: { reason, qualifier: null, parkedFrom: "accepting", questionId: null, findingCount: null, class: "other" },
      };
      expect(parseRunsBoardEnvelope(boardEnvelope([parkedCard]))?.kind).toBe("listed");
      expect(parseRunDetailEnvelope(detailEnvelopeWithRun(parkedCard))).not.toBeNull();
    }
  });

  it("refuses an invalid baseBranch", () => {
    for (const baseBranch of ["", "MAIN", "feature/x", "chain//", "chain/A-B", "main ", "chain/a--b"]) {
      const bad = { ...CARD, baseBranch };
      expect(parseRunsBoardEnvelope(boardEnvelope([bad]))).toBeNull();
      expect(parseRunDetailEnvelope(detailEnvelopeWithRun(bad))).toBeNull();
    }
    const chain = { ...CARD, baseBranch: "chain/alpha-beta" };
    expect(parseRunsBoardEnvelope(boardEnvelope([chain]))?.kind).toBe("listed");
  });

  it("refuses a malformed halt marker", () => {
    const envelope = boardEnvelope() as Record<string, unknown>;
    const result = envelope.result as Record<string, unknown>;
    result.schedule = { halt: "maybe", driverLeaseLapsed: null };
    expect(parseRunsBoardEnvelope(envelope)).toBeNull();
  });
});

describe("parseRunDetailEnvelope", () => {
  it("lists run with journal", () => {
    const parsed = parseRunDetailEnvelope(detailEnvelope());
    expect(parsed?.outcome).toBe("listed");
    if (parsed?.outcome === "listed") {
      expect(parsed.run.runId).toBe("run-1");
      expect(parsed.journal).toHaveLength(1);
      expect(parsed.journalTruncated).toBe(false);
    }
  });

  it("passes not-found through", () => {
    expect(
      parseRunDetailEnvelope({
        code: "OK",
        result: { outcome: "not-found" },
      }),
    ).toEqual({ outcome: "not-found" });
  });

  it("preserves unknown outcome with reason", () => {
    expect(
      parseRunDetailEnvelope({
        code: "OK",
        result: { outcome: "unknown", reason: "unknown-schema-version" },
      }),
    ).toEqual({ outcome: "unknown", reason: "unknown-schema-version" });
  });

  it("refuses malformed envelopes without throwing", () => {
    expect(parseRunDetailEnvelope(null)).toBeNull();
    expect(parseRunDetailEnvelope([])).toBeNull();
    expect(parseRunDetailEnvelope({ code: "OK", result: {} })).toBeNull();
    expect(
      parseRunDetailEnvelope({
        code: "OK",
        result: { outcome: "listed", journal: [JOURNAL_ENTRY], run: CARD },
      }),
    ).toBeNull();
    const sparse = [JOURNAL_ENTRY];
    (sparse as unknown[]).length = 2;
    expect(
      parseRunDetailEnvelope({
        code: "OK",
        result: {
          outcome: "listed",
          halt: "clear",
          driverLeaseLapsed: null,
          run: CARD,
          journal: sparse,
          journalTruncated: false,
        },
      }),
    ).toBeNull();
  });
});

describe("parseRunCard", () => {
  it("accepts a known card and ignores extra fields", () => {
    const parsed = parseRunCard({ ...CARD, somethingElse: true });
    expect(parsed?.runId).toBe("run-1");
  });

  it("refuses a sparse wouldAct array", () => {
    const wouldAct = [
      {
        entryId: "w1",
        keyKind: "step",
        step: "gate",
        round: null,
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        reasonCode: null,
        detail: null,
      },
    ];
    (wouldAct as unknown[]).length = 2;
    expect(parseRunCard({ ...CARD, wouldAct })).toBeNull();
  });
});
