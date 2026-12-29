import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AttemptRepositoryAdapter,
  LaneRun,
  LaneRunRepositoryAdapter,
  OpencodeApiUsageAdapter,
  usageRouteForAttempt,
  type AttemptRecord,
  type LaneRunRecord,
} from "@fleet/work-execution";

import { createConfiguredWorkComposition } from "../work/composition";

const createdDirs = new Set<string>();

beforeAll(() => {
  // The recorded runner host is `null`, so any ambient OCM_HOST would turn
  // every stop into a configured-host mismatch refusal before the stub runs.
  delete process.env.OCM_HOST;
});

afterAll(async () => {
  await Promise.all(
    [...createdDirs].map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  createdDirs.add(directory);
  return directory;
}

const NOW_ISO = "2026-11-26T09:00:00.000Z";
const ATTEMPT_ID = "attempt-spend1c-1";
const RUN_ID = "run-01JB0000000000000000000000";
/** Kept off the OCM_* env so the recorded port is the only match. */
const RUNNER_REMOTE_PORT = 4096;
const SESSION_ID = "ses_spend1c0000000000000001";
const MODEL_ID = "test-provider/test-model";

/** The session body the usage read parses: one model, one page, a cost. */
const SESSION_BODY =
  `{"data":{"id":"${SESSION_ID}","model":{"id":"${MODEL_ID}"},"agent":"lane",` +
  `"time":{"created":1000,"updated":61000},` +
  `"tokens":{"input":120,"output":30,"reasoning":5,"cache":{"read":7,"write":3}},` +
  `"cost":0.25}}`;
const FIRST_PAGE = `{"data":[{"role":"assistant","finish":"stop"}]}`;
const EMPTY_PAGE = `{"data":[]}`;

/**
 * A tiny executable stand-in for the bundled `ocm-run` runner script: exit 0
 * for `--abort`, and for `--usage` either the session body and two pages (one
 * assistant message, then the empty page that marks the walk complete) or a
 * failing read, one JSON line each.
 */
async function makeOcmRunStub(options: { usageFails?: boolean } = {}): Promise<string> {
  const dir = await makeTempDir("fleet-spend1c-ocm-run-");
  const stub = path.join(dir, "ocm-run");
  const usage =
    options.usageFails === true
      ? // The stop reads the messages to confirm the end; only the usage read (--all-messages) fails.
        `[ "$3" = --all-messages ] || { printf '%s\\n' '${SESSION_BODY}' '${FIRST_PAGE}'; exit 0; }\n` +
        'echo "usage read failed" >&2\nexit 1'
      : [
          `printf '%s\\n' '${SESSION_BODY}'`,
          `printf '%s\\n' '${FIRST_PAGE}'`,
          `printf '%s\\n' '${EMPTY_PAGE}'`,
          "exit 0",
        ].join("\n");
  await writeFile(
    stub,
    `#!/bin/sh
case "$1" in
  --abort) exit 0 ;;
  --usage)
${usage}
    ;;
esac
exit 0
`,
    "utf8",
  );
  await chmod(stub, 0o755);
  return stub;
}

/** One valid attempt record; `state` decides whether a stop or a collect acts on it. */
function makeAttemptRecord(
  state: AttemptRecord["state"],
  worktreePath: string,
  id = ATTEMPT_ID,
): AttemptRecord {
  return {
    id,
    workOrderId: "wo-spend1c",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath,
    baseCommit: "a".repeat(40),
    state,
    revision: 1,
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: SESSION_ID,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: "opencode",
      remotePort: RUNNER_REMOTE_PORT,
      host: null,
      agent: "lane",
      model: MODEL_ID,
      variant: null,
    },
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
  };
}

async function seedAttempt(stateDir: string, state: AttemptRecord["state"]): Promise<void> {
  await new AttemptRepositoryAdapter({ stateDir }).saveAttempt(
    makeAttemptRecord(state, path.join(stateDir, "attempt-worktree")),
  );
}

/** One active lane run that lists `attemptIds`. */
async function seedLaneRun(
  stateDir: string,
  runId: string,
  attemptIds: readonly string[],
): Promise<void> {
  const built = LaneRun.create({
    version: 1,
    runId,
    workOrderId: "wo-spend1c",
    tier: 2,
    seatPlanRef: "a".repeat(64),
    cursors: { "first-pass": 0, fix: null, review: null },
    round: 0,
    attemptIds,
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: "policy-spend1c",
  });
  if (!built.success) {
    throw new Error("fixture must be a valid LaneRun record");
  }
  const record: LaneRunRecord = built.value.toRecord();
  await new LaneRunRepositoryAdapter({ stateDir }).create(record);
}

/** Parsed JSONL rows of one telemetry file, without the schema header; null when absent. */
async function readTelemetryRows(
  stateDir: string,
  fileName: string,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    const content = await readFile(path.join(stateDir, "telemetry", fileName), "utf8");
    return content
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      // The first line is the store's bare header; every data row keeps
      // its own fields (the lane usage row carries a schemaVersion too).
      .filter((row) => Object.keys(row).length > 1);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** The one month's spend ledger rows, or null when no month file exists. */
async function readSpendRows(
  stateDir: string,
): Promise<Array<Record<string, unknown>> | null> {
  let names: string[];
  try {
    names = await readdir(path.join(stateDir, "telemetry"));
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const monthFile = names.find(
    (name) => name.startsWith("spend-ledger-") && name.endsWith(".jsonl"),
  );
  return monthFile === undefined ? null : readTelemetryRows(stateDir, monthFile);
}

describe("API attempt usage wiring (SPEND-1C)", () => {
  it("a stop through the API composition records one usage row and one spend row", async () => {
    const stateDir = await makeTempDir("fleet-spend1c-stop-");
    const ocmRunBin = await makeOcmRunStub();
    await seedAttempt(stateDir, "running");
    const work = createConfiguredWorkComposition({
      stateDir,
      ocmRunBin,
      runnerRemotePort: RUNNER_REMOTE_PORT,
    });

    const stopped = await work.stopAttempt.stopAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(stopped.outcome).toBe("terminated");

    const usageRows = await readTelemetryRows(stateDir, "lane-usage.jsonl");
    expect(usageRows).toHaveLength(1);
    expect(usageRows![0]).toMatchObject({ attemptId: ATTEMPT_ID, source: "opencode-api" });

    const spendRows = await readSpendRows(stateDir);
    expect(spendRows).toHaveLength(1);
    expect(spendRows![0]).toMatchObject({ attemptId: ATTEMPT_ID, month: "2026-11" });
  });

  it("a refused collection through the API composition records one usage row and one spend row", async () => {
    const stateDir = await makeTempDir("fleet-spend1c-collect-");
    const ocmRunBin = await makeOcmRunStub();
    await seedAttempt(stateDir, "ended");
    const work = createConfiguredWorkComposition({
      stateDir,
      ocmRunBin,
      runnerRemotePort: RUNNER_REMOTE_PORT,
    });

    const collected = await work.collectAttemptArtifacts.collectAttemptArtifacts({
      attemptId: ATTEMPT_ID,
      workOrderId: "wo-spend1c",
      // An escaping path is refused before any artifact read, and the ended
      // attempt's usage is still recorded.
      expectedArtifacts: ["../escape"],
      completionReceipt: {
        attemptId: ATTEMPT_ID,
        sessionId: SESSION_ID,
        endedAtIso: NOW_ISO,
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: false,
      },
    });
    expect(collected.outcome).toBe("refused");

    const usageRows = await readTelemetryRows(stateDir, "lane-usage.jsonl");
    expect(usageRows).toHaveLength(1);
    expect(usageRows![0]).toMatchObject({ attemptId: ATTEMPT_ID, source: "opencode-api" });

    const spendRows = await readSpendRows(stateDir);
    expect(spendRows).toHaveLength(1);
    expect(spendRows![0]).toMatchObject({ attemptId: ATTEMPT_ID });
  });

  it("a reconcile through the API composition records one spend row and no usage row", async () => {
    const stateDir = await makeTempDir("fleet-spend1c-reconcile-");
    const ocmRunBin = await makeOcmRunStub();
    await seedAttempt(stateDir, "running");
    const work = createConfiguredWorkComposition({
      stateDir,
      ocmRunBin,
      runnerRemotePort: RUNNER_REMOTE_PORT,
    });

    const reconciled = await work.reconcileAttempt.reconcileAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(reconciled.outcome).toBe("ended");

    const spendRows = await readSpendRows(stateDir);
    expect(spendRows).toHaveLength(1);
    expect(spendRows![0]).toMatchObject({ attemptId: ATTEMPT_ID, month: "2026-11" });
    expect(await readTelemetryRows(stateDir, "lane-usage.jsonl")).toBeNull();
  }, 20_000);

  it("a usage read that fails leaves the stop terminated and stores the usage as unavailable", async () => {
    const stateDir = await makeTempDir("fleet-spend1c-failed-read-");
    const ocmRunBin = await makeOcmRunStub({ usageFails: true });
    await seedAttempt(stateDir, "running");
    const work = createConfiguredWorkComposition({
      stateDir,
      ocmRunBin,
      runnerRemotePort: RUNNER_REMOTE_PORT,
    });

    const stopped = await work.stopAttempt.stopAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(stopped.outcome).toBe("terminated");

    const stored = await new AttemptRepositoryAdapter({ stateDir }).findAttemptById(
      ATTEMPT_ID,
    );
    expect(stored?.state).toBe("cancelled");
    expect(stored?.usage?.source).toBe("unavailable");
  });

  it("a run-owned attempt is refused and nothing is recorded", async () => {
    const stateDir = await makeTempDir("fleet-spend1c-run-owned-");
    const ocmRunBin = await makeOcmRunStub();
    await seedAttempt(stateDir, "running");
    await seedLaneRun(stateDir, RUN_ID, [ATTEMPT_ID]);
    const work = createConfiguredWorkComposition({
      stateDir,
      ocmRunBin,
      runnerRemotePort: RUNNER_REMOTE_PORT,
    });

    const stopped = await work.stopAttempt.stopAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(stopped).toEqual({ outcome: "refused", reason: "run-owned", runId: RUN_ID });

    expect(await readTelemetryRows(stateDir, "lane-usage.jsonl")).toBeNull();
    expect(await readSpendRows(stateDir)).toBeNull();
  });

  it("a route without a port is refused with its reason", async () => {
    const attempt = makeAttemptRecord("running", "/tmp/unused-worktree");
    const noPort = { routeFor: () => ({ kind: "legacy" as const }) };

    expect(usageRouteForAttempt(noPort, attempt)).toEqual({
      ok: false,
      reason: "no runner port recorded or configured",
    });

    const adapter = new OpencodeApiUsageAdapter({
      routeForAttempt: (requested) => usageRouteForAttempt(noPort, requested),
      run: async () => {
        throw new Error("a refused route must start no process");
      },
    });
    const read = await adapter.readUsage({ attempt });
    expect(read.outcome).toBe("unavailable");
    expect(read.usage.reason).toBe("no runner port recorded or configured");
  });
});
