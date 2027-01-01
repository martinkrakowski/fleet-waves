// Allow-list projection tests: projectQuestion, projectQuestionList,
// projectQuestionResult and projectProjectList drop every field not listed,
// turn wrong-typed values into null (never coerce), omit malformed list
// entries and never throw.
import { describe, expect, it } from "vitest";
import {
  projectAskOwnerQuestion,
  projectBriefPreview,
  projectConductorStatus,
  projectContextProposals,
  projectFanOutCost,
  projectLaneRunList,
  projectOutstandingCoordination,
  projectTelemetryStatus,
  projectProjectList,
  projectQuestion,
  projectQuestionResult,
  projectReaperFindingList,
  projectRequestResult,
  projectSeatAssignments,
  projectSeatCatalog,
  projectSeatNext,
  projectUsageSum,
  projectWorkOrder,
  MAX_PROJECTION_ATTEMPTS,
  type WorkOrderResultProjection,
} from "./projections.js";

const FULL_QUESTION = {
  questionId: "q-1",
  revision: 3,
  state: "open",
  doorKind: "dispatch",
  askedBy: "agent-1",
  askedAt: "2026-10-31T00:00:00Z",
  expiresAt: "2026-11-01T00:00:00Z",
  linkedRequestId: "req-1",
  blocks: [{ kind: "dispatch", ref: "wo-1" }],
  recommendation: { optionId: "o1", because: "because" },
  answer: {
    shape: "option",
    optionId: "o1",
    answeredVia: "cli",
    answeredAt: "2026-10-31T01:00:00Z",
    text: "owner's words",
    reason: "owner's reason",
    sessionId: "ses-1",
  },
  title: "T",
  body: "B",
  options: [
    { id: "o1", label: "L", consequence: "C" },
    { id: "o2", label: "L2", consequence: "C2" },
  ],
  extraField: "dropped",
};

const FULL_QUESTION_PROJECTION = {
  questionId: "q-1",
  revision: 3,
  state: "open",
  doorKind: "dispatch",
  askedBy: "agent-1",
  askedAt: "2026-10-31T00:00:00Z",
  expiresAt: "2026-11-01T00:00:00Z",
  linkedRequestId: "req-1",
  blocks: [{ kind: "dispatch", ref: "wo-1" }],
  recommendation: { optionId: "o1" },
  answer: {
    shape: "option",
    optionId: "o1",
    answeredVia: "cli",
    answeredAt: "2026-10-31T01:00:00Z",
  },
  asked: {
    source: "owner-question",
    askedBy: "agent-1",
    title: "T",
    body: "B",
    options: [
      { id: "o1", label: "L", consequence: "C" },
      { id: "o2", label: "L2", consequence: "C2" },
    ],
    recommendationBecause: "because",
  },
};

describe("projectQuestion", () => {
  it("projects a full record and drops the answer's text, reason and sessionId", () => {
    expect(projectQuestion(FULL_QUESTION)).toEqual(FULL_QUESTION_PROJECTION);
  });

  it("turns wrong-typed scalars into null without coercing", () => {
    const projected = projectQuestion({ ...FULL_QUESTION, revision: "3", questionId: 7 });
    expect(projected.revision).toBeNull();
    expect(projected.questionId).toBeNull();
  });

  it("omits malformed block entries", () => {
    const projected = projectQuestion({
      ...FULL_QUESTION,
      blocks: [null, "x", { kind: "k", ref: "r" }],
    });
    expect(projected.blocks).toEqual([{ kind: "k", ref: "r" }]);
  });

  it("omits malformed option entries and drops extra option fields", () => {
    const projected = projectQuestion({
      ...FULL_QUESTION,
      options: [42, { id: "o1", label: "L", consequence: "C", extra: 1 }],
    });
    expect(projected.asked.options).toEqual([{ id: "o1", label: "L", consequence: "C" }]);
  });

  it("does not throw on null, array or string input", () => {
    for (const value of [null, [], "x"]) {
      const projected = projectQuestion(value);
      expect(projected.questionId).toBeNull();
      expect(projected.revision).toBeNull();
      expect(projected.state).toBeNull();
      expect(projected.doorKind).toBeNull();
      expect(projected.askedBy).toBeNull();
      expect(projected.askedAt).toBeNull();
      expect(projected.expiresAt).toBeNull();
      expect(projected.linkedRequestId).toBeNull();
      expect(projected.blocks).toEqual([]);
      expect(projected.recommendation).toEqual({ optionId: null });
      expect(projected.answer).toBeNull();
      expect(projected.asked).toEqual({
        source: "owner-question",
        askedBy: null,
        title: null,
        body: null,
        options: [],
        recommendationBecause: null,
      });
    }
  });
});

describe("projectQuestionResult", () => {
  it("carries no question for non-found outcomes", () => {
    expect(projectQuestionResult({ outcome: "not-found", question: { questionId: "q" } })).toEqual({
      outcome: "not-found",
      question: null,
    });
  });

  it("gives outcome 'unknown' when the outcome is missing", () => {
    expect(projectQuestionResult({})).toEqual({ outcome: "unknown", question: null });
  });
});

describe("projectProjectList", () => {
  it("drops repository, designatedDispatcherHost, clones and gateProcedures", () => {
    const projected = projectProjectList({
      outcome: "OK",
      profiles: [
        {
          projectId: "p-1",
          displayName: "D",
          status: "active",
          defaultBranch: "main",
          policyRevision: "r1",
          maxConcurrentLanes: 4,
          revision: 2,
          updatedAtIso: "2026-10-31T00:00:00Z",
          repository: "/repo",
          designatedDispatcherHost: "host",
          clones: [{ path: "/c" }],
          gateProcedures: [{ name: "g" }],
        },
      ],
    });
    expect(projected.outcome).toBe("OK");
    expect(projected.profiles).toHaveLength(1);
    const profile = projected.profiles[0];
    expect(profile).not.toHaveProperty("repository");
    expect(profile).not.toHaveProperty("designatedDispatcherHost");
    expect(profile).not.toHaveProperty("clones");
    expect(profile).not.toHaveProperty("gateProcedures");
    expect(profile).toEqual({
      projectId: "p-1",
      displayName: "D",
      status: "active",
      defaultBranch: "main",
      policyRevision: "r1",
      maxConcurrentLanes: 4,
      revision: 2,
      updatedAtIso: "2026-10-31T00:00:00Z",
    });
  });

  it("omits non-record profile entries", () => {
    const projected = projectProjectList({
      outcome: "OK",
      profiles: [null, "x", 3, { projectId: "p-1" }],
    });
    expect(projected.profiles).toEqual([
      {
        projectId: "p-1",
        displayName: null,
        status: null,
        defaultBranch: null,
        policyRevision: null,
        maxConcurrentLanes: null,
        revision: null,
        updatedAtIso: null,
      },
    ]);
  });

  it("does not coerce a string maxConcurrentLanes", () => {
    const projected = projectProjectList({
      outcome: "OK",
      profiles: [{ projectId: "p-1", maxConcurrentLanes: "4" }],
    });
    expect(projected.profiles[0]?.maxConcurrentLanes).toBeNull();
  });
});

describe("projectLaneRunList", () => {
  const LISTED = {
    outcome: "listed",
    truncated: false,
    schedule: {
      observedAtIso: "2026-11-02T00:00:00Z",
      halt: "clear",
      driverLeaseLapsed: false,
      trace: "none",
      rows: [
        {
          runId: "run-1",
          baseBranch: "main",
          workOrderId: "wo-1",
          tier: "fix",
          state: "running",
          round: 2,
          placement: "running",
          pendingStep: null,
          park: null,
          leaseLapsed: false,
          workOrderUnreadable: false,
          overlapsWith: [],
          slot: { hostName: "h", slotIndex: 1 },
          admissionWait: null,
        },
        {
          runId: "run-2",
          round: "1",
          slot: null,
          park: { reason: "conflict" },
        },
      ],
      queues: [{ baseBranch: "main", runIds: ["run-1", "run-2"] }],
      sessionStarts: [
        { runId: "run-1", step: "verify", recordedAtIso: "2026-11-02T00:00:01Z", gapMs: 500, underStagger: true },
      ],
      admission: { active: 1, inFlight: 0, maxActiveRuns: 4 },
      caps: null,
    },
  };

  it("turns a wrong-typed round into null and keeps the listed fields", () => {
    const projected = projectLaneRunList(LISTED);
    if (!("rows" in projected)) {
      throw new Error("expected listed");
    }
    expect(projected.rows[1]?.round).toBeNull();
    expect(projected.rows[1]?.runId).toBe("run-2");
    expect(projected.rows[0]?.slot).toEqual({ slotIndex: 1 });
    expect(projected.queues).toEqual([
      { baseBranch: "main", runIds: ["run-1", "run-2"] },
    ]);
    expect(projected.sessionStarts).toHaveLength(1);
  });

  it.each([null, [], "nope"])("does not throw on %p", (input) => {
    expect(projectLaneRunList(input)).toEqual({ outcome: "unknown" });
  });

  it("omits non-record rows", () => {
    const projected = projectLaneRunList({
      outcome: "listed",
      schedule: { rows: [null, "x", 3, { runId: "run-1" }] },
    });
    if (!("rows" in projected)) {
      throw new Error("expected listed");
    }
    expect(projected.rows).toHaveLength(1);
    expect(projected.rows[0]?.runId).toBe("run-1");
  });
});

describe("projectConductorStatus", () => {
  it("counts rows by state, placement, park reason and admission wait", () => {
    const projected = projectConductorStatus({
      outcome: "listed",
      schedule: {
        halt: "halted",
        rows: [
          { state: "running", placement: "running", park: null, admissionWait: null },
          { state: "running", placement: "parked", park: { reason: "conflict" }, admissionWait: "cap" },
          { placement: "waiting", park: { reason: "conflict" }, admissionWait: "package-overlap" },
        ],
        admission: { active: 1, inFlight: 0, maxActiveRuns: 4 },
      },
    });
    if (!("liveRuns" in projected)) {
      throw new Error("expected listed");
    }
    expect(projected.liveRuns).toBe(3);
    expect(projected.halt).toBe("halted");
    expect(projected.admission).toEqual({ active: 1, inFlight: 0, maxActiveRuns: 4 });
    expect(projected.byState).toEqual({ running: 2, unknown: 1 });
    expect(projected.byPlacement).toEqual({ running: 1, parked: 1, waiting: 1 });
    expect(projected.byPark).toEqual({ conflict: 2 });
    expect(projected.byAdmissionWait).toEqual({ cap: 1, "package-overlap": 1 });
  });

  it.each([null, [], "nope"])("does not throw on %p", (input) => {
    expect(projectConductorStatus(input)).toEqual({ outcome: "unknown" });
  });

  it("does not count non-record rows in liveRuns", () => {
    const projected = projectConductorStatus({
      outcome: "listed",
      schedule: { rows: [null, "x", { state: "running", placement: "running" }] },
    });
    if (!("liveRuns" in projected)) {
      throw new Error("expected listed");
    }
    expect(projected.liveRuns).toBe(1);
  });

  it("has exactly the declared keys and no truncated", () => {
    const projected = projectConductorStatus({
      outcome: "listed",
      truncated: true,
      schedule: {
        observedAtIso: "2026-11-02T00:00:00Z",
        halt: "clear",
        driverLeaseLapsed: false,
        admission: { active: 1, inFlight: 0, maxActiveRuns: 4 },
        caps: {
          maxActiveRuns: 4,
          passConcurrency: 2,
          dispatchStaggerMs: 500,
          recordedAtIso: "2026-11-01T00:00:00Z",
        },
        trace: "none",
        rows: [],
      },
    });
    if (!("liveRuns" in projected)) {
      throw new Error("expected listed");
    }
    expect(Object.keys(projected).sort()).toEqual([
      "admission",
      "byAdmissionWait",
      "byPark",
      "byPlacement",
      "byState",
      "caps",
      "driverLeaseLapsed",
      "halt",
      "liveRuns",
      "observedAtIso",
      "outcome",
      "trace",
    ]);
    expect("truncated" in projected).toBe(false);
  });
});

describe("projectBriefPreview", () => {
  it("projects a full previewed shape and keeps only the allow-list", () => {
    const projected = projectBriefPreview({
      outcome: "previewed",
      preview: {
        attemptId: "att-1",
        briefDigest: "a".repeat(64),
        modelAssignment: {
          model: "example-provider/glm-5.3",
          variant: "default",
          seatTool: "opencode",
        },
        seatPlan: {
          version: 1,
          "first-pass": [
            { id: "fp-a", model: "m-1", tool: "opencode", variant: "v", agent: "agent-1", on: ["host-a"] },
          ],
          fix: [],
          review: [],
        },
        acceptance: {
          commitRequired: true,
          diffCheck: true,
          commandCount: 2,
          commandDigests: ["b".repeat(64), "c".repeat(64)],
        },
        prNotesPresent: true,
        selectedKnowledgeVersions: [
          { knowledgeEntryId: "ke-1", version: "1" },
        ],
        worktreePath: "/wt-example",
        ownedPaths: ["packages/example/**"],
        prosePath: ".lane/brief.md",
        manifestPath: ".lane/brief-manifest.json",
      },
    });
    if (!("preview" in projected)) {
      throw new Error("expected previewed");
    }
    expect(Object.keys(projected).sort()).toEqual(["outcome", "preview"]);
    expect(Object.keys(projected.preview).sort()).toEqual([
      "acceptance",
      "attemptId",
      "briefDigest",
      "modelAssignment",
      "prNotesPresent",
      "seatPlan",
      "selectedKnowledgeVersions",
    ]);
    expect(projected.preview.briefDigest).toBe("a".repeat(64));
    expect(projected.preview.modelAssignment).toEqual({
      model: "example-provider/glm-5.3",
      variant: "default",
      seatTool: "opencode",
    });
    expect(projected.preview.seatPlan).toEqual({
      version: 1,
      "first-pass": [
        { id: "fp-a", model: "m-1", tool: "opencode", variant: "v", agent: "agent-1", on: ["host-a"] },
      ],
      fix: [],
      review: [],
    });
    expect(projected.preview.acceptance).toEqual({
      commitRequired: true,
      diffCheck: true,
      commandCount: 2,
      commandDigests: ["b".repeat(64), "c".repeat(64)],
    });
    expect(projected.preview.prNotesPresent).toBe(true);
    expect(projected.preview.selectedKnowledgeVersions).toEqual([
      { knowledgeEntryId: "ke-1", version: "1" },
    ]);
    expect("worktreePath" in projected.preview).toBe(false);
    expect("ownedPaths" in projected.preview).toBe(false);
    expect("prosePath" in projected.preview).toBe(false);
    expect("manifestPath" in projected.preview).toBe(false);
  });

  it("drops extra keys and a non-hex digest", () => {
    const projected = projectBriefPreview({
      outcome: "previewed",
      preview: {
        attemptId: "att-1",
        briefDigest: "not-hex",
        acceptance: {
          commandCount: 1,
          commandDigests: ["short", "d".repeat(64)],
        },
        unexpected: "dropped",
      },
    });
    if (!("preview" in projected)) {
      throw new Error("expected previewed");
    }
    expect(projected.preview.briefDigest).toBeNull();
    expect(projected.preview.acceptance.commandDigests).toEqual(["d".repeat(64)]);
    expect("unexpected" in projected.preview).toBe(false);
  });

  it("projects a rejected outcome with reasonClass and a 500-character reason", () => {
    const projected = projectBriefPreview({
      outcome: "rejected",
      reasonClass: "acceptance-spec-shell",
      reason: "r".repeat(600),
      extra: "dropped",
    });
    expect(projected).toEqual({
      outcome: "rejected",
      reasonClass: "acceptance-spec-shell",
      reason: "r".repeat(500),
    });
    const noClass = projectBriefPreview({
      outcome: "rejected",
      reason: "plain reason",
    });
    expect(noClass).toEqual({
      outcome: "rejected",
      reasonClass: null,
      reason: "plain reason",
    });
  });

  it("returns unknown for garbage input", () => {
    expect(projectBriefPreview(null)).toEqual({ outcome: "unknown" });
    expect(projectBriefPreview("text")).toEqual({ outcome: "unknown" });
    expect(projectBriefPreview({})).toEqual({ outcome: "unknown" });
  });
});

describe("projectAskOwnerQuestion", () => {
  it("projects an asked outcome through the question allow-list", () => {
    const projected = projectAskOwnerQuestion({
      outcome: "asked",
      question: FULL_QUESTION,
      extra: "dropped",
    });
    expect(projected).toEqual({ outcome: "asked", question: FULL_QUESTION_PROJECTION });
  });

  it("projects an exists outcome the same way", () => {
    const projected = projectAskOwnerQuestion({
      outcome: "exists",
      question: FULL_QUESTION,
    });
    expect(projected).toEqual({ outcome: "exists", question: FULL_QUESTION_PROJECTION });
  });

  it("caps a refused reason at 500 characters and drops other fields", () => {
    const projected = projectAskOwnerQuestion({
      outcome: "refused",
      reason: "r".repeat(600),
      question: FULL_QUESTION,
    });
    expect(projected).toEqual({ outcome: "refused", reason: "r".repeat(500) });
    expect(projectAskOwnerQuestion({ outcome: "refused" })).toEqual({
      outcome: "refused",
      reason: null,
    });
    expect(projectAskOwnerQuestion({ outcome: "refused", reason: 7 })).toEqual({
      outcome: "refused",
      reason: null,
    });
  });

  it.each([null, [], "x", {}, 5])("does not throw on %p", (input) => {
    expect(projectAskOwnerQuestion(input)).toEqual({
      outcome: "unknown",
      question: null,
    });
  });
});

describe("projectContextProposals", () => {
  it("projects a proposed outcome with the allow-list per proposal", () => {
    const projected = projectContextProposals({
      outcome: "proposed",
      proposals: [
        {
          proposalId: "pr-1",
          knowledgeEntryId: "ke-1",
          version: "2",
          claimText: "Claim",
          proposedBecause: "Matched",
          dropped: "field",
        },
        null,
        "x",
        { proposalId: 7, version: true, claimText: {} },
      ],
      rankingContextRef: "rc-1",
      extra: "dropped",
    });
    expect(projected).toEqual({
      outcome: "proposed",
      proposals: [
        {
          proposalId: "pr-1",
          knowledgeEntryId: "ke-1",
          version: "2",
          claimText: "Claim",
          proposedBecause: "Matched",
        },
        {
          proposalId: null,
          knowledgeEntryId: null,
          version: null,
          claimText: null,
          proposedBecause: null,
        },
      ],
      rankingContextRef: "rc-1",
    });
  });

  it("caps a rejected reason at 500 characters", () => {
    const projected = projectContextProposals({
      outcome: "rejected",
      reason: "r".repeat(600),
    });
    expect(projected).toEqual({ outcome: "rejected", reason: "r".repeat(500) });
  });

  it("maps a non-string rankingContextRef and a missing proposals list to safe values", () => {
    const projected = projectContextProposals({
      outcome: "proposed",
      proposals: "nope",
      rankingContextRef: 9,
    });
    expect(projected).toEqual({
      outcome: "proposed",
      proposals: [],
      rankingContextRef: null,
    });
  });

  it.each([null, [], "x", {}, 5])("does not throw on %p", (input) => {
    expect(projectContextProposals(input)).toEqual({ outcome: "unknown" });
  });
});

describe("fan-out cost projections", () => {
  const BEST_OF_N = { fanOut: "best-of-n", fanOutN: 3, fanOutBudgetUsd: 1.5 };
  const BEST_OF_N_PROJECTION = {
    mode: "best-of-n",
    n: 3,
    budgetUsd: 1.5,
    costLine: "3 first passes, cap $1.50",
  };

  it("projects best-of-n cost line with multiplier, cap and measured sum", () => {
    expect(projectFanOutCost(BEST_OF_N)).toEqual(BEST_OF_N_PROJECTION);

    const projection = projectUsageSum(
      [
        { usage: { source: "opencode-db", costUsd: 0.1 } },
        { usage: { source: "opencode-db", costUsd: 0.1 } },
      ],
      BEST_OF_N,
    );
    expect(projection.attempts).toBe(2);
    expect(projection.measured).toBe(2);
    expect(projection.notMeasured).toBe(0);
    expect(projection.measuredUsd).toBeCloseTo(0.2);
    expect(projection.fanOut).toEqual(BEST_OF_N_PROJECTION);
    expect(projection.costLine).toBe(
      "3 first passes, cap $1.50 · $0.20 measured over 2 of 2 attempts",
    );
  });

  it("counts an agy-run attempt that carries a cost as measured", () => {
    const projection = projectUsageSum([
      { usage: { source: "agy-run", costUsd: 0.25 } },
    ]);
    expect(projection.measured).toBe(1);
    expect(projection.notMeasured).toBe(0);
    expect(projection.measuredUsd).toBe(0.25);
  });

  it("returns null fanOut and costLine when fanOut is absent, off, or invalid", () => {
    expect(projectFanOutCost(undefined)).toBeNull();
    expect(projectFanOutCost(null)).toBeNull();
    expect(projectFanOutCost({ fanOut: "off" })).toBeNull();
    expect(projectFanOutCost({ fanOut: "something-else" })).toBeNull();
    expect(projectFanOutCost({ fanOut: "best-of-n" })).toBeNull();

    for (const n of [
      0,
      1,
      4,
      2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
      null,
      undefined,
    ]) {
      expect(
        projectFanOutCost({
          fanOut: "best-of-n",
          fanOutN: n,
          fanOutBudgetUsd: 1,
        }),
      ).toBeNull();
    }

    for (const budgetUsd of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "1",
      null,
      undefined,
    ]) {
      expect(
        projectFanOutCost({
          fanOut: "best-of-n",
          fanOutN: 2,
          fanOutBudgetUsd: budgetUsd,
        }),
      ).toBeNull();
    }

    const projection = projectUsageSum([
      { usage: { source: "opencode-db", costUsd: 1 } },
    ]);
    expect(projection.fanOut).toBeNull();
    expect(projection.costLine).toBeNull();
    expect(projection.attempts).toBe(1);
    expect(projection.measured).toBe(1);
    expect(projection.measuredUsd).toBe(1);
  });

  it("keeps $0.00 measured and returns null measuredUsd when all attempts are unmeasured", () => {
    const budget = { fanOut: "best-of-n", fanOutN: 2, fanOutBudgetUsd: 0.5 };

    const freeSeat = projectUsageSum(
      [{ usage: { source: "opencode-db", costUsd: 0 } }],
      budget,
    );
    expect(freeSeat.measured).toBe(1);
    expect(freeSeat.notMeasured).toBe(0);
    expect(freeSeat.measuredUsd).toBe(0);
    expect(freeSeat.costLine).toBe(
      "2 first passes, cap $0.50 · $0.00 measured over 1 of 1 attempts",
    );

    const unmeasured = projectUsageSum(
      [
        { usage: { source: "opencode-db", costUsd: null } },
        { usage: { source: "unavailable", costUsd: 3 } },
        { usage: { source: "opencode-db", costUsd: -1 } },
        { usage: { source: "opencode-db", costUsd: Number.NaN } },
        { usage: { source: "opencode-db", costUsd: Number.POSITIVE_INFINITY } },
        { usage: null },
      ],
      budget,
    );
    expect(unmeasured.attempts).toBe(6);
    expect(unmeasured.measured).toBe(0);
    expect(unmeasured.notMeasured).toBe(6);
    expect(unmeasured.measuredUsd).toBeNull();
    expect(unmeasured.costLine).toBe(
      "2 first passes, cap $0.50 · not measured on any of 6 attempts",
    );
  });

  it("projectWorkOrder stays unchanged when fanOut is absent and includes usageSummary when best-of-n", () => {
    const record = {
      outcome: "found",
      workOrder: { id: "wo-1" },
      attempts: [{ id: "a-1", usage: { source: "opencode-db", costUsd: 0.5 } }],
      activeReservations: [],
    };

    const withoutFanOut = projectWorkOrder(record);
    expect(Object.keys(withoutFanOut).sort()).toEqual([
      "activeReservations",
      "attempts",
      "outcome",
      "workOrder",
    ]);
    expect("usageSummary" in withoutFanOut).toBe(false);

    const withFanOut = projectWorkOrder({
      ...record,
      fanOut: "best-of-n",
      fanOutN: 2,
      fanOutBudgetUsd: 1,
    });
    const found = withFanOut as Extract<
      WorkOrderResultProjection,
      { outcome: "found" }
    >;
    expect(found.outcome).toBe("found");
    expect(found.usageSummary?.attempts).toBe(1);
    expect(found.usageSummary?.measured).toBe(1);
    expect(found.usageSummary?.notMeasured).toBe(0);
    expect(found.usageSummary?.measuredUsd).toBeCloseTo(0.5);
    expect(found.usageSummary?.fanOut?.n).toBe(2);
    expect(found.usageSummary?.costLine).toBe(
      "2 first passes, cap $1.00 · $0.50 measured over 1 of 1 attempts",
    );
  });

  it("projectWorkOrder counts every attempt in the usage summary when attempts exceed the projection limit", () => {
    const attempts = Array.from(
      { length: MAX_PROJECTION_ATTEMPTS + 1 },
      (_, index) => ({
        id: `a-${index}`,
        usage: { source: "opencode-db", costUsd: 1 },
      }),
    );

    const projected = projectWorkOrder({
      outcome: "found",
      workOrder: { id: "wo-1" },
      attempts,
      activeReservations: [],
      fanOut: "best-of-n",
      fanOutN: 2,
      fanOutBudgetUsd: 1,
    });
    const found = projected as Extract<
      WorkOrderResultProjection,
      { outcome: "found" }
    >;
    expect(found.attempts).toHaveLength(MAX_PROJECTION_ATTEMPTS + 1);
    expect(found.attempts[MAX_PROJECTION_ATTEMPTS]?.id).toBe(
      `a-${MAX_PROJECTION_ATTEMPTS}`,
    );
    // The attempt past the bound is still counted, as not measured: the
    // summary never reports fewer attempts than there were.
    expect(found.usageSummary?.attempts).toBe(MAX_PROJECTION_ATTEMPTS + 1);
    expect(found.usageSummary?.measured).toBe(MAX_PROJECTION_ATTEMPTS);
    expect(found.usageSummary?.notMeasured).toBe(1);
    expect(found.usageSummary?.measuredUsd).toBe(MAX_PROJECTION_ATTEMPTS);
    expect(found.usageSummary?.costLine).toBe(
      `2 first passes, cap $1.00 · $${MAX_PROJECTION_ATTEMPTS}.00 measured over ${MAX_PROJECTION_ATTEMPTS} of ${MAX_PROJECTION_ATTEMPTS + 1} attempts · 1 not measured`,
    );
  });

  it("keeps the usage total finite: a cost that would overflow it counts as not measured", () => {
    const projection = projectUsageSum([
      { usage: { source: "opencode-db", costUsd: Number.MAX_VALUE } },
      { usage: { source: "opencode-db", costUsd: Number.MAX_VALUE } },
    ]);
    expect(projection.attempts).toBe(2);
    expect(projection.measured).toBe(1);
    expect(projection.notMeasured).toBe(1);
    expect(projection.measuredUsd).toBe(Number.MAX_VALUE);
  });

  it("does not throw on null, primitives, array holes, throwing getters, prototype keys, or oversized lists", () => {
    expect(projectFanOutCost(null)).toBeNull();
    expect(projectFanOutCost(5)).toBeNull();
    expect(projectFanOutCost("best-of-n")).toBeNull();
    expect(projectFanOutCost([])).toBeNull();

    // A prototype key is never read: only own properties count.
    const inherited = Object.create({
      fanOut: "best-of-n",
      fanOutN: 2,
      fanOutBudgetUsd: 1,
    });
    expect(projectFanOutCost(inherited)).toBeNull();

    const ownProtoKey = {
      fanOut: "best-of-n",
      fanOutN: 2,
      fanOutBudgetUsd: 1,
      ["__proto__"]: { fanOut: "best-of-n" },
    };
    expect(projectFanOutCost(ownProtoKey)).toEqual({
      mode: "best-of-n",
      n: 2,
      budgetUsd: 1,
      costLine: "2 first passes, cap $1.00",
    });

    const hostileBudget = new Proxy(BEST_OF_N, {
      getOwnPropertyDescriptor: () => {
        throw new Error("hostile budget");
      },
    });
    expect(projectFanOutCost(hostileBudget)).toBeNull();

    // A hole is one attempt that was never measured.
    const holey: unknown[] = [];
    holey.length = 2;
    const holeyProjection = projectUsageSum(holey, {
      fanOut: "best-of-n",
      fanOutN: 2,
      fanOutBudgetUsd: 1,
    });
    expect(holeyProjection.attempts).toBe(2);
    expect(holeyProjection.measured).toBe(0);
    expect(holeyProjection.notMeasured).toBe(2);
    expect(holeyProjection.measuredUsd).toBeNull();

    // A throwing getter is one attempt that was never measured, never a throw.
    const throwing = {
      get usage(): unknown {
        throw new Error("unreadable usage");
      },
    };
    const thrownProjection = projectUsageSum([throwing]);
    expect(thrownProjection.attempts).toBe(1);
    expect(thrownProjection.measured).toBe(0);
    expect(thrownProjection.notMeasured).toBe(1);
    expect(thrownProjection.measuredUsd).toBeNull();

    // A list that is not a list, and one that is too long, are refused whole.
    for (const notAList of [null, undefined, 5, "x", {}]) {
      const projection = projectUsageSum(notAList, {
        fanOut: "best-of-n",
        fanOutN: 2,
        fanOutBudgetUsd: 1,
      });
      expect(projection.attempts).toBe(0);
      expect(projection.measured).toBe(0);
      expect(projection.notMeasured).toBe(0);
      expect(projection.measuredUsd).toBeNull();
      expect(projection.costLine).toBe(
        "2 first passes, cap $1.00 · no attempts recorded",
      );
    }

    const oversized = new Array(MAX_PROJECTION_ATTEMPTS + 1).fill({
      usage: { source: "opencode-db", costUsd: 1 },
    });
    const oversizedProjection = projectUsageSum(oversized);
    expect(oversizedProjection.attempts).toBe(MAX_PROJECTION_ATTEMPTS + 1);
    expect(oversizedProjection.measured).toBe(MAX_PROJECTION_ATTEMPTS);
    expect(oversizedProjection.notMeasured).toBe(1);
    expect(oversizedProjection.measuredUsd).toBe(MAX_PROJECTION_ATTEMPTS);

    // A list whose length lies still counts every claimed attempt as not measured; one whose length cannot be read at all is refused whole.
    const lying = new Proxy([] as unknown[], {
      get: (target, key) =>
        key === "length"
          ? MAX_PROJECTION_ATTEMPTS + 1
          : Reflect.get(target, key),
    });
    const lyingProjection = projectUsageSum(lying);
    expect(lyingProjection.attempts).toBe(MAX_PROJECTION_ATTEMPTS + 1);
    expect(lyingProjection.measured).toBe(0);
    expect(lyingProjection.notMeasured).toBe(MAX_PROJECTION_ATTEMPTS + 1);
    expect(lyingProjection.measuredUsd).toBeNull();
    const unreadableLength = new Proxy([] as unknown[], {
      get: (target, key) => {
        if (key === "length") {
          throw new Error("unreadable length");
        }
        return Reflect.get(target, key);
      },
    });
    expect(() => projectUsageSum(unreadableLength)).not.toThrow();
    expect(projectUsageSum(unreadableLength).attempts).toBe(0);
  });

  it("survives a revoked proxy as the budget, as the attempt list and as a usage", () => {
    // A revoked Proxy answers no question: `Array.isArray` throws on it, so
    // every read of it has to be guarded.
    const revokedBudget = Proxy.revocable(BEST_OF_N, {});
    revokedBudget.revoke();
    expect(() => projectFanOutCost(revokedBudget.proxy)).not.toThrow();
    expect(projectFanOutCost(revokedBudget.proxy)).toBeNull();

    const revokedList = Proxy.revocable([] as unknown[], {});
    revokedList.revoke();
    expect(() => projectUsageSum(revokedList.proxy)).not.toThrow();
    const emptyProjection = projectUsageSum(revokedList.proxy);
    expect(emptyProjection.attempts).toBe(0);
    expect(emptyProjection.measured).toBe(0);
    expect(emptyProjection.notMeasured).toBe(0);
    expect(emptyProjection.measuredUsd).toBeNull();
    expect(emptyProjection.fanOut).toBeNull();
    expect(emptyProjection.costLine).toBeNull();

    const revokedUsage = Proxy.revocable(
      { source: "opencode-db", costUsd: 1 },
      {},
    );
    revokedUsage.revoke();
    const unreadableUsage = projectUsageSum([{ usage: revokedUsage.proxy }]);
    expect(unreadableUsage.attempts).toBe(1);
    expect(unreadableUsage.measured).toBe(0);
    expect(unreadableUsage.notMeasured).toBe(1);
    expect(unreadableUsage.measuredUsd).toBeNull();
  });
});

describe("seat projections", () => {
  const ARRAY_LIKE = { length: 1_000_000_000 };

  it("seat projections never throw on a malformed result", () => {
    for (const malformed of [null, [], "not a result", ARRAY_LIKE]) {
      expect(() => projectSeatCatalog(malformed)).not.toThrow();
      expect(() => projectSeatNext(malformed)).not.toThrow();
      expect(() => projectSeatAssignments(malformed)).not.toThrow();
      expect(projectSeatCatalog(malformed).outcome).toBe("unknown");
      expect(projectSeatNext(malformed).outcome).toBe("unknown");
      expect(projectSeatAssignments(malformed).outcome).toBe("unknown");
    }

    const catalog = projectSeatCatalog({
      outcome: "ok",
      unhealthySeatIds: ARRAY_LIKE,
      policy: { rotate: ARRAY_LIKE },
      catalog: {
        seats: ARRAY_LIKE,
        chains: {
          implementer: ARRAY_LIKE,
          fix: ARRAY_LIKE,
          reviewer: ARRAY_LIKE,
        },
      },
    });
    expect(catalog.unhealthySeatIds).toEqual([]);
    expect(catalog.policy?.rotate).toEqual([]);
    expect(catalog.seats).toEqual([]);
    expect(catalog.chains?.implementer).toEqual([]);
    expect(catalog.chains?.fix).toEqual([]);
    expect(catalog.chains?.reviewer).toEqual([]);

    const next = projectSeatNext({
      outcome: "selected",
      seat: { on: ARRAY_LIKE },
      fallbackChain: ARRAY_LIKE,
      skipped: ARRAY_LIKE,
    });
    expect(next.seat?.on).toEqual([]);
    expect(next.fallbackChain).toEqual([]);
    expect(next.skipped).toEqual([]);

    const assignments = projectSeatAssignments({
      outcome: "found",
      implementers: ARRAY_LIKE,
      reviews: ARRAY_LIKE,
    });
    expect(assignments.implementers).toEqual([]);
    expect(assignments.reviews).toEqual([]);

    const wrongTypes = projectSeatNext({
      outcome: 7,
      asOfIso: 9,
      input: [],
      seat: "not a seat",
      ticket: 5,
      fallbackChain: [null, "not a seat"],
      skipped: [null],
    });
    expect(wrongTypes.outcome).toBe("unknown");
    expect(wrongTypes.asOfIso).toBeNull();
    expect(wrongTypes.input).toBeNull();
    expect(wrongTypes.seat).toBeNull();
    expect(wrongTypes.ticket).toBeNull();
    expect(wrongTypes.fallbackChain).toEqual([]);
    expect(wrongTypes.skipped).toEqual([]);
  });

  it("seat projections drop every unlisted field", () => {
    const catalog = projectSeatCatalog({
      outcome: "ok",
      reason: "catalog-code",
      unhealthySeatIds: ["seat-1"],
      policy: {
        rotate: ["first-pass", "review"],
        cooldownMinutes: 30,
        observationCooldownMinutes: 10,
        hostName: "marker-host",
      },
      catalog: {
        plan: { name: "marker-plan" },
        seats: [
          {
            id: "seat-1",
            tool: "opencode",
            model: "provider/model",
            variant: "variant-1",
            agent: "lane",
            costClass: "free",
            health: "healthy",
            state: "active",
            until: "2026-12-24T00:00:00.000Z",
            reason: "marker reason text",
            hostName: "marker-host",
          },
        ],
        chains: {
          implementer: [
            {
              seatId: "seat-1",
              triggers: ["failure"],
              hostName: "marker-host",
            },
          ],
          fix: [],
          reviewer: [{ seatId: "seat-1", triggers: [], path: "marker-path" }],
        },
        hostName: "marker-host",
      },
      hostName: "marker-host",
    });
    expect(catalog).toEqual({
      outcome: "ok",
      reason: "catalog-code",
      unhealthySeatIds: ["seat-1"],
      policy: {
        rotate: ["first-pass", "review"],
        cooldownMinutes: 30,
        observationCooldownMinutes: 10,
      },
      seats: [
        {
          id: "seat-1",
          tool: "opencode",
          model: "provider/model",
          variant: "variant-1",
          agent: "lane",
          costClass: "free",
          health: "healthy",
          state: "active",
          until: "2026-12-24T00:00:00.000Z",
        },
      ],
      chains: {
        implementer: [{ seatId: "seat-1", triggers: ["failure"] }],
        fix: [],
        reviewer: [{ seatId: "seat-1", triggers: [] }],
      },
    });

    const next = projectSeatNext({
      outcome: "pinned",
      asOfIso: "2026-12-23T00:00:00.000Z",
      input: {
        projectId: "project-1",
        role: "review",
        kind: "code-review",
        workOrderId: "wo-1",
        attemptId: "attempt-1",
        round: 1,
        nowIso: "2026-12-23T00:00:00.000Z",
        hostName: "marker-host",
      },
      reason: "seat-code",
      pinReason: "recorded-fail",
      seatIndex: 1,
      seat: {
        id: "seat-1",
        model: "provider/model",
        tool: "opencode",
        variant: "variant-1",
        agent: "lane",
        on: ["failure"],
        costClass: "paid",
        billing: "metered",
        billingMismatch: {
          costClass: "free",
          billing: "plan",
          hostName: "marker-host",
        },
        hostName: "marker-host",
      },
      fallbackChain: [
        {
          id: "seat-2",
          model: "provider/other",
          tool: "opencode",
          variant: null,
          agent: null,
          on: [],
          costClass: null,
          billing: "unknown",
          billingMismatch: null,
          hostName: "marker-host",
        },
      ],
      skipped: [
        {
          id: "seat-3",
          reason: "cooling",
          until: "2026-12-24T00:00:00.000Z",
          observationId: "observation-1",
          hostName: "marker-host",
        },
      ],
      ticket: {
        read: 2,
        revision: 3,
        advisory: true,
        hostName: "marker-host",
      },
      busyUnknown: true,
      startingSeatLine: "seat-line",
      hostName: "marker-host",
    });
    expect(next).toEqual({
      outcome: "pinned",
      asOfIso: "2026-12-23T00:00:00.000Z",
      input: {
        projectId: "project-1",
        role: "review",
        kind: "code-review",
        workOrderId: "wo-1",
        attemptId: "attempt-1",
        round: 1,
        nowIso: "2026-12-23T00:00:00.000Z",
      },
      reason: "seat-code",
      pinReason: "recorded-fail",
      seatIndex: 1,
      seat: {
        id: "seat-1",
        model: "provider/model",
        tool: "opencode",
        variant: "variant-1",
        agent: "lane",
        on: ["failure"],
        costClass: "paid",
        billing: "metered",
        billingMismatch: { costClass: "free", billing: "plan" },
      },
      fallbackChain: [
        {
          id: "seat-2",
          model: "provider/other",
          tool: "opencode",
          variant: null,
          agent: null,
          on: [],
          costClass: null,
          billing: "unknown",
          billingMismatch: null,
        },
      ],
      skipped: [
        {
          id: "seat-3",
          reason: "cooling",
          until: "2026-12-24T00:00:00.000Z",
          observationId: "observation-1",
        },
      ],
      ticket: { read: 2, revision: 3, advisory: true },
      busyUnknown: true,
      startingSeatLine: "seat-line",
    });

    const assignments = projectSeatAssignments({
      outcome: "found",
      workOrderId: "wo-1",
      projectId: "project-1",
      familyRuleHolds: false,
      implementers: [
        {
          attemptId: "attempt-1",
          role: "first-pass",
          round: 0,
          seatId: "seat-1",
          tool: "opencode",
          model: "provider/model",
          variant: "variant-1",
          agent: "lane",
          familyCheck: "pass",
          billing: {
            status: "known",
            billing: "metered",
            costClass: "paid",
            hostName: "marker-host",
          },
          cooling: {
            reason: "cooling",
            until: "2026-12-24T00:00:00.000Z",
            observationId: "observation-1",
            hostName: "marker-host",
          },
          hostName: "marker-host",
        },
      ],
      reviews: [
        {
          attemptId: "attempt-1",
          candidateHeadSha: "0123456789abcdef0123456789abcdef01234567",
          kind: "code-review",
          seatId: "seat-2",
          model: "provider/reviewer",
          receiptId: "receipt-1",
          requestId: "request-1",
          verdict: "passed",
          familyCheck: "unknown",
          hostName: "marker-host",
        },
      ],
      hostName: "marker-host",
    });
    expect(assignments).toEqual({
      outcome: "found",
      workOrderId: "wo-1",
      projectId: "project-1",
      familyRuleHolds: false,
      implementers: [
        {
          attemptId: "attempt-1",
          role: "first-pass",
          round: 0,
          seatId: "seat-1",
          tool: "opencode",
          model: "provider/model",
          variant: "variant-1",
          agent: "lane",
          familyCheck: "pass",
          billing: {
            status: "known",
            billing: "metered",
            costClass: "paid",
          },
          cooling: {
            reason: "cooling",
            until: "2026-12-24T00:00:00.000Z",
            observationId: "observation-1",
          },
        },
      ],
      reviews: [
        {
          attemptId: "attempt-1",
          candidateHeadSha: "0123456789abcdef0123456789abcdef01234567",
          kind: "code-review",
          seatId: "seat-2",
          model: "provider/reviewer",
          receiptId: "receipt-1",
          requestId: "request-1",
          verdict: "passed",
          familyCheck: "unknown",
        },
      ],
    });
  });

  it("a seat reason passes only as a code", () => {
    expect(
      projectSeatCatalog({ outcome: "unknown", reason: "seat available" }).reason,
    ).toBeNull();
    expect(
      projectSeatCatalog({ outcome: "unknown", reason: "a".repeat(65) }).reason,
    ).toBeNull();
    expect(
      projectSeatCatalog({ outcome: "unknown", reason: "Seat_Available" }).reason,
    ).toBeNull();
    expect(
      projectSeatCatalog({ outcome: "unknown", reason: "seat-available" }).reason,
    ).toBe("seat-available");
    expect(
      projectSeatNext({ outcome: "refused", reason: "seat available" }).reason,
    ).toBeNull();
    expect(
      projectSeatNext({ outcome: "refused", reason: "a".repeat(65) }).reason,
    ).toBeNull();
    expect(
      projectSeatNext({ outcome: "refused", reason: "seat-available" }).reason,
    ).toBe("seat-available");
  });
});

describe("projectOutstandingCoordination", () => {
  const REQUEST = {
    id: "r-1",
    projectId: "p-1",
    kind: "relay",
    state: "proposed",
    actionScope: "scope-1",
    expectedHeadSha: "abc",
    proposalDigest: "digest",
    policyRevision: "pol-1",
    decisionRevision: "dec-1",
    grantId: "g-1",
    consumptions: [{ id: "c-1" }, { id: "c-2" }],
    acknowledgements: [{ id: "a-1" }],
    deliveryStatus: "pending",
    deliveryGapReason: "gap",
    revision: 4,
    createdAtIso: "2026-10-31T00:00:00Z",
    updatedAtIso: "2026-10-31T01:00:00Z",
    policyGrant: { a: 1 },
    mergeGrant: { a: 1 },
    grantRecordVersion: 2,
    grantAttemptId: "att-1",
    releaseRoot: "root",
    releaseNonce: "nonce",
    shadowImportGrant: { a: 1 },
    unknownField: "x",
  };
  const PROJECTED_REQUEST = {
    id: "r-1",
    projectId: "p-1",
    kind: "relay",
    state: "proposed",
    actionScope: "scope-1",
    expectedHeadSha: "abc",
    policyRevision: "pol-1",
    deliveryStatus: "pending",
    revision: 4,
    createdAtIso: "2026-10-31T00:00:00Z",
    updatedAtIso: "2026-10-31T01:00:00Z",
    consumptionCount: 2,
    acknowledgementCount: 1,
  };
  const OBSERVATION = {
    observationId: "o-1",
    projectId: "p-1",
    eventKind: "kind",
    sourceAttemptId: "att-1",
    payloadSummary: "summary",
    recordedAtIso: "2026-10-31T00:00:00Z",
  };
  const NOTHING_READABLE = {
    undecidedProposals: null,
    unknownActions: null,
    unacknowledgedRelays: null,
    undeliveredObservations: null,
  };

  it("keeps only the listed fields of a coordination request", () => {
    const projection = projectOutstandingCoordination({
      undecidedProposals: [REQUEST],
      unknownActions: [REQUEST],
      unacknowledgedRelays: [REQUEST],
      undeliveredObservations: [],
      unknownList: [REQUEST],
    });
    expect(projection).toEqual({
      undecidedProposals: [PROJECTED_REQUEST],
      unknownActions: [PROJECTED_REQUEST],
      unacknowledgedRelays: [PROJECTED_REQUEST],
      undeliveredObservations: [],
    });
  });

  it("reads each request list from its own field", () => {
    const projection = projectOutstandingCoordination({
      undecidedProposals: [{ ...REQUEST, id: "r-undecided" }],
      unknownActions: [{ ...REQUEST, id: "r-unknown" }],
      unacknowledgedRelays: [{ ...REQUEST, id: "r-unacknowledged" }],
    });
    expect(projection).toMatchObject({
      undecidedProposals: [{ id: "r-undecided" }],
      unknownActions: [{ id: "r-unknown" }],
      unacknowledgedRelays: [{ id: "r-unacknowledged" }],
    });
  });

  it("keeps only the listed fields of an undelivered observation", () => {
    const projection = projectOutstandingCoordination({
      undeliveredObservations: [{ ...OBSERVATION, unknownField: "x" }],
    });
    expect(projection.undeliveredObservations).toEqual([OBSERVATION]);
  });

  it("answers null for a list it cannot read", () => {
    const projection = projectOutstandingCoordination({
      undecidedProposals: { length: 1, 0: REQUEST },
      unknownActions: "none",
      unacknowledgedRelays: null,
    });
    expect(projection).toEqual(NOTHING_READABLE);
    expect(
      projectOutstandingCoordination({
        undecidedProposals: [{ consumptions: { length: 1 } }],
      }).undecidedProposals?.[0],
    ).toMatchObject({ consumptionCount: null, acknowledgementCount: null });
  });

  it("cuts a long payload summary at 500 characters", () => {
    const projection = projectOutstandingCoordination({
      undeliveredObservations: [
        { ...OBSERVATION, payloadSummary: `${"a".repeat(500)}b` },
      ],
    });
    expect(projection.undeliveredObservations?.[0]?.payloadSummary).toBe(
      "a".repeat(500),
    );
  });

  it("counts a key named constructor like any other", () => {
    const status = projectConductorStatus({
      outcome: "listed",
      schedule: {
        rows: [{ state: "constructor" }, { state: "constructor" }],
      },
    });
    expect(status).toMatchObject({ byState: { constructor: 2 } });
    const telemetry = projectTelemetryStatus({ spans: {}, counters: {} });
    expect(Object.getPrototypeOf(telemetry.spans)).toBeNull();
    expect(Object.getPrototypeOf(telemetry.counters)).toBeNull();
  });

  it("never throws on a value of the wrong type", () => {
    expect(projectOutstandingCoordination(null)).toEqual(NOTHING_READABLE);
    expect(projectOutstandingCoordination(7)).toEqual(NOTHING_READABLE);
    expect(projectOutstandingCoordination([REQUEST])).toEqual(NOTHING_READABLE);
    const projection = projectOutstandingCoordination({
      undecidedProposals: [null, "text"],
      undeliveredObservations: [null, "text", { payloadSummary: 5 }],
    });
    expect(projection.undecidedProposals).toEqual([]);
    expect(projection.undeliveredObservations).toEqual([
      {
        observationId: null,
        projectId: null,
        eventKind: null,
        sourceAttemptId: null,
        recordedAtIso: null,
        payloadSummary: null,
      },
    ]);
  });
});

const FULL_REAPER_FINDING = {
  findingId: "finding-1",
  kind: "merged-worktree",
  subject: "worktree-example-1",
  action: "report",
  state: "open",
  sightings: 3,
  firstSightingIso: "2026-12-20T00:00:00.000Z",
  lastSightingIso: "2026-12-21T00:00:00.000Z",
  revision: 4,
  extraField: "MARKER-EXTRA",
  internalPath: "/MARKER-PATH",
};

const PROJECTED_REAPER_FINDING = {
  findingId: "finding-1",
  kind: "merged-worktree",
  subject: "worktree-example-1",
  action: "report",
  state: "open",
  sightings: 3,
  firstSightingIso: "2026-12-20T00:00:00.000Z",
  lastSightingIso: "2026-12-21T00:00:00.000Z",
  revision: 4,
};

describe("projectReaperFindingList", () => {
  it("drops fields that are not listed", () => {
    const projected = projectReaperFindingList({
      outcome: "listed",
      store: "readable",
      findings: [FULL_REAPER_FINDING],
      total: 1,
      truncated: false,
      extraField: "MARKER-TOP",
      marker: "MARKER-TOP",
    });
    expect(projected).toEqual({
      outcome: "listed",
      store: "readable",
      reason: null,
      total: 1,
      truncated: false,
      findings: [PROJECTED_REAPER_FINDING],
    });
    expect(JSON.stringify(projected)).not.toContain("MARKER");
    const firstFinding = "findings" in projected ? projected.findings[0] : undefined;
    expect(Object.keys(firstFinding ?? {})).toEqual([
      "findingId",
      "kind",
      "subject",
      "action",
      "state",
      "sightings",
      "firstSightingIso",
      "lastSightingIso",
      "revision",
    ]);
  });

  it("reads a malformed result as unknown", () => {
    const unknown = { outcome: "unknown", store: null, reason: null };
    for (const input of [
      null,
      undefined,
      "text",
      7,
      [],
      { findings: [FULL_REAPER_FINDING] },
      { outcome: 7 },
      { outcome: null, store: 7, reason: 9 },
    ]) {
      expect(projectReaperFindingList(input)).toEqual(unknown);
    }
    expect(
      projectReaperFindingList({
        outcome: null,
        store: "readable",
        reason: "kept",
      }),
    ).toEqual({
      outcome: "unknown",
      store: "readable",
      reason: "kept",
    });
  });

  it("keeps a rejected outcome with its store and reason", () => {
    expect(
      projectReaperFindingList({
        outcome: "rejected",
        reason: "invalid-limit",
        store: "readable",
        extraField: "MARKER",
      }),
    ).toEqual({
      outcome: "rejected",
      store: "readable",
      reason: "invalid-limit",
    });
  });

  it("keeps an unreadable store visible", () => {
    const projected = projectReaperFindingList({
      outcome: "listed",
      store: "unreadable",
      reason: "oversized",
      findings: [],
      total: 0,
      truncated: false,
    });
    expect(projected).toEqual({
      outcome: "listed",
      store: "unreadable",
      reason: "oversized",
      total: 0,
      truncated: false,
      findings: [],
    });
  });

  it("turns a missing, null or wrong-typed field into null", () => {
    const projected = projectReaperFindingList({
      outcome: "listed",
      store: 5,
      reason: null,
      total: "1",
      truncated: "false",
      findings: [
        {
          findingId: "finding-1",
          kind: null,
          action: false,
          state: {},
          sightings: "3",
          firstSightingIso: 1,
          lastSightingIso: null,
          revision: "2",
        },
      ],
    });
    expect(projected).toEqual({
      outcome: "listed",
      store: null,
      reason: null,
      total: null,
      truncated: null,
      findings: [
        {
          findingId: "finding-1",
          kind: null,
          subject: null,
          action: null,
          state: null,
          sightings: null,
          firstSightingIso: null,
          lastSightingIso: null,
          revision: null,
        },
      ],
    });
  });

  it("drops reserved keys like any unknown key", () => {
    const input: Record<string, unknown> = {
      outcome: "listed",
      store: "readable",
      total: 1,
      truncated: false,
      findings: [
        {
          ...FULL_REAPER_FINDING,
          constructor: "MARKER-CONSTRUCTOR",
          prototype: "MARKER-PROTOTYPE",
        },
      ],
      constructor: "MARKER-CONSTRUCTOR",
      prototype: "MARKER-PROTOTYPE",
    };
    Object.defineProperty(input, "__proto__", {
      value: "MARKER-PROTO",
      enumerable: true,
    });
    const projected = projectReaperFindingList(input);
    expect(projected).toEqual({
      outcome: "listed",
      store: "readable",
      reason: null,
      total: 1,
      truncated: false,
      findings: [PROJECTED_REAPER_FINDING],
    });
    expect(Object.hasOwn(projected, "__proto__")).toBe(false);
    expect(Object.hasOwn(projected, "constructor")).toBe(false);
    expect(Object.hasOwn(projected, "prototype")).toBe(false);
    const finding = "findings" in projected ? (projected.findings[0] ?? {}) : {};
    expect(Object.hasOwn(finding, "__proto__")).toBe(false);
    expect(Object.hasOwn(finding, "constructor")).toBe(false);
    expect(Object.hasOwn(finding, "prototype")).toBe(false);
  });

  it("treats an array-like findings value as empty and leaves out non-record entries", () => {
    const arrayLike = projectReaperFindingList({
      outcome: "listed",
      store: "readable",
      findings: { length: 1, 0: FULL_REAPER_FINDING },
      total: 1,
      truncated: false,
    });
    expect(arrayLike).toEqual({
      outcome: "listed",
      store: "readable",
      reason: null,
      total: 1,
      truncated: false,
      findings: [],
    });
    const mixed = projectReaperFindingList({
      outcome: "listed",
      store: "readable",
      findings: [null, "text", 5, [], FULL_REAPER_FINDING],
      total: 5,
      truncated: true,
    });
    expect(mixed).toEqual({
      outcome: "listed",
      store: "readable",
      reason: null,
      total: 5,
      truncated: true,
      findings: [PROJECTED_REAPER_FINDING],
    });
  });
});

const REQUEST_VIEW = {
  requestId: "request-example-1",
  revision: 2,
  kind: "dispatch-attempt",
  projectId: "project-example-1",
  target: { attemptId: "attempt-example-1", extraTargetField: "dropped" },
  requestedBy: { via: "web" },
  createdAtIso: "2026-12-30T10:00:00.000Z",
  expiresAtIso: "2026-12-31T10:00:00.000Z",
  updatedAtIso: "2026-12-30T10:05:00.000Z",
  state: "queued",
  claimCount: 0,
  deferredUntilIso: null,
  reason: null,
  linked: null,
  extraField: "dropped",
};

const PROJECTED_REQUEST_VIEW = {
  requestId: "request-example-1",
  revision: 2,
  kind: "dispatch-attempt",
  projectId: "project-example-1",
  target: { attemptId: "attempt-example-1" },
  state: "queued",
  createdAtIso: "2026-12-30T10:00:00.000Z",
  expiresAtIso: "2026-12-31T10:00:00.000Z",
  updatedAtIso: "2026-12-30T10:05:00.000Z",
  deferredUntilIso: null,
};

describe("projectRequestResult", () => {
  it("keeps the listed fields of a request answer", () => {
    const projected = projectRequestResult({
      outcome: "created",
      request: {
        ...REQUEST_VIEW,
        deferredUntilIso: "2026-12-30T12:00:00.000Z",
      },
      extraField: "dropped",
    });
    expect(projected).toEqual({
      outcome: "created",
      request: {
        ...PROJECTED_REQUEST_VIEW,
        deferredUntilIso: "2026-12-30T12:00:00.000Z",
      },
    });
    expect(
      projectRequestResult({
        outcome: "exists",
        request: REQUEST_VIEW,
      }),
    ).toEqual({
      outcome: "exists",
      request: PROJECTED_REQUEST_VIEW,
    });
  });

  it("reads a request answer whose target key does not match its kind as unknown", () => {
    for (const [kind, target] of [
      ["resume-run", { attemptId: "attempt-example-1" }],
      ["dispatch-attempt", { runId: "run-example-1" }],
      ["start-lane-run", { attemptId: "attempt-example-1" }],
      ["prepare-fix", { workOrderId: "work-order-example-1" }],
      ["request-review", { runId: "run-example-1" }],
    ] as const) {
      expect(
        projectRequestResult({
          outcome: "created",
          request: { ...REQUEST_VIEW, kind, target },
        }),
      ).toEqual({ outcome: "unknown" });
    }
    expect(
      projectRequestResult({
        outcome: "created",
        request: {
          ...REQUEST_VIEW,
          kind: "start-lane-run",
          target: { workOrderId: "work-order-example-1" },
        },
      }),
    ).toEqual({
      outcome: "created",
      request: {
        ...PROJECTED_REQUEST_VIEW,
        kind: "start-lane-run",
        target: { workOrderId: "work-order-example-1" },
      },
    });
  });

  it("reads a request answer with an extra recognized target key as unknown", () => {
    for (const [kind, target] of [
      ["resume-run", { runId: "run-example-1", attemptId: "attempt-example-1" }],
      ["resume-run", { runId: "run-example-1", workOrderId: "work-order-example-1" }],
      ["dispatch-attempt", { attemptId: "attempt-example-1", runId: "run-example-1" }],
      ["start-lane-run", { workOrderId: "work-order-example-1", attemptId: "attempt-example-1" }],
    ] as const) {
      expect(
        projectRequestResult({
          outcome: "created",
          request: { ...REQUEST_VIEW, kind, target },
        }),
      ).toEqual({ outcome: "unknown" });
    }
  });

  it("reads a malformed request answer as unknown", () => {
    const validRequest = { requestId: "request-example-1" };
    for (const input of [
      null,
      undefined,
      "text",
      7,
      [],
      {},
      { outcome: "created" },
      { outcome: "created", request: null },
      { outcome: "created", request: [] },
      { outcome: "created", request: "text" },
      { outcome: "created", request: { revision: 1 } },
      { outcome: "created", request: { requestId: 7 } },
      { outcome: "created", request: { requestId: "" } },
      { outcome: "created", request: { length: 1, 0: validRequest } },
      { outcome: "refused", request: validRequest },
      { outcome: "unknown", request: validRequest },
      { outcome: null, request: validRequest },
      { outcome: 7, request: validRequest },
    ]) {
      expect(projectRequestResult(input)).toEqual({ outcome: "unknown" });
    }
  });

  it("drops session, claim and reason from a request answer", () => {
    const projected = projectRequestResult({
      outcome: "created",
      request: {
        ...REQUEST_VIEW,
        sessionId: "session-marker",
        claim: {
          orchestratorId: "orchestrator-marker",
          fence: 3,
          leaseUntilIso: "2026-12-30T11:00:00.000Z",
        },
        claimCount: 2,
        requestedBy: { via: "web", sessionId: "session-marker" },
        reason: {
          reasonKind: "policy",
          detail: "reason-text-marker",
        },
        linked: { attemptId: "attempt-marker", journalKey: "journal-marker" },
      },
    });
    expect(projected).toEqual({
      outcome: "created",
      request: PROJECTED_REQUEST_VIEW,
    });
    const encoded = JSON.stringify(projected);
    expect(encoded).not.toContain("session-marker");
    expect(encoded).not.toContain("orchestrator-marker");
    expect(encoded).not.toContain("reason-text-marker");
    expect(encoded).not.toContain("claimCount");
    expect(encoded).not.toContain("requestedBy");
    expect(encoded).not.toContain("linked");
  });

  it("keeps an unknown target or wrong-typed field as null", () => {
    expect(
      projectRequestResult({
        outcome: "created",
        request: {
          ...REQUEST_VIEW,
          requestId: "request-example-2",
          revision: "2",
          target: { otherId: "dropped" },
        },
      }),
    ).toEqual({
      outcome: "created",
      request: {
        ...PROJECTED_REQUEST_VIEW,
        requestId: "request-example-2",
        revision: null,
        target: null,
      },
    });
    expect(
      projectRequestResult({
        outcome: "created",
        request: {
          ...REQUEST_VIEW,
          target: { length: 1, 0: "attempt-example-1" },
        },
      }),
    ).toEqual({
      outcome: "created",
      request: {
        ...PROJECTED_REQUEST_VIEW,
        target: null,
      },
    });
  });

  it("drops reserved keys from a request answer", () => {
    const request: Record<string, unknown> = {
      ...REQUEST_VIEW,
      constructor: "dropped",
      prototype: "dropped",
    };
    Object.defineProperty(request, "__proto__", {
      value: "dropped",
      enumerable: true,
    });
    const projected = projectRequestResult({ outcome: "created", request });
    expect(projected).toEqual({
      outcome: "created",
      request: PROJECTED_REQUEST_VIEW,
    });
    expect(Object.hasOwn(projected, "__proto__")).toBe(false);
    expect(Object.hasOwn(projected, "constructor")).toBe(false);
    expect(Object.hasOwn(projected, "prototype")).toBe(false);
    const projectedRequest = "request" in projected ? projected.request : null;
    expect(projectedRequest).not.toBeNull();
    expect(Object.hasOwn(projectedRequest ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(projectedRequest ?? {}, "constructor")).toBe(false);
    expect(Object.hasOwn(projectedRequest ?? {}, "prototype")).toBe(false);
    expect(JSON.stringify(projected)).not.toContain("dropped");
  });
});
