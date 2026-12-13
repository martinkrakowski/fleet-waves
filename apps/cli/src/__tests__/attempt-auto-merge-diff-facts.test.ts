/**
 * The CLI composition binds the attempt diff facts read into auto-merge: the
 * touched paths are read from commits in the repository clone (the attempt's
 * worktree no longer exists), a decision-machinery path is a door, and an
 * ordinary diff reaches the gate. Removing the binding fails the door case.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createFleetCliRuntime } from "../composition.js";
import { runCli } from "../index.js";
import { loadInstallation, type FleetInstallation } from "@fleet/installation";
import type { AttemptRecord, WorkOrderRecord } from "@fleet/work-execution";

const ATTEMPT_ID = "attempt-example-1";
const WORK_ORDER_ID = "wo-example-1";
const PROJECT_ID = "project-example-1";
const POLICY_REVISION = "pol-1";
const IMPLEMENTER_MODEL = "provider-a/glm-5.3";

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/** A clone with a base commit and a head commit that adds `file`. */
function makeClone(root: string, file: string): { clone: string; base: string; head: string } {
  const clone = path.join(root, "clone");
  mkdirSync(clone);
  git(clone, "init", "-q", "-b", "main");
  writeFileSync(path.join(clone, "README.md"), "base\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "base");
  const base = git(clone, "rev-parse", "HEAD");
  mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
  writeFileSync(path.join(clone, file), "change\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "head");
  return { clone, base, head: git(clone, "rev-parse", "HEAD") };
}

function makeInstallation(worktreeRoot: string): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: "github" as const, owner: "example-org", repo: "example-repo" },
    hosts: {
      here: {
        transport: "local",
        worktreeRoot,
        roles: ["orchestrator", "lane-runner", "verifier"],
        runner: { kind: "opencode", port: 46000 },
      },
    },
    policy: { autoMerge: { enabled: true, allowHighRisk: false, onBlocked: "hold" } },
  };
}

function makeWorkOrder(base: string): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: "task-example-1",
    laneId: "lane-example-1",
    repository: "example-org/example-repo",
    baseCommit: base,
    ownedPaths: ["src/example.ts"],
    policyRevision: POLICY_REVISION,
    prerequisiteWorkOrderIds: [],
    state: "ready-to-merge",
    revision: 1,
    createdAtIso: "2026-10-28T09:00:00.000Z",
    updatedAtIso: "2026-10-28T09:00:00.000Z",
    risk: "standard",
  };
}

function makeAttempt(base: string, head: string, worktreePath: string): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    state: "collected",
    outcome: "done",
    baseCommit: base,
    worktreePath,
    briefDigest: "digest-example-1",
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    ownerDecisionReferences: [],
    artifacts: {
      headCommit: head,
      commitsSinceBase: [head],
      collectedArtifactPaths: ["/tmp/patch.diff"],
      notes: "present",
    },
    runner: { kind: "opencode", remotePort: null, host: null, agent: null, model: IMPLEMENTER_MODEL, variant: null },
    createdAtIso: "2026-10-28T09:00:00.000Z",
    updatedAtIso: "2026-10-28T09:30:00.000Z",
  };
}

async function runAutoMerge(file: string): Promise<{ outcome: string; reason: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "fleet-auto-merge-diff-facts-"));
  createdDirs.push(dir);
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir);
  const { clone, base, head } = makeClone(dir, file);
  const worktreeRoot = path.join(dir, "worktrees");
  const installation = makeInstallation(worktreeRoot);
  const installFile = path.join(dir, "fleet.json");
  writeFileSync(installFile, `${JSON.stringify(installation, null, 2)}\n`, "utf8");
  const runtime = createFleetCliRuntime({
    stateDir,
    installation,
    loadInstallationForAutoMerge: () => loadInstallation({ file: installFile }),
    forgeGhRunner: async () => {
      throw new Error("gh unexpectedly invoked");
    },
  });
  await runtime.coordination.projectProfileRepository.saveProfile({
    projectId: PROJECT_ID,
    displayName: "Project",
    repository: "https://github.com/example/repo",
    designatedDispatcherHost: "here",
    policyRevision: POLICY_REVISION,
    maxConcurrentLanes: 1,
    runnerCapabilities: {},
    revision: 0,
    updatedAtIso: "2026-10-31T00:00:00Z",
    status: "active",
    defaultBranch: null,
    clones: { here: { path: clone, worktreeRoot } },
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
  });
  await runtime.execution.workOrderRepository.saveWorkOrder(makeWorkOrder(base));
  // The attempt's worktree path does not exist: the diff must come from the clone.
  await runtime.execution.attemptRepository.saveAttempt(makeAttempt(base, head, path.join(worktreeRoot, ATTEMPT_ID)));
  const out: string[] = [];
  await runCli(
    ["attempt", "auto-merge", "--json", JSON.stringify({ attemptId: ATTEMPT_ID })],
    { stdout: (t) => out.push(t), stderr: () => {} },
    runtime,
  );
  return JSON.parse(out.join("")) as { outcome: string; reason: string };
}

describe("fleet-v2 attempt auto-merge reads the touched paths from the clone", () => {
  it("treats a touched decision-machinery path as a door although the worktree is gone", async () => {
    expect(await runAutoMerge("apps/cli/src/conductor.ts")).toMatchObject({ outcome: "not-merged", reason: "door-named" });
  });

  it("reaches the gate for an ordinary small diff", async () => {
    expect(await runAutoMerge("docs/a.md")).toMatchObject({ outcome: "not-merged", reason: "gate-not-passed" });
  });
});
