/**
 * The release canary against the built API and the built command line: every registration, start, pass and abandon is
 * answered by the real thing, so a request that the build refuses fails here. The repository, the state and the home
 * folder are throwaway folders. No program that could reach a network or a model can run: the first folder of `PATH`
 * holds stand-ins that only record their call and fail. Where a run is to reach its gate, a script takes the place of
 * the lane and of the reviewer, behind a server on the loopback address. A missing build fails; it never skips.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CanaryCallResult } from "../../cli/src/release-canary-answer.js";
import { openCanaryApi, type CanaryApi } from "../../cli/src/release-canary-api.js";
import { runReleaseCanary, type CanaryRunDeps, type CanaryRunInput, type CanaryRunResult } from "../../cli/src/release-canary.js";

const BUILD = fileURLToPath(new URL("../../../", import.meta.url));
const HOST = "sample-host";
const PROJECT = "sample-project";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const STAND_INS = ["ssh", "gh", "curl", "opencode", "nc"];
const POLL_MS = 250;
const WAIT = { timeout: 120_000, interval: POLL_MS };
const E2E = path.join(BUILD, "tests/e2e");
const OWNED = "scripts/release-canary";
const REVIEW_PASS = { verdict: "PASS", findings: [] };
const REVIEW_FAIL = { verdict: "FAIL", findings: [{ severity: "blocker", file: `${OWNED}/sum.mjs`, line: 1, summary: "example" }] };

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
let port = 1;
/** The entries of the gate jobs folder of the run, as they were at the end of the last child. */
let gateJobs: string[] = [];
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
  git(at("origin.git"), "config", "receive.autogc", "false");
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

/** An executable of the first folder of `PATH`. */
function writeProgram(name: string, ...lines: string[]): void {
  writeFileSync(at("bin", name), ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(at("bin", name), 0o755);
}

/**
 * A loopback server and a client in the place of the lane, which makes one commit, and of the reviewer. The first
 * `ending` sessions of the lane end by themselves; every later one stays busy until it is interrupted.
 * Gives the server. The brief check always passes; `codeReview` is the answer of the code review. The build keeps 20 seconds between two
 * starts of a session: with `spaced` the lane, the check of the order and the code review all take longer than that, so
 * that no start ever has to wait for it, however fast the host is.
 */
async function makeLane(codeReview: object, ending: number, spaced = false): Promise<ChildProcess> {
  // The real two only ever ask the loopback address here: no host is configured.
  for (const name of ["curl", "nc"]) rmSync(at("bin", name));
  const pause = spaced ? ["sleep 21"] : [];
  const check = [
    "import { existsSync, rmSync } from 'node:fs';",
    "import { setTimeout as sleep } from 'node:timers/promises';",
    `rmSync('${at("pass-ended")}', { force: true });`,
    // The brief check runs beside this one, within the same pass.
    `while (!existsSync('${at("pass-ended")}')) await sleep(50);`,
    "await sleep(21_000);",
  ];
  const lane = [
    ...pause,
    `mkdir -p ${OWNED}`,
    `echo 'export const sum = (a, b) => a + b;' > ${OWNED}/sum.mjs`,
    `cat > ${OWNED}/sum.test.mjs <<'EOF'`,
    "import assert from 'node:assert';",
    "import test from 'node:test';",
    "import { sum } from './sum.mjs';",
    ...(spaced ? check : []),
    "test('adds', () => assert.equal(sum(1, 2), 3));",
    "EOF",
    `git add ${OWNED}`,
    "git -c user.name=sample -c user.email=sample@example.invalid commit -q -m 'add a sum'",
  ];
  writeFileSync(at("lane.sh"), lane.join("\n"));
  for (const [name, answer] of Object.entries({ "brief-check": REVIEW_PASS, "code-review": codeReview })) {
    const text = "```json\n" + JSON.stringify(answer) + "\n```";
    const events = [{ type: "step_start", part: { type: "step-start" } }, { type: "text", part: { type: "text", text } }, { type: "step_finish" }];
    writeFileSync(at(`${name}.jsonl`), events.map((event) => JSON.stringify(event)).join("\n"));
  }
  const reviewer = [
    `if [ ! -e '${at("reviewed")}' ]; then touch '${at("reviewed")}'; exec cat '${at("brief-check.jsonl")}'; fi`,
    ...pause,
    `exec cat '${at("code-review.jsonl")}'`,
  ];
  writeFileSync(at("reviewer.sh"), reviewer.join("\n"));
  writeProgram(
    "opencode",
    `case " $* " in *" --agent reviewer "*) exec sh '${at("reviewer.sh")}' ;; esac`,
    `export FAKE_OPENCODE_PIDS_FILE='${at("clients.log")}' FAKE_OPENCODE_FLIP=1`,
    `echo client >> '${at("sessions.log")}'`,
    `if [ "$(wc -l < '${at("sessions.log")}')" -le ${String(ending)} ]; then`,
    `  export FAKE_OPENCODE_LANE_SCRIPT='${at("lane.sh")}' FAKE_OPENCODE_END=1`,
    "fi",
    `exec sh '${path.join(E2E, "fake-opencode")}' "$@"`,
  );
  // The gate asks the package manager for its version. The real one could load itself from the network into a cache of its
  // own under HOME, which no variable of the canary reaches; this one leaves a scratch file.
  writeProgram("yarn", 'touch "$TMPDIR/scratch"', "echo 4.0.0");
  const server = track(spawn(process.execPath, [path.join(E2E, "fake-opencode-server.mjs")], { stdio: ["ignore", "pipe", "ignore"], detached: true }));
  port = await new Promise<number>((resolve, reject) => {
    server.once("close", () => reject(new Error("the loopback server ended")));
    server.stdout?.setEncoding("utf8").once("data", (line: string) => resolve(Number(line.trim().replace("port=", ""))));
  });
  return server;
}

function writeInstallation(): void {
  const seat = { tool: "opencode", costClass: "plan-quota" };
  const runner = {
    kind: "opencode",
    port,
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
    timeLimitSeconds: 1200,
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

function canaryInput(): Omit<CanaryRunInput, "deps"> {
  return {
    build: BUILD,
    sha: SHA,
    configFile: at("config.json"),
    installationFile: at("installation.json"),
    workDir: at("work"),
    env: { PATH: `${at("bin")}:${process.env["PATH"] ?? ""}`, HOME: at("home"), TMPDIR: at("tmp"), OCM_REMOTE_PORT: String(port) },
  };
}

async function runCanary(): Promise<{ result: CanaryRunResult; children: ChildRecord[]; answers: Answer[] }> {
  const children: ChildRecord[] = [];
  const answers: Answer[] = [];
  let now = Date.now();
  const deps: CanaryRunDeps = {
    start: (spec) => {
      const record: ChildRecord = { output: "", exitCode: null };
      children.push(record);
      const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ["ignore", "pipe", "ignore"], detached: true });
      track(child);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        record.output += chunk;
        spec.onOutput(chunk);
      });
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("error", () => resolve({ exitCode: null, signal: null }));
        child.once("close", (exitCode, signal) => {
          record.exitCode = exitCode;
          const [folder = ""] = readdirSync(at("work"));
          if (existsSync(at("work", folder, "gate-jobs"))) gateJobs = readdirSync(at("work", folder, "gate-jobs"));
          resolve({ exitCode, signal });
        });
      });
      return { pid: child.pid, done };
    },
    kill: (pid) => void process.kill(-pid, "SIGKILL"),
    openApi: async (input) => {
      const opened = await openCanaryApi({
        ...input,
        deps: {
          fetch: (url, init) => fetch(url, init),
          start: (spec) => {
            const child = track(spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: "ignore", detached: true }));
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
    clock: {
      now: () => now,
      wait: async (ms, signal) => {
        if (signal === undefined) writeFileSync(at("pass-ended"), "");
        // The wait between two passes is a short one here; a limit of a child is a real one.
        await sleep(signal === undefined ? POLL_MS : ms, undefined, { signal }).catch(() => undefined);
        if (signal === undefined) now += ms;
      },
    },
  };
  const result = await runReleaseCanary({ ...canaryInput(), deps });
  return { result, children, answers };
}

beforeEach(() => {
  for (const entry of ["apps/api/.output/server/index.mjs", "apps/cli/dist/bin.js"]) {
    if (!existsSync(path.join(BUILD, entry))) throw new Error(`build output missing: ${entry}`);
  }
  port = 1;
  gateJobs = [];
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "release-canary-built-")));
  writeConfig(makeFolders());
  writeInstallation();
});

/** Ends a process group; everything in it may have ended on its own. */
function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

const linesOf = (name: string): string[] => (existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : []);

/** The lines that the canary wrote about its own process and its API, in the one run folder. */
function processesOf(): string[] {
  const [folder = ""] = existsSync(at("work")) ? readdirSync(at("work")) : [];
  return linesOf(path.join("work", folder, "processes"));
}

/** The API that the command noted, while the process with that id is still the one that was noted. */
function notedApis(): number[] {
  return processesOf().flatMap((line) => {
    const [role, , pid = "", startTime] = line.split(" ");
    const file = `/proc/${pid}/stat`;
    if (role !== "api" || !existsSync(file)) return [];
    const stat = readFileSync(file, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === startTime ? [Number(pid)] : [];
  });
}

/**
 * The groups that a process of this test started for itself: the clients of the lane, and the children of the canary
 * as a process of its own. An id counts only while its command names the folder or the server of this test, so that an
 * id that something else has got since is left alone.
 */
function groupsLeft(): number[] {
  const ids = [...linesOf("clients.log"), ...linesOf("process.log").flatMap((line) => /^child (\d+)$/.exec(line)?.[1] ?? [])];
  return ids.map(Number).filter((pid) => {
    const command = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout;
    return command.includes(root) || command.includes(`127.0.0.1:${String(port)}`);
  });
}

afterEach(() => {
  for (const child of running) if (child.pid !== undefined) endGroup(child.pid);
  for (const pid of [...groupsLeft(), ...notedApis()]) endGroup(pid);
  rmSync(root, { recursive: true, force: true });
});

/** What the build wrote under `HOME`, the scratch folder of the operator and the live state. */
function expectNothingOutside(): void {
  for (const dir of ["home", "tmp", "live-state"]) expect(readdirSync(at(dir), { recursive: true }), dir).toEqual([]);
}

interface ServerState {
  readonly sessions: Record<string, string>;
  readonly interrupts: string[];
}

const serverState = async (): Promise<ServerState> => (await (await fetch(`http://127.0.0.1:${String(port)}/__state`)).json()) as ServerState;

/** A session of the lane was interrupted, and no session works any more. */
async function expectNoSession(): Promise<void> {
  const { sessions, interrupts } = await serverState();
  expect(interrupts).not.toEqual([]);
  expect(Object.values(sessions)).not.toContain("busy");
}

/** The canary as a process of its own; `log` gives the lines it wrote. With `isHeld` its clean-up waits for `release`. */
function startProcess(isHeld = false): { child: ChildProcess; log: () => string[]; ended: Promise<{ code: number | null; signal: string | null }> } {
  const script = fileURLToPath(new URL("release-canary-process.mjs", import.meta.url));
  const child = track(spawn(process.execPath, [script, JSON.stringify(canaryInput()), at("process.log"), ...(isHeld ? [at("release")] : [])], {
    stdio: "ignore",
    detached: true,
  }));
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const log = (): string[] => linesOf("process.log");
  return { child, log, ended };
}

function isGone(target: number): boolean {
  try {
    process.kill(target, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** The one result that the process wrote. */
function resultOf(log: string[]): CanaryRunResult {
  const results = log.filter((line) => line.startsWith("result "));
  expect(results).toHaveLength(1);
  return JSON.parse(results[0]?.slice("result ".length) ?? "") as CanaryRunResult;
}

/** Neither the API nor anything in the process group of a child of the canary is left. */
async function expectAllGone(log: string[]): Promise<void> {
  const targets = log.flatMap((line) => {
    const [name, pid] = line.split(" ");
    if (name !== "child" && name !== "api") return [];
    return [name === "api" ? Number(pid) : -Number(pid)];
  });
  expect(log.filter((line) => line.startsWith("api "))).toHaveLength(1);
  expect(log.filter((line) => line.startsWith("child ")).length).toBeGreaterThan(1);
  await vi.waitFor(() => expect(targets.filter((target) => !isGone(target))).toEqual([]), WAIT);
}

describe("the release canary against the built command line and API", () => {
  it("carries its registration, work order, start and pass through the real build", async () => {
    const { result, children, answers } = await runCanary();
    const [start, pass, ...stop] = children;
    const started = JSON.parse(start?.output ?? "") as { runId: string };
    expect(started).toMatchObject({ outcome: "started", hostName: HOST });
    // No model can be reached: the pass gives the order to the runner, is refused there and parks the run.
    expect(JSON.parse(pass?.output.split("\n")[0] ?? "")).toMatchObject({
      outcome: "completed",
      runs: [{ runId: started.runId, steps: [{ step: "dispatch", reasonCode: "runner-refused" }, {}, { outcome: "parked" }] }],
    });
    expect(children.map((child) => child.exitCode)).toEqual([0, 0, 0, 0, 0, 0]);
    // The parked run is stopped too: status, stop, pass, status.
    expect(JSON.parse(stop.at(-1)?.output ?? "")).toMatchObject({ outcome: "listed", runs: [] });
    expect(answers.map(({ call, ok }) => `${call} ${String(ok)}`)).toEqual([
      "project true",
      "work-order true",
      "probe true",
      "run true",
      "attempt true",
    ]);
    expect(answers[3]?.value).toMatchObject({ runId: started.runId, state: "parked", parked: { reason: "seat-plan-exhausted" } });
    expect(answers[4]?.value).toMatchObject({ state: "cancelled", headCommit: null, commitsSinceBase: [], costUsd: null });
    expect(result).toMatchObject({ result: "unable", reason: "seat-refused", review: "none", laneCostUsd: null, leftBehind: [] });
    expectNothingOutside();
    // The runner only asked whether something listens on the loopback port.
    const asked = readFileSync(at("stand-ins.log"), "utf8").trim().split("\n");
    expect(asked.filter((line) => !line.startsWith("nc -z 127.0.0.1 "))).toEqual([]);
  }, 180_000);

  it("carries the order through its gate and its review and writes only to the run folder, the clone and the worktrees", async () => {
    await makeLane(REVIEW_PASS, 1);
    writeInstallation();
    const before = readdirSync(root);
    const { result, children, answers } = await runCanary();
    const evidence = answers.filter(({ call }) => call === "evidence").at(-1)?.value;
    expect(evidence).toMatchObject({
      verificationReceipts: [{ procedureName: "release canary test", result: "pass" }],
      reviewReceipts: [
        { kind: "brief-check", result: "pass" },
        { kind: "code-review", result: "pass" },
      ],
    });
    expect(result).toMatchObject({ result: "pass", reason: null, review: "pass", leftBehind: [], leftovers: [] });
    expect(new Set(children.map((child) => child.exitCode))).toEqual(new Set([0]));
    // The gate ran as a job of its own, and its folder was inside the run folder, which stays with its state.
    expect(gateJobs).not.toEqual([]);
    expect(readdirSync(at("work")).map((name) => at("work", name))).toEqual([result.runFolder]);
    expect(readdirSync(path.join(result.runFolder ?? "", "state"))).not.toEqual([]);
    expectNothingOutside();
    expect(readdirSync(root).filter((name) => !before.includes(name))).toEqual(["clients.log", "pass-ended", "reviewed", "sessions.log"]);
  }, 300_000);

  it("abandons a start that the real build could not finish", async () => {
    // The probe passes, but the one command that makes a worktree fails.
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeProgram("git", 'case " $* " in *" worktree add "*) exit 1 ;; esac', `exec '${real}' "$@"`);
    const { result, children } = await runCanary();
    expect(children.map((child) => JSON.parse(child.output.split("\n")[0] ?? "") as unknown)).toMatchObject([
      { outcome: "incomplete", step: "worktree" },
      { outcome: "abandoned", capacity: "released" },
      { outcome: "listed", runs: [] },
    ]);
    expect(children.map((child) => child.exitCode)).toEqual([1, 0, 0]);
    expect(result).toMatchObject({ result: "fail", reason: "start-refused", leftBehind: [] });
  }, 180_000);

  it("interrupts the fix session that a pass started, before it answers", async () => {
    await makeLane(REVIEW_FAIL, 1, true);
    writeInstallation();
    const { result, children } = await runCanary();
    expect(result).toMatchObject({ result: "fail", reason: "review-failed", review: "fail", leftBehind: [] });
    // One pass went from the gate over the failed review to the second session of the lane, the one of the fix round.
    // These are all the eight steps that a pass has.
    expect(readFileSync(at("sessions.log"), "utf8").trim().split("\n")).toHaveLength(2);
    await expectNoSession();
    expect(JSON.parse(children.at(-1)?.output ?? "")).toMatchObject({ outcome: "listed", runs: [] });
  }, 300_000);

  it("ends its children, its API and its session on SIGTERM, and a second signal does not cut that short", async () => {
    await makeLane(REVIEW_PASS, 0);
    writeInstallation();
    const { child, log, ended } = startProcess(true);
    // The lane works and the canary waits for the next pass.
    await vi.waitFor(() => expect(log()).toContain("waiting"), WAIT);
    expect(Object.values((await serverState()).sessions)).toContain("busy");
    child.kill("SIGTERM");
    await vi.waitFor(() => expect(log()).toContain("cleaning"), WAIT);
    child.kill("SIGTERM");
    child.kill("SIGINT");
    writeFileSync(at("release"), "");
    // The code is the one of the first signal.
    expect(await ended).toEqual({ code: 143, signal: null });
    expect(resultOf(log())).toMatchObject({ result: "unable", reason: "interrupted", leftBehind: [], signalExitCode: 143 });
    await expectNoSession();
    await expectAllGone(log());
  }, 300_000);

  it("gives a result that names the run when a signal ends it and its stop cannot be confirmed", async () => {
    const server = await makeLane(REVIEW_PASS, 0);
    writeInstallation();
    const { child, log, ended } = startProcess();
    await vi.waitFor(() => expect(log()).toContain("waiting"), WAIT);
    // Without its server nobody can say whether the session of the lane has ended.
    const closed = once(server, "close");
    server.kill("SIGKILL");
    await closed;
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 143, signal: null });
    const result = resultOf(log());
    expect(result).toMatchObject({ result: "unable", reason: "interrupted", signalExitCode: 143 });
    expect(result.leftBehind).toEqual([expect.stringMatching(/^run:run-[0-9A-Z]+$/)]);
    expect(existsSync(path.join(result.runFolder ?? "", "state"))).toBe(true);
    await expectAllGone(log());
  }, 300_000);

  it.each([
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const)("ends a start that hangs, with its process group, on %s and exits with %i", async (name, code) => {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const hangs = `*" worktree add "*) echo hangs >> '${at("git.log")}'; exec sleep 600 ;;`;
    writeProgram("git", `case " $* " in ${hangs} esac`, `exec '${real}' "$@"`);
    const { child, log, ended } = startProcess();
    await vi.waitFor(() => expect(existsSync(at("git.log"))).toBe(true), WAIT);
    child.kill(name);
    expect(await ended).toEqual({ code, signal: null });
    expect(resultOf(log())).toMatchObject({ result: "unable", reason: "interrupted", leftBehind: [], signalExitCode: code });
    // The start did not end by a limit of its own, and its end was seen before the state folder was asked.
    const [first = "", next = ""] = log().filter((line) => line.startsWith("child "));
    const end = log().indexOf(`${first.replace("child", "ended")} SIGKILL`);
    expect(end).toBeGreaterThan(-1);
    expect(end).toBeLessThan(log().indexOf(next));
    await expectAllGone(log());
  }, 300_000);

  it("prints its result on SIGTERM, then exits with 143 and stores nothing", async () => {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // The start that hangs notes its own process, so that the clean-up finds it when this test fails.
    const hangs = `*" worktree add "*) echo "child $PPID" >> '${at("process.log")}'; echo hangs >> '${at("git.log")}'; exec sleep 600 ;;`;
    writeProgram("git", `case " $* " in ${hangs} esac`, `exec '${real}' "$@"`);
    const { build, sha, configFile, installationFile, workDir, env } = canaryInput();
    const options = ["--build", build, "--sha", sha, "--config", configFile, "--installation", installationFile, "--work-dir", workDir];
    const child = track(
      spawn(process.execPath, [path.join(BUILD, "apps/cli/dist/bin.js"), "release", "canary", ...options], {
        env: { ...env, FLEET_INSTALLATION_FILE: installationFile },
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      }),
    );
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => void (output += chunk));
    const ended = once(child, "close");
    await vi.waitFor(() => expect(existsSync(at("git.log"))).toBe(true), WAIT);
    child.kill("SIGTERM");

    expect(await ended).toEqual([143, null]);
    expect(output).toMatch(/^[^\n]+\n$/);
    const document = JSON.parse(output) as { runFolder: string };
    const cut = { outcome: "unavailable", result: "unable", reason: "interrupted", signalExitCode: 143, leftBehind: [] };
    expect(document).toMatchObject({ ...cut, sha, stored: false, unables: 0, reused: false, tokensKept: [] });
    // Only the run folder is there: no stored result, and no part of one.
    expect(readdirSync(workDir).map((name) => path.join(workDir, name))).toEqual([document.runFolder]);
    const lines = processesOf();
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["canary", "api"]);
    expect(lines[0]?.split(" ")[2]).toBe(String(child.pid));
    expect(isGone(Number(lines[1]?.split(" ")[2]))).toBe(true);
    expect(groupsLeft()).toEqual([]);
  }, 300_000);
});
