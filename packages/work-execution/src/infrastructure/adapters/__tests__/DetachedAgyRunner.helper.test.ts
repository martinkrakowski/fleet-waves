/**
 * The detached agy runner: fake job functions and a fake inner runner, so only
 * what the adapter asks and answers is under test.
 */
import { describe, expect, it, vi } from "vitest";

import type {
  AbortWorktreeRunRequest,
  ExecutionRunnerPort,
  RunnerSessionRef,
  StartRunnerSessionRequest,
  StopRunnerSessionRequest,
} from "../../../application/ports/out/ExecutionRunnerPort.out-port.js";
import type { AgyGuardCheckRecord } from "../../../domain/agy-guard-check.js";
import type {
  AttemptRecord,
  AttemptRunnerRecord,
} from "../../../domain/execution-records.js";
import {
  agyLaneJobId,
  type AgyLaneJobResult,
} from "../../../domain/agy-lane-job.js";
import {
  DetachedAgyRunner,
  agyLaneJobReserveSeconds,
  type DetachedAgyLaneJobFunctions,
} from "../DetachedAgyRunner.helper.js";

const ATTEMPT = "att-1";
const JOB_ID = "agy-job-att-1-r0";
const WORKTREE = "/srv/wt/att-1";
const RECORD: AttemptRunnerRecord = {
  kind: "agy",
  remotePort: null,
  host: null,
  hostName: "agy-lanes",
  agent: null,
  model: null,
  variant: null,
};
const CAPABILITIES = {
  filesystemScope: "scoped-worktree",
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
} as const;
const REQUEST: StartRunnerSessionRequest = {
  attemptId: ATTEMPT,
  dispatchRevision: 0,
  worktreePath: WORKTREE,
  briefPackagePath: `${WORKTREE}/.lane/brief.md`,
  baseCommit: "0".repeat(40),
  stepLimit: 10,
  timeLimitSeconds: 600,
  requiredCapabilities: CAPABILITIES,
  model: "model-a",
};
const SESSION: RunnerSessionRef = {
  attemptId: ATTEMPT,
  sessionId: JOB_ID,
  worktreePath: WORKTREE,
};
const STOP: StopRunnerSessionRequest = {
  attemptId: ATTEMPT,
  sessionId: JOB_ID,
  gracePeriodSeconds: 2,
  worktreePath: WORKTREE,
};
const ABORT: AbortWorktreeRunRequest = {
  attemptId: ATTEMPT,
  gracePeriodSeconds: 2,
  worktreePath: WORKTREE,
};
const GUARD_CHECK: AgyGuardCheckRecord = {
  checkedAtIso: "2026-12-28T00:59:00Z",
  durationMs: 5,
  exitCode: 0,
  checks: [],
  callPoint: "after-run",
  outcome: "clean",
  hostName: null,
};
/** A job result whose lane started and then ended with the job. */
const FINISHED_STARTED: AgyLaneJobResult = {
  version: 1,
  endedAtIso: "2026-12-28T01:00:00Z",
  start: {
    outcome: "started",
    sessionId: "agy-att-1",
    usage: { tokensTotal: 12, wallSeconds: 3.5 },
  },
  guardChecks: [GUARD_CHECK],
};
/** A finished job whose lane never started: the guard refused before the run. */
const FINISHED_REFUSED: AgyLaneJobResult = {
  version: 1,
  endedAtIso: "2026-12-28T01:00:00Z",
  start: { outcome: "refused", reason: "the guard refused the run" },
  guardChecks: [],
};
const ENDED_IDLE_STATUS = {
  runnerReachable: "reachable",
  workspacePreparation: "prepared",
  workerCommand: "ended",
  completionReceipt: {
    attemptId: ATTEMPT,
    sessionId: `agy-${ATTEMPT}`,
    endedAtIso: "2026-12-28T00:30:00Z",
    authoritative: true,
    exitStatus: null,
    stoppedByRequest: false,
  },
  artifactsCollected: false,
} as const;
const ACTIVE_STATUS = {
  runnerReachable: "reachable",
  workspacePreparation: "prepared",
  workerCommand: "active",
  completionReceipt: null,
  artifactsCollected: false,
} as const;

function attemptRecord(over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT,
    workOrderId: "wo-1",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: "0".repeat(40),
    state: "dispatching",
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    dispatchRevision: 0,
    runner: RECORD,
    createdAtIso: "2026-12-28T00:00:00Z",
    updatedAtIso: "2026-12-28T00:00:00Z",
    ...over,
  };
}

function harness(
  options: {
    startsJobs?: boolean;
    record?: AttemptRecord;
    reserveSeconds?: number;
    stopWaitSeconds?: number;
    noResolver?: boolean;
  } = {},
) {
  let ms = 1_000_000;
  const sleep = vi.fn(async (seconds: number) => {
    ms += seconds * 1000;
  });
  const clock = vi.fn(() => new Date(ms));
  const jobs = {
    startAgyLaneJob: vi.fn<DetachedAgyLaneJobFunctions["startAgyLaneJob"]>(),
    readAgyLaneJob: vi.fn<DetachedAgyLaneJobFunctions["readAgyLaneJob"]>(),
    requestAgyLaneJobStop:
      vi.fn<DetachedAgyLaneJobFunctions["requestAgyLaneJobStop"]>(),
  };
  jobs.startAgyLaneJob.mockResolvedValue({
    outcome: "started",
    id: JOB_ID,
    directory: `/jobs/${JOB_ID}`,
  });
  jobs.readAgyLaneJob.mockResolvedValue({ outcome: "running" });
  jobs.requestAgyLaneJobStop.mockResolvedValue({ outcome: "requested" });
  const inner = {
    describeCapabilities: vi.fn(() => CAPABILITIES),
    describeRunner: vi.fn(() => RECORD),
    startSession: vi.fn<ExecutionRunnerPort["startSession"]>(),
    inspectSession: vi.fn<ExecutionRunnerPort["inspectSession"]>(),
    stopSession: vi.fn<ExecutionRunnerPort["stopSession"]>(),
    inspectWorktreeRun:
      vi.fn<NonNullable<ExecutionRunnerPort["inspectWorktreeRun"]>>(),
    abortWorktreeRun:
      vi.fn<NonNullable<ExecutionRunnerPort["abortWorktreeRun"]>>(),
    takeAgyGuardChecks: vi.fn((): readonly AgyGuardCheckRecord[] => []),
    listSessions: vi.fn<NonNullable<ExecutionRunnerPort["listSessions"]>>(),
  };
  inner.startSession.mockResolvedValue({
    outcome: "started",
    sessionId: `agy-${ATTEMPT}`,
  });
  inner.inspectSession.mockResolvedValue(ENDED_IDLE_STATUS);
  inner.stopSession.mockResolvedValue({
    outcome: "terminated",
    receipt: {
      attemptId: ATTEMPT,
      sessionId: `agy-${ATTEMPT}`,
      endedAtIso: "2026-12-28T02:00:00Z",
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: true,
    },
  });
  inner.inspectWorktreeRun.mockResolvedValue({ state: "idle" });
  inner.abortWorktreeRun.mockResolvedValue({
    outcome: "aborted",
    endedAtIso: "2026-12-28T02:00:00Z",
  });
  const resolveAttempt = vi.fn(async () =>
    options.record === undefined ? attemptRecord() : options.record,
  );
  const runner = new DetachedAgyRunner({
    inner: inner as unknown as ExecutionRunnerPort,
    hostName: "agy-lanes",
    jobs,
    startsJobs: options.startsJobs ?? true,
    reserveSeconds: options.reserveSeconds ?? agyLaneJobReserveSeconds(20),
    stopWaitSeconds: options.stopWaitSeconds ?? 5,
    ...(options.noResolver ? {} : { resolveAttempt }),
    sleep,
    clock,
  });
  return { runner, jobs, inner, sleep, clock, resolveAttempt };
}

describe("starting a job", () => {
  it("answers started with the job id while the job runs", async () => {
    const h = harness();
    const answer = await h.runner.startSession(REQUEST);
    expect(answer).toEqual({ outcome: "started", sessionId: JOB_ID });
    expect(answer).not.toHaveProperty("runner");
    expect(h.jobs.startAgyLaneJob).toHaveBeenCalledTimes(1);
    const input = h.jobs.startAgyLaneJob.mock.calls[0][0];
    expect(input.request.hostName).toBe("agy-lanes");
    expect(input.request.start.attemptId).toBe(ATTEMPT);
  });

  it("starts a job for the first dispatch, which has number zero", async () => {
    const h = harness();
    const answer = await h.runner.startSession({
      ...REQUEST,
      dispatchRevision: 0,
    });
    expect(answer).toEqual({ outcome: "started", sessionId: JOB_ID });
    expect(h.jobs.startAgyLaneJob.mock.calls[0][0]).toMatchObject({
      attemptId: ATTEMPT,
      dispatchRevision: 0,
    });
  });

  it("starts nothing without a dispatch number", async () => {
    const h = harness();
    const without = { ...REQUEST, dispatchRevision: undefined } as unknown as StartRunnerSessionRequest;
    const answer = await h.runner.startSession(without);
    expect(answer).toMatchObject({ outcome: "runner-unavailable" });
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
    expect(h.inner.startSession).not.toHaveBeenCalled();
  });

  it("answers runner unavailable when the host already runs a job", async () => {
    const h = harness();
    h.jobs.startAgyLaneJob.mockResolvedValue({ outcome: "busy" });
    const answer = await h.runner.startSession(REQUEST);
    expect(answer).toEqual({
      outcome: "runner-unavailable",
      reason: "one agy lane at a time",
    });
    expect(h.jobs.startAgyLaneJob).toHaveBeenCalledTimes(1);
    expect(h.inner.startSession).not.toHaveBeenCalled();
  });

  it("attaches to the job of the same dispatch and starts no second one", async () => {
    const h = harness();
    h.jobs.startAgyLaneJob.mockResolvedValue({
      outcome: "exists",
      id: JOB_ID,
      directory: `/jobs/${JOB_ID}`,
    });
    const answer = await h.runner.startSession(REQUEST);
    expect(answer).toEqual({ outcome: "started", sessionId: JOB_ID });
    expect(h.jobs.startAgyLaneJob).toHaveBeenCalledTimes(1);
    expect(h.inner.startSession).not.toHaveBeenCalled();
  });

  it("maps refusals to runner unavailable and reads an unknown start once to decide", async () => {
    const refused = harness();
    refused.jobs.startAgyLaneJob.mockResolvedValue({ outcome: "no-scope" });
    await expect(refused.runner.startSession(REQUEST)).resolves.toMatchObject({
      outcome: "runner-unavailable",
    });
    refused.jobs.startAgyLaneJob.mockResolvedValue({
      outcome: "refused",
      reason: "ssh-not-private",
    });
    await expect(refused.runner.startSession(REQUEST)).resolves.toMatchObject({
      outcome: "runner-unavailable",
    });
    expect(refused.inner.startSession).not.toHaveBeenCalled();

    const found = harness();
    found.jobs.startAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    found.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "running" });
    await expect(found.runner.startSession(REQUEST)).resolves.toEqual({
      outcome: "started",
      sessionId: JOB_ID,
    });
    expect(found.jobs.readAgyLaneJob).toHaveBeenCalledTimes(1);
    expect(found.jobs.readAgyLaneJob.mock.calls[0][0]).toEqual({
      attemptId: ATTEMPT,
      dispatchRevision: 0,
    });

    const missing = harness();
    missing.jobs.startAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    missing.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "absent" });
    await expect(missing.runner.startSession(REQUEST)).resolves.toMatchObject({
      outcome: "unknown",
    });
    expect(missing.jobs.readAgyLaneJob).toHaveBeenCalledTimes(1);
  });

  it("leaves time inside the limit for the checks after the run", async () => {
    const h = harness();
    await h.runner.startSession({ ...REQUEST, timeLimitSeconds: 2700 });
    const input = h.jobs.startAgyLaneJob.mock.calls[0][0];
    expect(input.request.start.timeLimitSeconds).toBe(2700 - agyLaneJobReserveSeconds(20));
    expect(input.hardLimitSeconds).toBe(3300);
    const withoutSettle = harness({ reserveSeconds: agyLaneJobReserveSeconds(0) });
    await withoutSettle.runner.startSession({ ...REQUEST, timeLimitSeconds: 2700 });
    expect(
      withoutSettle.jobs.startAgyLaneJob.mock.calls[0][0].request.start.timeLimitSeconds,
    ).toBe(2700 - 300);
    const defaultRequest = harness();
    await defaultRequest.runner.startSession(REQUEST);
    expect(
      defaultRequest.jobs.startAgyLaneJob.mock.calls[0][0].request.start.timeLimitSeconds,
    ).toBe(600 - 320);
  });

  it("gives a job a whole minute when the limit allows it and never more than the request", async () => {
    const h = harness();
    const reserveSeconds = agyLaneJobReserveSeconds(20);
    const expected = [
      [1, 1],
      [50, 50],
      [60, 60],
      [61, 60],
      [reserveSeconds + 60, 60],
      [reserveSeconds + 61, 61],
    ] as const;
    for (const [index, [requested, given]] of expected.entries()) {
      await h.runner.startSession({ ...REQUEST, timeLimitSeconds: requested });
      const input = h.jobs.startAgyLaneJob.mock.calls[index][0];
      expect(input.request.start.timeLimitSeconds).toBe(given);
      expect(input.hardLimitSeconds).toBe(requested + 600);
    }
  });

  it("refuses a job start when reserveSeconds is not a non-negative whole number", async () => {
    for (const reserveSeconds of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ] as const) {
      const h = harness({ reserveSeconds });
      const answer = await h.runner.startSession(REQUEST);
      expect(answer).toEqual({
        outcome: "refused",
        reason:
          "The reserve time of an agy lane job must be a non-negative whole number of seconds",
      });
      expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
    }
    const zero = harness({ reserveSeconds: 0 });
    await zero.runner.startSession(REQUEST);
    expect(zero.jobs.startAgyLaneJob.mock.calls[0][0].request.start.timeLimitSeconds).toBe(
      REQUEST.timeLimitSeconds,
    );
    const notJobs = harness({
      startsJobs: false,
      reserveSeconds: Number.NaN,
    });
    await notJobs.runner.startSession(REQUEST);
    expect(notJobs.inner.startSession).toHaveBeenCalledTimes(1);
    expect(notJobs.jobs.startAgyLaneJob).not.toHaveBeenCalled();
  });

  it("puts the dispatch number into the request, so that it names the job itself", async () => {
    const h = harness();
    await h.runner.startSession({ ...REQUEST, dispatchRevision: 3 });
    const input = h.jobs.startAgyLaneJob.mock.calls[0][0];
    expect(input.dispatchRevision).toBe(3);
    const { start } = input.request;
    expect(agyLaneJobId(start.attemptId, start.dispatchRevision)).toBe(
      "agy-job-att-1-r3",
    );
  });

  it("refuses a start whose attempt id cannot name a job", async () => {
    const h = harness();
    expect(
      (await h.runner.startSession({ ...REQUEST, attemptId: "att/1" })).outcome,
    ).toBe("refused");
    expect(
      (await h.runner.startSession({ ...REQUEST, attemptId: "" })).outcome,
    ).toBe("refused");
    expect(
      (await h.runner.startSession({ ...REQUEST, dispatchRevision: -1 }))
        .outcome,
    ).toBe("refused");
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
  });

  it("refuses a start whose request misses a field or holds a wrong type", async () => {
    const h = harness();
    const missing = {
      ...REQUEST,
      worktreePath: undefined,
    } as unknown as StartRunnerSessionRequest;
    expect((await h.runner.startSession(missing)).outcome).toBe("refused");
    expect(
      (
        await h.runner.startSession({
          ...REQUEST,
          worktreePath: null as unknown as string,
        })
      ).outcome,
    ).toBe("refused");
    expect(
      (await h.runner.startSession({ ...REQUEST, timeLimitSeconds: 1.5 }))
        .outcome,
    ).toBe("refused");
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
  });

  it("refuses missing, null and wrongly typed nested fields as typed results, never named errors", async () => {
    const h = harness();
    const withoutCapabilities = { ...REQUEST } as Record<string, unknown>;
    delete withoutCapabilities.requiredCapabilities;
    const malformed = [
      withoutCapabilities,
      { ...REQUEST, requiredCapabilities: null },
      {
        ...REQUEST,
        requiredCapabilities: {
          ...CAPABILITIES,
          networkEgressRestricted: "yes",
        },
      },
      { ...REQUEST, requiredCapabilities: { length: 6 } },
      { ...REQUEST, model: null },
      { ...REQUEST, seatOverride: { model: 5 } },
      { ...REQUEST, stepLimit: "10" },
    ] as unknown as StartRunnerSessionRequest[];
    for (const request of malformed) {
      await expect(h.runner.startSession(request)).resolves.toMatchObject({
        outcome: "refused",
      });
    }
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
  });

  it("treats reserved attempt names only as text in a checked job id, never as keys", async () => {
    const h = harness();
    h.jobs.startAgyLaneJob.mockResolvedValue({
      outcome: "started",
      id: "agy-job-constructor-r0",
      directory: "/jobs/agy-job-constructor-r0",
    });
    await expect(
      h.runner.startSession({ ...REQUEST, attemptId: "__proto__" }),
    ).resolves.toMatchObject({ outcome: "refused" });
    await expect(
      h.runner.startSession({ ...REQUEST, attemptId: "constructor" }),
    ).resolves.toEqual({
      outcome: "started",
      sessionId: "agy-job-constructor-r0",
    });
    const input = h.jobs.startAgyLaneJob.mock.calls[0][0];
    expect(input.attemptId).toBe("constructor");
    expect(Object.getPrototypeOf(input.request.start)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("hands an unknown key of a request to the inner runner and leaves it out of the job", async () => {
    const raw = {
      ...REQUEST,
      surprise: "value",
    } as unknown as StartRunnerSessionRequest;
    const through = harness({ startsJobs: false });
    const plainThrough = await through.runner.startSession(REQUEST);
    const throughAnswer = await through.runner.startSession(raw);
    expect(throughAnswer).toEqual(plainThrough);
    expect(throughAnswer).toEqual({
      outcome: "started",
      sessionId: `agy-${ATTEMPT}`,
    });
    expect(through.inner.startSession.mock.calls[1][0]).toHaveProperty(
      "surprise",
      "value",
    );
    const h = harness();
    const plainJob = await h.runner.startSession(REQUEST);
    const jobAnswer = await h.runner.startSession(raw);
    expect(jobAnswer).toEqual(plainJob);
    const start = h.jobs.startAgyLaneJob.mock.calls[1][0].request.start;
    expect(start).not.toHaveProperty("surprise");
    expect(Object.keys(start).sort()).toEqual([
      "attemptId",
      "baseCommit",
      "briefPackagePath",
      "dispatchRevision",
      "model",
      "requiredCapabilities",
      "stepLimit",
      "timeLimitSeconds",
      "worktreePath",
    ]);
  });

  it("refuses a malformed request before the inner runner when it starts no jobs", async () => {
    const h = harness({ startsJobs: false });
    const withoutCapabilities = { ...REQUEST } as Record<string, unknown>;
    delete withoutCapabilities.requiredCapabilities;
    const malformed = [
      { ...REQUEST, worktreePath: undefined },
      { ...REQUEST, worktreePath: null },
      { ...REQUEST, model: 7 },
      { ...REQUEST, dispatchRevision: "0" },
      withoutCapabilities,
      { ...REQUEST, requiredCapabilities: null },
      { ...REQUEST, timeLimitSeconds: "600" },
    ] as unknown as StartRunnerSessionRequest[];
    for (const request of malformed) {
      await expect(h.runner.startSession(request)).resolves.toMatchObject({
        outcome: "refused",
      });
    }
    expect(h.inner.startSession).not.toHaveBeenCalled();
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
  });

  it("starts through the inner runner without a look at the jobs when it starts no jobs", async () => {
    const h = harness({ startsJobs: false });
    const answer = await h.runner.startSession(REQUEST);
    expect(answer).toEqual({ outcome: "started", sessionId: `agy-${ATTEMPT}` });
    expect(h.inner.startSession).toHaveBeenCalledTimes(1);
    expect(h.inner.startSession.mock.calls[0][0]).toEqual(REQUEST);
    expect(h.jobs.startAgyLaneJob).not.toHaveBeenCalled();
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
  });
});

describe("inspecting a job", () => {
  it("never asks the inner runner while the job is alive", async () => {
    const h = harness();
    const status = await h.runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe("active");
    expect(h.jobs.readAgyLaneJob).toHaveBeenCalledTimes(1);
    expect(
      await h.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).toEqual({ state: "running", sessionId: JOB_ID });
    expect(h.jobs.readAgyLaneJob).toHaveBeenCalledTimes(2);
    expect(h.inner.inspectSession).not.toHaveBeenCalled();
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("reports the outcome, the usage and the guard checks of a finished job", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: FINISHED_STARTED,
    });
    const status = await h.runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe("ended");
    expect(status.completionReceipt).toEqual({
      attemptId: ATTEMPT,
      sessionId: JOB_ID,
      endedAtIso: "2026-12-28T01:00:00Z",
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: false,
    });
    expect(status.settledStart).toEqual({
      result: { ...FINISHED_STARTED.start, sessionId: JOB_ID },
      guardChecks: [GUARD_CHECK],
    });
    expect(status.settledStart?.result).toMatchObject({
      outcome: "started",
      sessionId: JOB_ID,
      usage: FINISHED_STARTED.start.outcome === "started"
        ? FINISHED_STARTED.start.usage
        : undefined,
    });
  });

  it("never reports a finished start that did not run as completed", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "finished", result: FINISHED_REFUSED });
    const status = await h.runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe("ended");
    expect(status.completionReceipt).toBeNull();
    expect(status.settledStart?.result).toEqual(FINISHED_REFUSED.start);
  });

  it("passes the guard checks decoded from a job result through unchanged", async () => {
    const h = harness();
    const decoded = { length: 1, 0: GUARD_CHECK } as unknown as readonly AgyGuardCheckRecord[];
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: { ...FINISHED_STARTED, guardChecks: decoded },
    });
    const status = await h.runner.inspectSession(SESSION);
    expect(status.settledStart?.guardChecks).toBe(decoded);
  });

  it("never reports a job that ended without a result as completed", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "ended-without-result",
    });
    const status = await h.runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe("ended");
    expect(status.completionReceipt).toBeNull();
    expect(status.settledStart?.result).toEqual({
      outcome: "runner-unavailable",
      reason: expect.any(String),
    });
    expect(status.settledStart?.result.outcome).not.toBe("started");
  });

  it("reports a lane that outlived its job as still active", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "ended-without-result",
    });
    h.inner.inspectSession.mockResolvedValue(ACTIVE_STATUS);
    const status = await h.runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe("active");
    expect(h.inner.inspectSession).toHaveBeenCalledTimes(1);
    expect(h.inner.inspectSession.mock.calls[0][0]).toMatchObject({
      attemptId: ATTEMPT,
      sessionId: `agy-${ATTEMPT}`,
      worktreePath: WORKTREE,
    });
  });

  it("reports a finished job by directory only while its dispatch is open", async () => {
    const open = harness();
    open.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: FINISHED_STARTED,
    });
    expect(
      await open.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).toEqual({ state: "running", sessionId: JOB_ID });
    const reconciling = harness({
      record: attemptRecord({ state: "reconciling" }),
    });
    reconciling.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: FINISHED_STARTED,
    });
    expect(
      await reconciling.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).toEqual({ state: "running", sessionId: JOB_ID });
    // The dispatch moved on: the finished job is no longer the attempt's run.
    for (const movedOn of [
      { state: "running" as const, sessionId: "agy-att-1" },
      { state: "running" as const, sessionId: null },
      { state: "dispatching" as const, sessionId: "agy-att-1" },
      { state: "reconciling" as const, sessionId: "agy-att-1" },
    ]) {
      const closed = harness({ record: attemptRecord(movedOn) });
      closed.jobs.readAgyLaneJob.mockResolvedValue({
        outcome: "finished",
        result: FINISHED_STARTED,
      });
      expect(
        await closed.runner.inspectWorktreeRun({
          attemptId: ATTEMPT,
          worktreePath: WORKTREE,
        }),
      ).toEqual({ state: "idle" });
      expect(closed.inner.inspectWorktreeRun).toHaveBeenCalledTimes(1);
    }
  });

  it("answers unknown when the attempt record lookup fails in inspectWorktreeRun", async () => {
    const h = harness();
    h.resolveAttempt.mockRejectedValue(new Error("store unavailable"));
    await expect(
      h.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).resolves.toMatchObject({ state: "unknown" });
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("answers unknown when no attempt record or resolver can rule out a detached job", async () => {
    const missing = harness();
    missing.resolveAttempt.mockResolvedValue(null as unknown as AttemptRecord);
    await expect(
      missing.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).resolves.toMatchObject({ state: "unknown" });
    expect(missing.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(missing.inner.inspectWorktreeRun).not.toHaveBeenCalled();

    const unresolved = harness({ noResolver: true });
    await expect(
      unresolved.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).resolves.toMatchObject({ state: "unknown" });
    expect(unresolved.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(unresolved.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("reports a job of the attempt running by its directory", async () => {
    const h = harness();
    const state = await h.runner.inspectWorktreeRun({
      attemptId: ATTEMPT,
      worktreePath: WORKTREE,
    });
    expect(state).toEqual({ state: "running", sessionId: JOB_ID });
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("hands a session id of another runner to the inner runner", async () => {
    const h = harness();
    await h.runner.inspectSession({
      attemptId: ATTEMPT,
      sessionId: `agy-${ATTEMPT}`,
      worktreePath: WORKTREE,
    });
    await h.runner.inspectSession({
      attemptId: ATTEMPT,
      sessionId: "agy-job-other-r0",
      worktreePath: WORKTREE,
    });
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(h.inner.inspectSession).toHaveBeenCalledTimes(2);
  });

  it("answers unknown when the job cannot be read", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    expect((await h.runner.inspectSession(SESSION)).workerCommand).toBe(
      "not-started",
    );
    expect(
      await h.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).toMatchObject({ state: "unknown" });
  });

  it("answers unknown for an inspect whose ref is hostile", async () => {
    const h = harness();
    const status = await h.runner.inspectSession({
      attemptId: ATTEMPT,
      sessionId: JOB_ID,
      worktreePath: { hostile: true } as unknown as string,
    });
    expect(status.workerCommand).toBe("not-started");
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
  });

  it("answers unknown when an inspect ref carries a malformed runner record", async () => {
    const h = harness();
    await expect(
      h.runner.inspectSession({
        ...SESSION,
        runner: {},
      } as unknown as RunnerSessionRef),
    ).resolves.toMatchObject({
      workerCommand: "not-started",
      completionReceipt: null,
    });
    await expect(
      h.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
        runner: {},
      } as unknown as Parameters<
        NonNullable<ExecutionRunnerPort["inspectWorktreeRun"]>
      >[0]),
    ).resolves.toMatchObject({ state: "unknown" });
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(h.inner.inspectSession).not.toHaveBeenCalled();
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("answers unknown as a typed result when an inspect ref misses a field, is null or has a wrong type", async () => {
    const h = harness();
    const hostileSessions = [
      { sessionId: JOB_ID, worktreePath: WORKTREE },
      { attemptId: ATTEMPT, worktreePath: WORKTREE },
      { attemptId: ATTEMPT, sessionId: JOB_ID, worktreePath: null },
      { attemptId: ATTEMPT, sessionId: JOB_ID, runner: "not-a-record" },
    ] as unknown as RunnerSessionRef[];
    for (const session of hostileSessions) {
      await expect(h.runner.inspectSession(session)).resolves.toMatchObject({
        workerCommand: "not-started",
      });
    }
    const hostileWorktrees = [
      { attemptId: ATTEMPT },
      { attemptId: ATTEMPT, worktreePath: null },
      { attemptId: null, worktreePath: WORKTREE },
      { attemptId: ATTEMPT, worktreePath: WORKTREE, runner: "not-a-record" },
    ] as unknown as Parameters<
      NonNullable<ExecutionRunnerPort["inspectWorktreeRun"]>
    >[0][];
    for (const ref of hostileWorktrees) {
      await expect(
        h.runner.inspectWorktreeRun(ref),
      ).resolves.toMatchObject({ state: "unknown" });
    }
    expect(h.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(h.inner.inspectSession).not.toHaveBeenCalled();
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });

  it("reads an unparsable job state as a typed unknown, never a named error", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    await expect(h.runner.inspectSession(SESSION)).resolves.toMatchObject({
      workerCommand: "not-started",
      completionReceipt: null,
    });
    await expect(
      h.runner.inspectWorktreeRun({
        attemptId: ATTEMPT,
        worktreePath: WORKTREE,
      }),
    ).resolves.toMatchObject({ state: "unknown" });
    expect(h.inner.inspectSession).not.toHaveBeenCalled();
    expect(h.inner.inspectWorktreeRun).not.toHaveBeenCalled();
  });
});

describe("stopping a job", () => {
  it("answers still running until the job has ended", async () => {
    const h = harness({ stopWaitSeconds: 2 });
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "running" });
    expect(await h.runner.stopSession(STOP)).toEqual({
      outcome: "still-running",
      reason: expect.any(String),
    });
    expect(h.inner.stopSession).not.toHaveBeenCalled();
    h.jobs.requestAgyLaneJobStop.mockClear();
    h.jobs.readAgyLaneJob.mockClear();
    h.sleep.mockClear();
    h.jobs.readAgyLaneJob
      .mockResolvedValueOnce({ outcome: "running" })
      .mockResolvedValueOnce({ outcome: "running" })
      .mockResolvedValue({ outcome: "finished", result: FINISHED_STARTED });
    const answer = await h.runner.stopSession(STOP);
    expect(answer).toEqual({
      outcome: "terminated",
      receipt: {
        attemptId: ATTEMPT,
        sessionId: JOB_ID,
        endedAtIso: "2026-12-28T01:00:00Z",
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      },
    });
    expect(h.jobs.requestAgyLaneJobStop).toHaveBeenCalledTimes(1);
    expect(h.jobs.readAgyLaneJob).toHaveBeenCalledTimes(3);
    expect(h.sleep).toHaveBeenCalledTimes(2);
  });

  it("waits for the settle time and the check after the run before it answers still running", async () => {
    const h = harness({ stopWaitSeconds: 3 });
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "running" });
    const answer = await h.runner.stopSession(STOP);
    expect(answer).toMatchObject({ outcome: "still-running" });
    expect(h.jobs.readAgyLaneJob).toHaveBeenCalledTimes(4);
    expect(h.sleep).toHaveBeenCalledTimes(3);
  });

  it("ends the wait of a stop whose configured time is no usable number", async () => {
    const waits = [
      { stopWaitSeconds: Number.NaN, sleeps: 0 },
      { stopWaitSeconds: Number.POSITIVE_INFINITY, sleeps: 0 },
      { stopWaitSeconds: Number.NEGATIVE_INFINITY, sleeps: 0 },
      { stopWaitSeconds: -1, sleeps: 0 },
      { stopWaitSeconds: 0, sleeps: 0 },
      { stopWaitSeconds: 130, sleeps: 130 },
      { stopWaitSeconds: 3730, sleeps: 3730 },
      { stopWaitSeconds: 1e9, sleeps: 3730 },
    ];
    for (const { stopWaitSeconds, sleeps } of waits) {
      const h = harness({ stopWaitSeconds });
      let reads = 0;
      // The job ends after more reads than any wait allows, so an endless wait fails here and does not hang.
      h.jobs.readAgyLaneJob.mockImplementation(async () => {
        reads += 1;
        return reads > 5000
          ? { outcome: "finished", result: FINISHED_STARTED }
          : { outcome: "running" };
      });
      expect(await h.runner.stopSession(STOP)).toMatchObject({
        outcome: "still-running",
      });
      expect(h.sleep).toHaveBeenCalledTimes(sleeps);
    }
  });

  it("honours an existing job when it starts no jobs", async () => {
    const h = harness({ startsJobs: false });
    h.jobs.requestAgyLaneJobStop.mockResolvedValue({ outcome: "has-result" });
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: FINISHED_STARTED,
    });
    const answer = await h.runner.stopSession(STOP);
    expect(answer).toMatchObject({ outcome: "terminated" });
    expect(h.jobs.requestAgyLaneJobStop).toHaveBeenCalledTimes(1);
    expect(h.inner.stopSession).not.toHaveBeenCalled();
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "running" });
    expect((await h.runner.inspectSession(SESSION)).workerCommand).toBe(
      "active",
    );
  });

  it("stops the lane when the stopped job ends blocked", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "finished",
      result: {
        version: 1,
        endedAtIso: "2026-12-28T01:00:00Z",
        start: {
          outcome: "blocked",
          reason: "the edits could not be collected",
        },
        guardChecks: [],
      },
    });
    const answer = await h.runner.stopSession(STOP);
    expect(answer).toMatchObject({ outcome: "terminated" });
    expect(h.inner.stopSession).toHaveBeenCalledTimes(1);
    expect(h.inner.stopSession.mock.calls[0][0]).toMatchObject({
      attemptId: ATTEMPT,
      sessionId: `agy-${ATTEMPT}`,
    });
    expect(h.inner.stopSession.mock.calls[0][0].sessionId).not.toBe(JOB_ID);
  });

  it("ends a lane left by a dead job through its own session id, never the job id", async () => {
    const h = harness();
    h.jobs.requestAgyLaneJobStop.mockResolvedValue({ outcome: "requested" });
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "ended-without-result",
    });
    const answer = await h.runner.stopSession(STOP);
    expect(answer).toMatchObject({ outcome: "terminated" });
    expect(h.jobs.requestAgyLaneJobStop).toHaveBeenCalledTimes(1);
    expect(h.inner.stopSession).toHaveBeenCalledTimes(1);
    expect(h.inner.stopSession.mock.calls[0][0].sessionId).toBe(
      `agy-${ATTEMPT}`,
    );
    expect(h.inner.stopSession.mock.calls[0][0].sessionId).not.toBe(JOB_ID);
  });

  it("answers what the inner runner answered about a lane it could not end", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({
      outcome: "ended-without-result",
    });
    h.inner.stopSession.mockResolvedValue({
      outcome: "still-running",
      reason: "the lane kept running",
    });
    expect(await h.runner.stopSession(STOP)).toEqual({
      outcome: "still-running",
      reason: "the lane kept running",
    });
  });

  it("aborts a running job by directory and answers what the job ended as", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob
      .mockResolvedValueOnce({ outcome: "running" })
      .mockResolvedValue({ outcome: "finished", result: FINISHED_STARTED });
    const answer = await h.runner.abortWorktreeRun(ABORT);
    expect(answer).toEqual({
      outcome: "aborted",
      endedAtIso: "2026-12-28T01:00:00Z",
    });
    expect(h.jobs.requestAgyLaneJobStop).toHaveBeenCalledTimes(1);
    expect(h.inner.abortWorktreeRun).not.toHaveBeenCalled();
  });

  it("aborts through the inner runner when no job of the attempt runs", async () => {
    // A record of a legacy dispatch gives no job to stop.
    const h = harness({
      record: attemptRecord({ dispatchRevision: undefined }),
    });
    const answer = await h.runner.abortWorktreeRun(ABORT);
    expect(answer).toEqual({
      outcome: "aborted",
      endedAtIso: "2026-12-28T02:00:00Z",
    });
    expect(h.jobs.requestAgyLaneJobStop).not.toHaveBeenCalled();
    expect(h.inner.abortWorktreeRun).toHaveBeenCalledTimes(1);
  });

  it("answers unknown and does not abort by directory when the job state or attempt lookup is unknown", async () => {
    const unreadable = harness();
    unreadable.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    await expect(unreadable.runner.abortWorktreeRun(ABORT)).resolves.toMatchObject({
      outcome: "unknown",
    });
    expect(unreadable.inner.abortWorktreeRun).not.toHaveBeenCalled();
    expect(unreadable.inner.stopSession).not.toHaveBeenCalled();

    const failedLookup = harness();
    failedLookup.resolveAttempt.mockRejectedValue(new Error("store unavailable"));
    await expect(failedLookup.runner.abortWorktreeRun(ABORT)).resolves.toMatchObject({
      outcome: "unknown",
    });
    expect(failedLookup.jobs.readAgyLaneJob).not.toHaveBeenCalled();
    expect(failedLookup.inner.abortWorktreeRun).not.toHaveBeenCalled();
    expect(failedLookup.inner.stopSession).not.toHaveBeenCalled();

    const missingRecord = harness({ noResolver: true });
    await expect(missingRecord.runner.abortWorktreeRun(ABORT)).resolves.toMatchObject({
      outcome: "unknown",
    });
    expect(missingRecord.inner.abortWorktreeRun).not.toHaveBeenCalled();
    expect(missingRecord.inner.stopSession).not.toHaveBeenCalled();
  });

  it("stops a dead or blocked job's lane through its own session id when aborting by directory", async () => {
    for (const read of [
      { outcome: "ended-without-result" as const },
      {
        outcome: "finished" as const,
        result: {
          version: 1 as const,
          endedAtIso: "2026-12-28T01:00:00Z",
          start: {
            outcome: "blocked" as const,
            reason: "the edits could not be collected",
          },
          guardChecks: [],
        },
      },
    ]) {
      const h = harness();
      h.jobs.readAgyLaneJob.mockResolvedValue(read);
      const answer = await h.runner.abortWorktreeRun(ABORT);
      expect(answer).toEqual({
        outcome: "aborted",
        endedAtIso: "2026-12-28T02:00:00Z",
      });
      expect(h.inner.abortWorktreeRun).not.toHaveBeenCalled();
      expect(h.inner.stopSession).toHaveBeenCalledTimes(1);
      expect(h.inner.stopSession.mock.calls[0][0]).toMatchObject({
        attemptId: ATTEMPT,
        sessionId: `agy-${ATTEMPT}`,
        worktreePath: WORKTREE,
      });
      expect(h.inner.stopSession.mock.calls[0][0].sessionId).not.toBe(JOB_ID);
    }
  });

  it("answers unknown when the job could not be asked to stop", async () => {
    const h = harness();
    h.jobs.requestAgyLaneJobStop.mockResolvedValue({ outcome: "unknown" });
    expect(await h.runner.stopSession(STOP)).toMatchObject({
      outcome: "unknown",
    });
    expect(h.inner.stopSession).not.toHaveBeenCalled();
  });

  it("answers unknown when the job read after a stop request is unknown", async () => {
    const h = harness();
    h.jobs.readAgyLaneJob.mockResolvedValue({ outcome: "unknown" });
    await expect(h.runner.stopSession(STOP)).resolves.toMatchObject({
      outcome: "unknown",
    });
    expect(h.inner.stopSession).not.toHaveBeenCalled();
  });

  it("refuses a stop or abort request missing a field, null or wrongly typed", async () => {
    const h = harness();
    const badStops = [
      { ...STOP, sessionId: undefined },
      { ...STOP, attemptId: null },
      { ...STOP, gracePeriodSeconds: "2" },
      { ...STOP, worktreePath: null },
    ] as unknown as StopRunnerSessionRequest[];
    for (const request of badStops) {
      await expect(h.runner.stopSession(request)).resolves.toMatchObject({
        outcome: "refused",
      });
    }
    const badAborts = [
      { ...ABORT, worktreePath: undefined },
      { ...ABORT, attemptId: null },
      { ...ABORT, gracePeriodSeconds: null },
    ] as unknown as AbortWorktreeRunRequest[];
    for (const request of badAborts) {
      await expect(h.runner.abortWorktreeRun(request)).resolves.toMatchObject({
        outcome: "refused",
      });
    }
    expect(h.jobs.requestAgyLaneJobStop).not.toHaveBeenCalled();
    expect(h.inner.stopSession).not.toHaveBeenCalled();
    expect(h.inner.abortWorktreeRun).not.toHaveBeenCalled();
  });
});

describe("handing the inner runner's own reports over", () => {
  it("reports the capabilities and the runner record of the inner runner", () => {
    const h = harness();
    expect(h.runner.describeCapabilities()).toEqual(CAPABILITIES);
    expect(h.runner.describeRunner()).toEqual(RECORD);
  });

  it("hands the guard checks of the inner runner over as they are", () => {
    const h = harness();
    h.inner.takeAgyGuardChecks.mockReturnValueOnce([GUARD_CHECK]).mockReturnValue([]);
    expect(h.runner.takeAgyGuardChecks?.(ATTEMPT)).toEqual([GUARD_CHECK]);
    expect(h.inner.takeAgyGuardChecks).toHaveBeenCalledTimes(1);
    expect(h.inner.takeAgyGuardChecks).toHaveBeenCalledWith(ATTEMPT);
    expect(h.runner.takeAgyGuardChecks?.(ATTEMPT)).toEqual([]);
    expect(h.inner.takeAgyGuardChecks).toHaveBeenCalledTimes(2);
  });

  it("lists the sessions of the inner runner", async () => {
    const h = harness();
    h.inner.listSessions.mockResolvedValue({ ok: true, sessions: [JOB_ID] });
    expect(await h.runner.listSessions?.({ worktreePath: WORKTREE })).toEqual({
      ok: true,
      sessions: [JOB_ID],
    });
    expect(h.inner.listSessions).toHaveBeenCalledWith({
      worktreePath: WORKTREE,
    });
  });
});
