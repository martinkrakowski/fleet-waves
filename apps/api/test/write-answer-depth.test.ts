// The web write proxy reads an answer of at most 8 levels. The reconcile and
// stop answers are the deepest ones: with every declared field of an attempt
// filled they reach exactly that. The answers come from the real routes and are
// read by the web's own reader; only the use cases are stand-ins.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AttemptRecord,
  ReconcileAttemptResult,
  StopAttemptResult,
} from "@fleet/work-execution";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { readBoundedUpstreamJson } from "../../web/src/lib/bounded-json";
import reconcilePost from "../server/routes/v1/attempts/[id]/reconcile.post";
import stopPost from "../server/routes/v1/attempts/[id]/stop.post";
import { configureWorkComposition, workComposition } from "../server/wiring/work/composition";

/** Every field present and not null, at every level, so that no nested value is left out. */
type Filled<T> = T extends readonly (infer E)[]
  ? readonly Filled<E>[]
  : T extends object
    ? { [K in keyof T]-?: Filled<NonNullable<T[K]>> }
    : T;

const AT = "2026-12-18T08:00:00.000Z";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = "a".repeat(64);

const runner: Filled<NonNullable<AttemptRecord["runner"]>> = {
  kind: "opencode",
  remotePort: 4096,
  host: "host-1",
  hostName: "host-1",
  agent: "build",
  model: "vendor/model",
  variant: "high",
  useFreeSeats: false,
};
const seat = {
  id: "seat-1",
  model: "vendor/model",
  tool: "opencode",
  variant: "high",
  agent: "build",
  on: ["timeout" as const],
};
const seatPlan: Filled<NonNullable<AttemptRecord["seatPlan"]>> = {
  version: 1,
  "first-pass": [seat],
  fix: [seat],
  review: [seat],
};
const receipt: Filled<NonNullable<AttemptRecord["completionReceipt"]>> = {
  attemptId: "att-1",
  sessionId: "session-1",
  endedAtIso: AT,
  authoritative: true,
  exitStatus: 0,
  stoppedByRequest: false,
};
const attempt: Filled<AttemptRecord> = {
  schemaVersion: 1,
  id: "att-1",
  workOrderId: "wo-1",
  kind: "fix",
  fixNumber: 1,
  priorAttemptId: "att-0",
  resumedFromHead: HEAD,
  worktreePath: "/worktrees/att-1",
  baseCommit: HEAD,
  state: "collected",
  revision: 2,
  dispatchRevision: 1,
  outcome: "done",
  briefDigest: DIGEST,
  briefPackagePath: "/briefs/att-1",
  sessionId: "session-1",
  completionReceipt: receipt,
  artifacts: {
    headCommit: HEAD,
    commitsSinceBase: [HEAD],
    collectedArtifactPaths: [".lane/notes.md"],
    notes: "present",
    manifestPath: ".lane/artifacts-manifest.json",
    manifestSha256: DIGEST,
  },
  runner,
  seatOverride: {
    model: "vendor/model",
    seatTool: "opencode",
    agent: "build",
    variant: "high",
    reason: "A sample reason",
    setBy: "operator",
    expiresAtIso: AT,
  },
  usage: {
    source: "opencode-db",
    readAtIso: AT,
    sessionId: "session-1",
    steps: 1,
    wallSeconds: 60,
    runnerMinutes: 1,
    tokensInput: 1,
    tokensOutput: 1,
    tokensTotal: 2,
    tokensReasoning: 1,
    tokensCacheRead: 1,
    tokensCacheWrite: 1,
    costUsd: 0.1,
    model: "vendor/model",
    agent: "build",
    reason: "A sample reason",
    terminalErrorClass: "unknown",
    finishReason: "stop",
    terminalStatusCode: 500,
  },
  agyRunUsage: { tokensTotal: 2, wallSeconds: 60 },
  agyGuardChecks: [
    {
      callPoint: "before-run",
      outcome: "failed",
      hostName: "sample-host",
      checkedAtIso: AT,
      durationMs: 900,
      exitCode: 1,
      checks: ["process-left"],
    },
  ],
  stopReason: "timeout",
  seatPlan,
  seatPlanRefresh: { refreshedAtIso: AT, fromRef: DIGEST, toRef: DIGEST, from: seatPlan },
  seatSelection: {
    role: "fix",
    seatIndex: 0,
    seatId: "seat-1",
    model: "vendor/model",
    tool: "opencode",
    variant: "high",
    agent: "build",
    ticket: 1,
    availableCount: 1,
  },
  reviewerSeat: "seat-2",
  dispatchedTimeLimitSeconds: 600,
  adoptedHeadCommit: HEAD,
  ownerDecisionReferences: ["decision-1"],
  fanOutRole: "candidate",
  fanOutBranch: "lane/att-1",
  laneFolder: {
    form: "own",
    baseCommit: HEAD,
    receivedHead: HEAD,
    replacing: { replacedCommit: HEAD, commit: HEAD, newBaseCommit: HEAD },
  },
  handoff: {
    laneHost: runner,
    laneWorktreePath: "/worktrees/att-1",
    bareClonePath: "/relay/att-1.git",
    expectedParentHead: HEAD,
    preGuardVerifiedAtIso: AT,
    postGuardVerifiedAtIso: AT,
    fetchedHeadCommit: HEAD,
  },
  createdAtIso: AT,
  updatedAtIso: AT,
};

const RECONCILED: readonly Filled<ReconcileAttemptResult>[] = [
  {
    outcome: "active",
    attempt,
    status: {
      runnerReachable: "reachable",
      workspacePreparation: "prepared",
      workerCommand: "ended",
      completionReceipt: receipt,
      artifactsCollected: true,
    },
  },
  { outcome: "ended", attempt, receipt },
  { outcome: "unknown", attempt, reason: "A sample reason" },
  { outcome: "cancelled", attempt, reason: "A sample reason" },
];
const STOPPED: readonly Filled<StopAttemptResult>[] = [
  { outcome: "terminated", attempt, receipt, capacityReleased: true, reason: "A sample reason" },
  { outcome: "still-running", attempt, reason: "A sample reason" },
  { outcome: "unknown", attempt, reason: "A sample reason" },
  { outcome: "cancelled", attempt, capacityReleased: true },
];

/** The deepest level of an object or array, the root being level one. */
function depthOf(value: unknown): number {
  if (value === null || typeof value !== "object") {
    return 0;
  }
  return 1 + Math.max(0, ...Object.values(value).map(depthOf));
}

/** The same answer with one more level under the deepest field, a seat's trigger list. */
function oneLevelDeeper(result: object): object {
  const text = JSON.stringify(result);
  const deeper = text.replaceAll('"on":["timeout"]', '"on":[["timeout"]]');
  expect(deeper).not.toBe(text);
  return JSON.parse(deeper) as object;
}

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  const router = createRouter();
  router.post("/v1/attempts/:id/reconcile", reconcilePost);
  router.post("/v1/attempts/:id/stop", stopPost);
  const app = createApp();
  app.use(router.handler);
  server = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  configureWorkComposition(null);
});

/** Calls the route with the use case answering `result`, and reads the answer as the web does. */
async function answerOf(operation: "reconcile" | "stop", result: object) {
  const composition = workComposition();
  const execute = async () => result;
  if (operation === "reconcile") {
    composition.reconcileAttempt = { execute } as unknown as typeof composition.reconcileAttempt;
  } else {
    composition.stopAttempt = { execute } as unknown as typeof composition.stopAttempt;
  }
  configureWorkComposition(composition);
  const response = await fetch(`${baseUrl}/v1/attempts/att-1/${operation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(200);
  return readBoundedUpstreamJson(response);
}

const CASES = [
  ...RECONCILED.map((result) => ["reconcile", result.outcome, result] as const),
  ...STOPPED.map((result) => ["stop", result.outcome, result] as const),
];

describe("the depth of the reconcile and stop answers", () => {
  it.each(CASES)("a %s answer (%s) reaches 8 levels and is read", async (operation, _outcome, result) => {
    const answer = await answerOf(operation, result);

    expect(answer).toMatchObject({ ok: true, value: { code: "OK", result } });
    expect(answer.ok && depthOf(answer.value)).toBe(8);
  });

  it.each(CASES)("a %s answer (%s) one level deeper is refused", async (operation, _outcome, result) => {
    expect(await answerOf(operation, oneLevelDeeper(result))).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });
});
