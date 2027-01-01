/**
 * The folders the composed gate keeps its task cache root away from. The runtime, the installation, the
 * project profile and the gate adapter are the real ones; only the host's answers are scripted.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { FleetInstallation } from "@fleet/installation";
import type { CommandExecutorPort, ExecutorForRecordedHostResult, GatePredicatePort } from "@fleet/work-execution";

import { createFleetCliRuntime } from "../composition.js";

const HEAD = "a".repeat(40);
const CLONE = "/pool/clone";
/** Where the clone really is: its path is a link, so only its own entry covers this folder. */
const REAL_CLONE = "/real/clone";
const WORKTREE = "/lanes/w1";
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function makeStateDir(): string {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "gate-task-cache-wiring-")));
  folders.push(folder);
  return folder;
}

function installationWith(cacheRoot: string): FleetInstallation {
  const runner = { kind: "opencode", port: 46000 };
  return {
    schemaVersion: 2,
    forge: { mode: "none" },
    hosts: {
      local: {
        transport: "local",
        worktreeRoot: "/lanes",
        roles: ["orchestrator", "lane-runner"],
        runner: { ...runner, gateSlot: { path: "/usr/local/bin/gate-slot", slots: 2, cacheRoot } },
      },
      other: { transport: "ssh", sshAlias: "other", worktreeRoot: "/other-lanes", roles: ["lane-runner"], runner },
    },
  } as FleetInstallation;
}

/** Answers the probe with every path as its own, git with a clean commit, and passes everything else. */
function scriptedHost(commands: string[][]): CommandExecutorPort {
  return {
    run: async (argv) => {
      const ok = (stdout: string) => ({ exitCode: 0, signal: null, stdout, stderr: "" });
      if (argv[3] === "fleet-gate-cache-probe") {
        const named = argv.slice(5).map((folder) => (folder === CLONE ? REAL_CLONE : folder));
        return ok([argv[4], "/home/dev", "/home/dev/.local/state", ...named, ""].join("\n"));
      }
      if (argv.includes("rev-parse")) return ok(HEAD + "\n");
      if (argv.includes("rev-list")) return ok("2\n");
      if (argv.includes("yarn")) commands.push([...argv]);
      return ok("");
    },
  };
}

/** Evaluates one build through the composed gate adapter of an installation with this cache root. */
async function gateBuild(stateDir: string, cacheRoot: string, prepare?: (runtime: ReturnType<typeof createFleetCliRuntime>) => void) {
  const runtime = createFleetCliRuntime({ stateDir, installation: installationWith(cacheRoot) });
  const registered = await runtime.coordination.registerProjectProfile.registerProjectProfile({
    projectId: "project-1",
    displayName: "Project",
    repository: "example-org/example-repo",
    designatedDispatcherHost: "local",
    policyRevision: "pol-1",
    maxConcurrentLanes: 1,
    runnerCapabilities: {},
    clones: { other: { path: CLONE, worktreeRoot: "/clone-lanes", barePath: "/bare/repo.git" } },
  });
  expect(registered.outcome).toBe("registered");
  prepare?.(runtime);
  const { gatePredicates } = (runtime.execution.attemptGate as unknown as { deps: { gatePredicates: GatePredicatePort } }).deps;
  // Only the host's answers are replaced; which host and which settings apply is still the composed answer.
  const inner = gatePredicates as unknown as {
    executorForRecordedHost: (recorded: unknown) => ExecutorForRecordedHostResult;
    laneDiffCheckFor: unknown;
  };
  const resolve = inner.executorForRecordedHost;
  const commands: string[][] = [];
  inner.executorForRecordedHost = (recorded) => ({ ...resolve(recorded), executor: scriptedHost(commands) }) as ExecutorForRecordedHostResult;
  inner.laneDiffCheckFor = () => ({ checkLaneDiff: async () => ({ outcome: "clean" }) });
  const result = await gatePredicates.evaluateGatePredicates({
    attemptId: "attempt-1",
    worktreePath: WORKTREE,
    runner: { kind: "opencode", remotePort: 46000, host: null, hostName: "local", agent: null, model: null, variant: null },
    baseCommit: "b".repeat(40),
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ["src"],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ["yarn", "build"] }] },
  });
  const build = result.outcome === "evaluated" ? result.results.find(({ kind }) => kind === "command") : undefined;
  return { build, argv: commands.find((argv) => argv.includes("build")) ?? [] };
}

describe("the task cache root of the composed gate", () => {
  it("is used when it is away from every folder of the installation", async () => {
    const { build, argv } = await gateBuild(makeStateDir(), "/srv/cache");
    expect(build).toMatchObject({ verdict: "pass", detail: "exit 0" });
    expect(argv).toContain("/srv/cache/w1");
  });

  it.each([
    ["the state folder", (stateDir: string) => stateDir],
    ["the worktree root of another host", () => "/other-lanes"],
    ["a clone", () => REAL_CLONE],
    ["the folder that holds a clone", () => "/pool"],
    ["the worktree root of a clone", () => "/clone-lanes"],
    ["the bare repository of a clone", () => "/bare/repo.git"],
  ])("is refused inside %s", async (_kind, folderOf) => {
    const stateDir = makeStateDir();
    const { build, argv } = await gateBuild(stateDir, folderOf(stateDir) + "/cache");
    expect(build).toMatchObject({ verdict: "pass", detail: "exit 0, no task cache: overlap" });
    expect(argv).toContain("TURBO_CACHE=local:,remote:");
  });

  it("is refused when the project profiles cannot be listed", async () => {
    const { build } = await gateBuild(makeStateDir(), "/srv/cache", (runtime) => {
      vi.spyOn(runtime.coordination.listProjectProfilesReadOnly, "listProjectProfiles").mockRejectedValue(new Error("unreadable"));
    });
    expect(build).toMatchObject({ verdict: "pass", detail: "exit 0, no task cache: folders-unknown" });
  });
});
