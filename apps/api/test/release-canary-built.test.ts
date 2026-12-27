/**
 * The release canary against the built API and the built command line: every registration, start, pass and abandon is
 * answered by the real thing, so a request that the build refuses fails here. The repository, the state and the home
 * folder are throwaway folders. No program that could reach a network or a model can run: the first folder of `PATH`
 * holds stand-ins that only record their call and fail. A missing build fails; it never skips.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CanaryCallResult } from "../../cli/src/release-canary-answer.js";
import { openCanaryApi, type CanaryApi } from "../../cli/src/release-canary-api.js";
import { runReleaseCanary, type CanaryRunDeps, type CanaryRunResult } from "../../cli/src/release-canary.js";

const BUILD = fileURLToPath(new URL("../../../", import.meta.url));
const HOST = "sample-host";
const PROJECT = "sample-project";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const STAND_INS = ["ssh", "gh", "curl", "opencode", "nc"];

interface ChildRecord {
  output: string;
  exitCode: number | null;
}
interface Answer {
  readonly call: string;
  readonly ok: boolean;
  readonly value: unknown;
}

let root = "";
const running = new Set<ChildProcess>();
const at = (...parts: string[]): string => path.join(root, ...parts);

function git(cwd: string, ...args: string[]): string {
  const env = { PATH: process.env["PATH"] ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const identity = ["-c", "user.name=sample", "-c", "user.email=sample@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd, env, encoding: "utf8" }).trim();
}

/** A repository with one commit, its clone and the stand-ins; gives the commit. */
function makeFolders(): string {
  for (const dir of ["bin", "home", "tmp", "work", "live-state", "worktrees"]) mkdirSync(at(dir), { mode: 0o700 });
  for (const name of STAND_INS) {
    writeFileSync(at("bin", name), `#!/bin/sh\necho "${name} $*" >> '${at("stand-ins.log")}'\nexit 97\n`);
    chmodSync(at("bin", name), 0o755);
  }
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", at("origin.git"), "clone");
  writeFileSync(at("clone", "AGENTS.md"), "# Sample\n");
  writeFileSync(at("clone", "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(at("clone", ".gitignore"), ".lane/\n");
  git(at("clone"), "checkout", "-q", "-B", "main");
  git(at("clone"), "add", "-A");
  git(at("clone"), "commit", "-q", "-m", "first");
  git(at("clone"), "push", "-q", "origin", "main");
  return git(at("clone"), "rev-parse", "HEAD");
}

function writeInstallation(): void {
  const seat = { tool: "opencode", costClass: "plan-quota" };
  const runner = {
    kind: "opencode",
    port: 1,
    maxLanes: 1,
    capabilities: {
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      filesystemScope: "scoped-worktree",
    },
  };
  const installation = {
    schemaVersion: 2,
    hosts: { [HOST]: { transport: "local", worktreeRoot: at("worktrees"), roles: ["orchestrator", "lane-runner"], runner } },
    tools: ["opencode"],
    seats: [
      { ...seat, id: "seat-first", model: "example/implementer-model", agent: "lane", roles: ["implementer"] },
      { ...seat, id: "seat-review", model: "example/reviewer-model", agent: "reviewer", roles: ["reviewer"] },
    ],
    chains: { implementer: [{ seatId: "seat-first" }], reviewer: [{ seatId: "seat-review" }] },
    policy: { conductor: { enabled: true } },
    shelf: { provider: "local" },
    forge: { mode: "none" },
    verification: { procedures: { gate: { command: "true", args: [] } } },
  };
  writeFileSync(at("installation.json"), JSON.stringify(installation));
}

function writeConfig(baseCommit: string): void {
  const config = {
    version: 1,
    project: {
      projectId: PROJECT,
      displayName: "Sample Project",
      repository: at("origin.git"),
      designatedDispatcherHost: HOST,
      policyRevision: "policy-sample",
      defaultBranch: "main",
      clone: { path: at("clone"), worktreeRoot: at("worktrees") },
    },
    baseCommit,
    seats: {
      firstPass: { id: "seat-first", tool: "opencode", model: "example/implementer-model", agent: "lane" },
      review: { id: "seat-review", model: "example/reviewer-model" },
    },
    timeLimitSeconds: 60,
    forbiddenStateDirs: [at("live-state")],
  };
  writeFileSync(at("config.json"), JSON.stringify(config));
}

/** The real API with every answer recorded. */
function recorded(api: CanaryApi, answers: Answer[]): CanaryApi {
  const record =
    <A extends unknown[], T>(call: string, run: (...args: A) => Promise<CanaryCallResult<T>>) =>
    async (...args: A): Promise<CanaryCallResult<T>> => {
      const answer = await run(...args);
      answers.push({ call, ok: answer.ok, value: answer.ok ? answer.value : answer.reason });
      return answer;
    };
  return {
    registerProject: record("project", api.registerProject),
    registerWorkOrder: record("work-order", api.registerWorkOrder),
    probeProject: record("probe", api.probeProject),
    readRun: record("run", api.readRun),
    readAttempt: record("attempt", api.readAttempt),
    readEvidence: record("evidence", api.readEvidence),
    close: api.close,
  };
}

function track(child: ChildProcess): ChildProcess {
  running.add(child);
  child.once("close", () => running.delete(child));
  return child;
}

async function runCanary(): Promise<{ result: CanaryRunResult; children: ChildRecord[]; answers: Answer[] }> {
  const children: ChildRecord[] = [];
  const answers: Answer[] = [];
  let now = Date.now();
  const deps: CanaryRunDeps = {
    start: (spec) => {
      const record: ChildRecord = { output: "", exitCode: null };
      children.push(record);
      const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ["ignore", "pipe", "ignore"] });
      track(child);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        record.output += chunk;
        spec.onOutput(chunk);
      });
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("error", () => resolve({ exitCode: null, signal: null }));
        child.once("close", (exitCode, signal) => {
          record.exitCode = exitCode;
          resolve({ exitCode, signal });
        });
      });
      return { pid: child.pid, done };
    },
    kill: (pid) => [...running].find((child) => child.pid === pid)?.kill("SIGKILL"),
    openApi: async (input) => {
      const opened = await openCanaryApi({
        ...input,
        deps: {
          fetch: (url, init) => fetch(url, init),
          start: (spec) => {
            const child = track(spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: "ignore" }));
            const exited = new Promise<void>((resolve) => {
              child.once("error", () => resolve());
              child.once("exit", () => resolve());
            });
            return { handle: child, exited };
          },
        },
      });
      return opened.ok ? { ok: true, api: recorded(opened.api, answers) } : opened;
    },
    clock: { now: () => now, wait: async (ms) => void (now += ms) },
  };
  const result = await runReleaseCanary({
    build: BUILD,
    sha: SHA,
    configFile: at("config.json"),
    installationFile: at("installation.json"),
    workDir: at("work"),
    env: { PATH: `${at("bin")}:${process.env["PATH"] ?? ""}`, HOME: at("home"), TMPDIR: at("tmp"), OCM_REMOTE_PORT: "1" },
    deps,
  });
  return { result, children, answers };
}

beforeEach(() => {
  for (const entry of ["apps/api/.output/server/index.mjs", "apps/cli/dist/bin.js"]) {
    if (!existsSync(path.join(BUILD, entry))) throw new Error(`build output missing: ${entry}`);
  }
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "release-canary-built-")));
  writeConfig(makeFolders());
  writeInstallation();
});

afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  // A test may have taken the right to write from it.
  chmodSync(at("worktrees"), 0o700);
  rmSync(root, { recursive: true, force: true });
});

describe("the release canary against the built command line and API", () => {
  it("carries its registration, work order, start and pass through the real build", async () => {
    const { result, children, answers } = await runCanary();
    const [start, pass] = children;
    const started = JSON.parse(start?.output ?? "") as { runId: string };
    expect(started).toMatchObject({ outcome: "started", hostName: HOST });
    // No model can be reached: the pass gives the order to the runner, is refused there and parks the run.
    expect(JSON.parse(pass?.output.split("\n")[0] ?? "")).toMatchObject({
      outcome: "completed",
      runs: [{ runId: started.runId, steps: [{ step: "dispatch", reasonCode: "runner-refused" }, {}, { outcome: "parked" }] }],
    });
    expect(children.map((child) => child.exitCode)).toEqual([0, 0]);
    expect(answers.map(({ call, ok }) => `${call} ${String(ok)}`)).toEqual([
      "project true",
      "work-order true",
      "probe true",
      "run true",
      "attempt true",
    ]);
    expect(answers[3]?.value).toMatchObject({ runId: started.runId, state: "parked", parked: { reason: "seat-plan-exhausted" } });
    expect(answers[4]?.value).toMatchObject({ state: "cancelled", headCommit: null, commitsSinceBase: [], costUsd: null });
    expect(result).toMatchObject({ result: "unable", reason: "seat-refused", review: "none", laneCostUsd: null });
    expect(readdirSync(at("live-state"))).toEqual([]);
    // The runner only asked whether something listens on the loopback port.
    const asked = readFileSync(at("stand-ins.log"), "utf8").trim().split("\n");
    expect(asked.filter((line) => !line.startsWith("nc -z 127.0.0.1 "))).toEqual([]);
  }, 180_000);

  it("abandons a start that the real build could not finish", async () => {
    // The folder of the worktrees is there, so the probe passes, but nothing can be made in it.
    chmodSync(at("worktrees"), 0o500);
    const { result, children } = await runCanary();
    expect(children.map((child) => JSON.parse(child.output.split("\n")[0] ?? "") as unknown)).toMatchObject([
      { outcome: "incomplete", step: "worktree" },
      { outcome: "abandoned", capacity: "released" },
    ]);
    expect(children.map((child) => child.exitCode)).toEqual([1, 0]);
    expect(result).toMatchObject({ result: "fail", reason: "start-refused" });
  }, 180_000);
});
