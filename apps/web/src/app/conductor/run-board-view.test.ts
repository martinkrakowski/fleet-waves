import { describe, expect, it } from "vitest";
import type { RunCardView } from "./map-runs";
import {
  BOARD_COLUMNS,
  columnOfState,
  columnTitle,
  formatEmptyBoardMessage,
  formatJournalEntryLabel,
  formatLeaseSummary,
  formatParkSummary,
  formatSeatsByRole,
  formatWouldActLabel,
  groupRunsByColumn,
  stateBadgeKind,
} from "./run-board-view";

const CARD: RunCardView = {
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

describe("board columns", () => {
  it("maps every lane run state to exactly one of the six columns", () => {
    expect(BOARD_COLUMNS).toEqual([
      "implement",
      "gate and review",
      "fix",
      "accept and merge",
      "parked",
      "ended",
    ]);
    expect(columnOfState("ready")).toBe("implement");
    expect(columnOfState("dispatching")).toBe("implement");
    expect(columnOfState("running")).toBe("implement");
    expect(columnOfState("collecting")).toBe("implement");
    expect(columnOfState("gating")).toBe("gate and review");
    expect(columnOfState("brief-check")).toBe("gate and review");
    expect(columnOfState("code-review")).toBe("gate and review");
    expect(columnOfState("seat-failed")).toBe("fix");
    expect(columnOfState("fixing")).toBe("fix");
    expect(columnOfState("accepting")).toBe("accept and merge");
    expect(columnOfState("awaiting-premerge")).toBe("accept and merge");
    expect(columnOfState("opening-pr")).toBe("accept and merge");
    expect(columnOfState("pushing")).toBe("accept and merge");
    expect(columnOfState("watching-ci")).toBe("accept and merge");
    expect(columnOfState("merging")).toBe("accept and merge");
    expect(columnOfState("parked")).toBe("parked");
    expect(columnOfState("merged")).toBe("ended");
    expect(columnOfState("stopped")).toBe("ended");
  });

  it("titles the columns", () => {
    expect(columnTitle("implement")).toBe("Implement");
    expect(columnTitle("gate and review")).toBe("Gate and review");
    expect(columnTitle("accept and merge")).toBe("Accept and merge");
  });

  it("groups runs by column and counts them", () => {
    const parked: RunCardView = { ...CARD, runId: "run-2", state: "parked" };
    const stopped: RunCardView = { ...CARD, runId: "run-3", state: "stopped" };
    const grouped = groupRunsByColumn([CARD, parked, stopped]);
    expect(grouped.implement).toEqual([CARD]);
    expect(grouped.parked).toEqual([parked]);
    expect(grouped.ended).toEqual([stopped]);
    expect(grouped.fix).toEqual([]);
  });

  it("derives the badge kind from the column", () => {
    expect(stateBadgeKind("running")).toBe("progress");
    expect(stateBadgeKind("gating")).toBe("gate");
    expect(stateBadgeKind("fixing")).toBe("fix");
    expect(stateBadgeKind("merging")).toBe("accept");
    expect(stateBadgeKind("parked")).toBe("parked");
    expect(stateBadgeKind("stopped")).toBe("ended");
  });
});

describe("formatters", () => {
  it("formats seats by role with none for empty seats", () => {
    expect(formatSeatsByRole(CARD.seatsByRole)).toBe(
      "first-pass none · fix none · review none",
    );
  });

  it("formats park summaries from the parked record", () => {
    const parked: RunCardView = {
      ...CARD,
      state: "parked",
      parked: {
        reason: "halted",
        qualifier: null,
        parkedFrom: "running",
        questionId: null,
        findingCount: null,
        class: "other",
      },
      parkDetail: "waiting for a clear halt marker",
    };
    expect(formatParkSummary(parked)).toBe(
      "parked halted from running · waiting for a clear halt marker",
    );
    expect(formatParkSummary(CARD)).toBeNull();
  });

  it("formats lease summaries with the lapse flag", () => {
    const lapsed: RunCardView = {
      ...CARD,
      lease: {
        holderId: "driver-1",
        fence: 1,
        leaseUntilIso: "2099-01-01T00:00:00.000Z",
        lapsed: true,
      },
    };
    expect(formatLeaseSummary(lapsed)).toBe("lease driver-1 · lapsed");
    const held: RunCardView = {
      ...CARD,
      lease: {
        holderId: "driver-1",
        fence: 1,
        leaseUntilIso: "2099-01-01T00:00:00.000Z",
        lapsed: false,
      },
    };
    expect(formatLeaseSummary(held)).toBe(
      "lease driver-1 · until 2099-01-01T00:00:00.000Z",
    );
    expect(formatLeaseSummary(CARD)).toBeNull();
  });

  it("labels wouldAct entries with would and the round", () => {
    expect(
      formatWouldActLabel({
        entryId: "w1",
        keyKind: "step",
        step: "gate",
        round: null,
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        reasonCode: null,
        detail: null,
      }),
    ).toBe("would gate");
    expect(
      formatWouldActLabel({
        entryId: "w2",
        keyKind: "reaper",
        step: null,
        round: 2,
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        reasonCode: null,
        detail: null,
      }),
    ).toBe("would reaper (r2)");
  });

  it("labels journal entries with the kind, action, outcome and dry-run mark", () => {
    expect(
      formatJournalEntryLabel({
        entryId: "e1",
        kind: "intent",
        key: "k",
        keyKind: "step",
        step: "dispatch",
        runId: "run-1",
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        isWouldAct: false,
        mode: null,
        expectedRevision: null,
        mintedId: null,
        outcome: "completed",
        reasonCode: null,
        detail: null,
        grantId: null,
        state: null,
      }),
    ).toBe("intent dispatch · completed");
    expect(
      formatJournalEntryLabel({
        entryId: "e2",
        kind: "result",
        key: "k",
        keyKind: "stop",
        step: null,
        runId: "run-1",
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        isWouldAct: true,
        mode: "graceful",
        expectedRevision: 3,
        mintedId: null,
        outcome: null,
        reasonCode: null,
        detail: null,
        grantId: null,
        state: null,
      }),
    ).toBe("result stop · open (would)");
  });

  it("distinguishes empty board from filter-hidden runs", () => {
    expect(formatEmptyBoardMessage(0, 0)).toBe("No runs recorded.");
    expect(formatEmptyBoardMessage(7, 0)).toBe(
      "Nothing matches this filter: 7 runs are recorded; the filter hides them.",
    );
    expect(formatEmptyBoardMessage(7, 3)).toBeNull();
  });
});
