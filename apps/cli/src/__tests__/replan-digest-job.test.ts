// Lane DT13: the replan-digest daemon job — refusals, skips, budget and tick order.
import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  RunDaemonTickUseCase,
  buildDaemonStatusRecord,
  type DaemonJobPassRequest,
  type DaemonRepositoryRef,
  type DaemonStatusFileRead,
  type DaemonStatusRecord,
  type RunDaemonTickDependencies,
  type RunDaemonTickRequest,
} from "@fleet/work-execution";

import {
  ReplanDigestJob,
  type ProposeReplanDryRunPort,
  type ProposeReplanDryRunResult,
} from "../daemon/replan-digest-job.js";

const NOW = "2026-12-18T10:00:00.000Z";
const DEADLINE = "2026-12-18T10:00:45.000Z";
const TICK_ID = `tick-0${"1".repeat(25)}`;
const REPO_DIGEST = "00000000000a";

function passRequest(
  overrides: Partial<DaemonJobPassRequest> = {},
): DaemonJobPassRequest {
  return { nowIso: NOW, deadlineIso: DEADLINE, ...overrides };
}

class FakeStatus {
  readValue: DaemonStatusFileRead = { status: "missing" };
  throwOnRead = false;
  readCalls = 0;

  async read(): Promise<DaemonStatusFileRead> {
    this.readCalls += 1;
    if (this.throwOnRead) {
      throw new Error("status store failed");
    }
    return this.readValue;
  }
}

class FakeProposeReplan implements ProposeReplanDryRunPort {
  readonly calls: { readonly deadlineIso: string }[] = [];
  result: unknown = { outcome: "completed" };
  throwOnCall = false;
  onCall: ((input: { readonly deadlineIso: string }) => void) | undefined;

  async proposeReplan(input: {
    readonly deadlineIso: string;
  }): Promise<ProposeReplanDryRunResult> {
    this.calls.push(input);
    this.onCall?.(input);
    if (this.throwOnCall) {
      throw new Error("replan failed");
    }
    return this.result as ProposeReplanDryRunResult;
  }
}

function statusWithCompletedDigest(
  finishedAtIso: string,
): DaemonStatusFileRead {
  const record: DaemonStatusRecord = {
    version: 1,
    tickId: TICK_ID,
    startedAtIso: finishedAtIso,
    finishedAtIso,
    exitCode: 0,
    paused: false,
    halted: false,
    forgeReachable: true,
    jobs: [
      {
        jobId: "replan-digest",
        outcome: "completed",
        reasonCode: null,
        leaseFence: 1,
        durationMs: 1,
        nextNotBeforeIso: null,
        consecutiveBudgetExhausted: 0,
      },
    ],
    repositories: [],
    notifierCursor: null,
  };
  return { status: "ok", record };
}

describe("ReplanDigestJob (DT13)", () => {
  it("refuses null, non-object, or throwing-getter pass request with invalid-clock", async () => {
    const job = new ReplanDigestJob({ status: new FakeStatus() });
    const throwingNow = {
      get nowIso(): string {
        throw new Error("clock failed");
      },
      deadlineIso: DEADLINE,
    };
    const throwingDeadline = {
      nowIso: NOW,
      get deadlineIso(): string {
        throw new Error("clock failed");
      },
    };
    const requests: readonly unknown[] = [
      null,
      "request",
      42,
      [],
      throwingNow,
      throwingDeadline,
    ];

    for (const request of requests) {
      expect(await job.pass(request as DaemonJobPassRequest)).toEqual({
        outcome: "refused",
        reasonCode: "invalid-clock",
      });
    }
  });

  it("refuses invalid nowIso or deadlineIso with invalid-clock", async () => {
    const job = new ReplanDigestJob({ status: new FakeStatus() });
    const cases: readonly (readonly [string, string])[] = [
      ["not-a-time", DEADLINE],
      ["2026-12-18", DEADLINE],
      [NOW, "not-a-time"],
      [NOW, "2026-12-18"],
    ];

    for (const [nowIso, deadlineIso] of cases) {
      expect(await job.pass(passRequest({ nowIso, deadlineIso }))).toEqual({
        outcome: "refused",
        reasonCode: "invalid-clock",
      });
    }
  });

  it("skips with replan-unavailable when proposeReplan port is absent", async () => {
    const status = new FakeStatus();
    const job = new ReplanDigestJob({ status });

    expect(await job.pass(passRequest())).toEqual({
      outcome: "skipped",
      reasonCode: "replan-unavailable",
    });
    expect(status.readCalls).toBe(0);
  });

  it("treats missing, unreadable, throwing, malformed, or non-array-jobs status as not run today", async () => {
    const throwingRecord = {};
    Object.defineProperty(throwingRecord, "jobs", {
      get: () => {
        throw new Error("record failed");
      },
    });
    const throwingRead = {};
    Object.defineProperty(throwingRead, "status", {
      get: () => {
        throw new Error("read failed");
      },
    });
    const reads: readonly DaemonStatusFileRead[] = [
      { status: "missing" },
      { status: "unreadable" },
      null as unknown as DaemonStatusFileRead,
      { status: "ok", record: null } as unknown as DaemonStatusFileRead,
      { status: "ok", record: [] } as unknown as DaemonStatusFileRead,
      {
        status: "ok",
        record: { jobs: "not-an-array" },
      } as unknown as DaemonStatusFileRead,
      {
        status: "ok",
        record: throwingRecord,
      } as unknown as DaemonStatusFileRead,
      throwingRead as unknown as DaemonStatusFileRead,
    ];

    for (const readValue of reads) {
      const status = new FakeStatus();
      status.readValue = readValue;
      const proposal = new FakeProposeReplan();
      const job = new ReplanDigestJob({ status, proposeReplan: proposal });

      expect(await job.pass(passRequest())).toEqual({
        outcome: "completed",
        progressed: false,
      });
      expect(proposal.calls).toEqual([{ deadlineIso: DEADLINE }]);
    }

    const throwingStatus = new FakeStatus();
    throwingStatus.throwOnRead = true;
    const proposal = new FakeProposeReplan();
    const job = new ReplanDigestJob({
      status: throwingStatus,
      proposeReplan: proposal,
    });
    expect(await job.pass(passRequest())).toEqual({
      outcome: "completed",
      progressed: false,
    });
    expect(proposal.calls).toEqual([{ deadlineIso: DEADLINE }]);
  });

  it("skips with already-digested-today when completed on the same UTC day", async () => {
    const status = new FakeStatus();
    status.readValue = statusWithCompletedDigest("2026-12-18T08:00:00.000Z");
    const proposal = new FakeProposeReplan();
    const job = new ReplanDigestJob({ status, proposeReplan: proposal });

    expect(await job.pass(passRequest())).toEqual({
      outcome: "skipped",
      reasonCode: "already-digested-today",
    });
    expect(proposal.calls).toHaveLength(0);
  });

  it("runs proposeReplan when previous completed run was on a prior UTC day", async () => {
    const status = new FakeStatus();
    status.readValue = statusWithCompletedDigest("2026-12-17T23:59:59.000Z");
    const proposal = new FakeProposeReplan();
    const job = new ReplanDigestJob({ status, proposeReplan: proposal });

    expect(await job.pass(passRequest())).toEqual({
      outcome: "completed",
      progressed: false,
    });
    expect(proposal.calls).toEqual([{ deadlineIso: DEADLINE }]);
  });

  it("returns budget-exhausted without calling proposeReplan when under 2s remain", async () => {
    const proposal = new FakeProposeReplan();
    const job = new ReplanDigestJob({
      status: new FakeStatus(),
      proposeReplan: proposal,
    });

    expect(
      await job.pass(passRequest({ deadlineIso: "2026-12-18T10:00:01.999Z" })),
    ).toEqual({
      outcome: "budget-exhausted",
      progressed: false,
    });
    expect(proposal.calls).toHaveLength(0);
  });

  it("refuses with replan-failed when proposeReplan throws", async () => {
    const proposal = new FakeProposeReplan();
    proposal.throwOnCall = true;
    const job = new ReplanDigestJob({
      status: new FakeStatus(),
      proposeReplan: proposal,
    });

    expect(await job.pass(passRequest())).toEqual({
      outcome: "refused",
      reasonCode: "replan-failed",
    });
  });

  it("refuses with replan-malformed on null, non-object, unknown outcome, or throwing getter", async () => {
    const throwingOutcome = {};
    Object.defineProperty(throwingOutcome, "outcome", {
      get: () => {
        throw new Error("result failed");
      },
    });
    const results: readonly unknown[] = [
      null,
      "completed",
      42,
      [],
      { outcome: "unknown" },
      throwingOutcome,
    ];

    for (const result of results) {
      const proposal = new FakeProposeReplan();
      proposal.result = result;
      const job = new ReplanDigestJob({
        status: new FakeStatus(),
        proposeReplan: proposal,
      });

      expect(await job.pass(passRequest())).toEqual({
        outcome: "refused",
        reasonCode: "replan-malformed",
      });
    }
  });

  it("propagates safe refusal reasonCode and sanitizes unsafe or empty reasonCode", async () => {
    const secretShape = `sk-${"a".repeat(24)}`;
    const cases: readonly (readonly [unknown, string])[] = [
      [{ outcome: "refused", reasonCode: "policy-veto" }, "policy-veto"],
      [{ outcome: "refused", reasonCode: "" }, "replan-refused"],
      [{ outcome: "refused", reasonCode: "Not A Code" }, "replan-refused"],
      [{ outcome: "refused" }, "replan-refused"],
      [{ outcome: "refused", reasonCode: secretShape }, "replan-refused"],
    ];

    for (const [result, expectedReason] of cases) {
      const proposal = new FakeProposeReplan();
      proposal.result = result;
      const job = new ReplanDigestJob({
        status: new FakeStatus(),
        proposeReplan: proposal,
      });

      expect(await job.pass(passRequest())).toEqual({
        outcome: "refused",
        reasonCode: expectedReason,
      });
    }
  });

  it("completes with progressed false on dry-run completion and stores nothing", async () => {
    const status = new FakeStatus();
    const proposal = new FakeProposeReplan();
    const job = new ReplanDigestJob({ status, proposeReplan: proposal });

    expect(await job.pass(passRequest())).toEqual({
      outcome: "completed",
      progressed: false,
    });
    expect(proposal.calls).toEqual([{ deadlineIso: DEADLINE }]);
    expect(status.readValue).toEqual({ status: "missing" });
  });
});

describe("RunDaemonTickUseCase replan-digest ordering (DT13)", () => {
  it("places replan-digest last in RunDaemonTickUseCase job order", async () => {
    const calls: string[] = [];
    const proposal = new FakeProposeReplan();
    proposal.onCall = () => calls.push("replan-digest");
    const replanStatus = new FakeStatus();
    const replanDigest = new ReplanDigestJob({
      status: replanStatus,
      proposeReplan: proposal,
    });
    const repository: DaemonRepositoryRef = {
      owner: "fleet",
      repo: "v2",
      repoDigest: REPO_DIGEST,
      projectId: "project-1",
      policy: {
        policyRevision: "rev-1",
        updateBranch: false,
        veto: { mode: "off" },
      },
    };
    const dependencies: RunDaemonTickDependencies = {
      isProxy: types.isProxy,
      pause: { read: async () => ({ state: "clear", record: null }) },
      halt: { read: async () => ({ state: "clear", record: null }) },
      status: {
        read: async () => ({ status: "missing" }),
        write: async (input) => buildDaemonStatusRecord(input),
      },
      lease: {
        acquire: async (request) => ({
          outcome: "ok",
          lease: {
            version: 1,
            scope: request.scope,
            holderId: request.holderId,
            fence: 1,
            leaseUntilIso: request.leaseUntilIso,
          },
        }),
        release: async (request) => ({
          outcome: "ok",
          lease: {
            version: 1,
            scope: request.scope,
            holderId: request.holderId,
            fence: request.fence,
            leaseUntilIso: request.nowIso,
          },
        }),
        read: async () => null,
      },
      events: { append: async () => ({ appended: 0 }) },
      queue: { listMergeEntries: async () => [] },
      forge: { isConfigured: () => true },
      journal: { listForKey: async () => [] },
      mergePass: {
        runMergePass: async () => {
          calls.push("merge-pass");
          return { outcome: "completed", reasonCode: null, entries: [] };
        },
      },
      chainRefresh: {
        runRefreshChains: async () => {
          calls.push("chain-refresh");
          return { outcome: "completed", reasonCode: null, chains: [] };
        },
      },
      replanDigest,
      now: () => NOW,
      sleep: async () => undefined,
      newUlid: () => "0".repeat(26),
    };
    const request: RunDaemonTickRequest = {
      tickId: TICK_ID,
      repositories: [repository],
      forgeReachable: true,
    };

    const result = await new RunDaemonTickUseCase(dependencies).runTick(
      request,
    );

    expect(result.outcome).toBe("completed");
    expect(result.status?.jobs.map((job) => job.jobId)).toEqual([
      `merge-pass:${REPO_DIGEST}`,
      `chain-refresh:${REPO_DIGEST}`,
      "replan-digest",
    ]);
    expect(calls).toEqual(["merge-pass", "chain-refresh", "replan-digest"]);
  });
});
