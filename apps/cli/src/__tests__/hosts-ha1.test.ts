/**
 * `hosts add` and `hosts edit` with `--runner`, `--agy-mode` and `--move-lane-runner`, on a real installation
 * file in a temp directory with the host probe executor faked.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { DoctorCommandRunResult, HostProbeExecutor } from "@fleet/onboarding";
import { parseInstallation } from "@fleet/installation";

import { runCli, type CliIo } from "../index.js";

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "fleet-hosts-ha1-"));
  createdDirs.push(directory);
  return directory;
}

function mockIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    stdout,
    stderr,
  };
}

function writeJsonFile(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Read the installation file back through the real loader. */
function readInstallationFile(file: string): Record<string, unknown> {
  const result = parseInstallation(JSON.parse(readFileSync(file, "utf8")));
  if (!result.ok) {
    throw new Error(
      `fixture failed to reload: ${JSON.stringify(result.errors)}`,
    );
  }
  return result.installation as unknown as Record<string, unknown>;
}

interface FakeExecutorBehaviour {
  /** Probes whose argv this predicate accepts report a non-zero exit. */
  readonly failWhen?: (argv: readonly string[]) => boolean;
  /** Runs before the first probe answer; used to race the installation file. */
  readonly onFirstRun?: () => void;
}

/**
 * The faked probe executor: every argv is recorded, `mktemp` answers with a
 * path inside the worktree root it was given (so the engine removes exactly
 * that one path), and everything else succeeds.
 */
function fakeExecutor(behaviour: FakeExecutorBehaviour = {}): {
  executor: HostProbeExecutor;
  calls: string[][];
} {
  const calls: string[][] = [];
  let ranOnce = false;
  return {
    calls,
    executor: {
      async run(argv): Promise<DoctorCommandRunResult> {
        calls.push([...argv]);
        if (!ranOnce) {
          ranOnce = true;
          behaviour.onFirstRun?.();
        }
        if (behaviour.failWhen?.(argv) === true) {
          return {
            exitCode: 255,
            signal: null,
            stdout: "",
            stderr: "probe failure",
          };
        }
        const template = argv
          .join(" ")
          .match(/[^\s']*\.fleet-probe\.XXXXXX/)?.[0];
        if (template !== undefined) {
          return {
            exitCode: 0,
            signal: null,
            stdout: template.replace("XXXXXX", "probe1"),
            stderr: "",
          };
        }
        return { exitCode: 0, signal: null, stdout: "tool 1.0.0", stderr: "" };
      },
    },
  };
}

/** One hosts invocation against a real file; the probe executor is always faked. */
async function runHosts(
  argv: readonly string[],
  installationFile: string,
  behaviour: FakeExecutorBehaviour = {},
  confirm?: (question: string) => Promise<boolean>,
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  calls: string[][];
}> {
  const { io, stdout, stderr } = mockIo();
  const { executor, calls } = fakeExecutor(behaviour);
  const code = await runCli(["hosts", ...argv], io, undefined, undefined, {
    installationFile,
    probeExecutor: executor,
    ...(confirm !== undefined ? { confirm } : {}),
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), calls };
}

const ORCHESTRATOR_AND_LANES = ["orchestrator", "lane-runner"];

type Hosts = Record<string, { roles: string[]; runner?: Record<string, unknown> }>;

function fixture(hosts: (root: string) => Record<string, unknown>): { root: string; file: string } {
  const root = makeTempDir();
  const file = path.join(root, "installation.json");
  writeJsonFile(file, { schemaVersion: 2, forge: { mode: "none" }, hosts: hosts(root) });
  return { root, file };
}

function opencodeHost(root: string, name: string, roles: readonly string[]): unknown {
  return {
    transport: "local",
    worktreeRoot: `${root}/${name}`,
    roles,
    runner: { kind: "opencode", port: 4166 },
  };
}

const solstice = (root: string) => ({ solstice: opencodeHost(root, "solstice", ORCHESTRATOR_AND_LANES) });

function addAgy(root: string, ...extra: string[]): string[] {
  return ["add", "agy-lanes", "--runner", "agy", "--port", "46100", "--worktree-root", `${root}/agy`, "--yes", ...extra];
}

const hostsIn = (file: string): Hosts => readInstallationFile(file).hosts as Hosts;

const agyEntry = (root: string, runner: Record<string, unknown> = {}) => ({
  mac: { transport: "local", worktreeRoot: `${root}/mac`, roles: ["orchestrator"] },
  "agy-lanes": {
    transport: "local",
    worktreeRoot: `${root}/agy`,
    roles: ["lane-runner"],
    runner: {
      kind: "agy",
      agyMode: "edit-only",
      port: 46100,
      capabilities: {
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        filesystemScope: "scoped-worktree",
      },
      ...runner,
    },
  },
});

describe("hosts add and edit: agy runner", () => {
  it("drafts an edit-only agy runner with no acknowledgement", async () => {
    const { root, file } = fixture(solstice);
    const result = await runHosts(addAgy(root, "--agy-mode", "edit-only"), file);
    expect(result.code).toBe(0);
    expect(hostsIn(file)["agy-lanes"].runner).toEqual({ kind: "agy", agyMode: "edit-only", port: 46100 });
  });

  it("leaves full to the loader, which refuses it without the acknowledgement and the floor", async () => {
    const { root, file } = fixture(solstice);
    const before = readFileSync(file, "utf8");
    const result = await runHosts(addAgy(root, "--agy-mode", "full"), file);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("full requires the declared isolation floor");
    expect(result.stderr).toContain("full requires an acknowledgement of the current security text");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps the kind and mode of an existing host when the flags are left out", async () => {
    const { file } = fixture((root) => agyEntry(root));
    const result = await runHosts(["edit", "agy-lanes", "--port", "46110", "--yes"], file);
    expect(result.code).toBe(0);
    const runner = hostsIn(file)["agy-lanes"].runner;
    expect(runner).toMatchObject({ kind: "agy", agyMode: "edit-only", port: 46110 });
    expect(runner).not.toHaveProperty("agyAcknowledgement");
  });

  it("does not carry an acknowledgement over to a changed mode", async () => {
    const { file } = fixture((root) =>
      agyEntry(root, {
        agyMode: "full",
        agyAcknowledgement: { textVersion: "2026-10-16.1", acceptedAt: "2026-10-16T00:00:00Z" },
      }),
    );
    const result = await runHosts(["edit", "agy-lanes", "--agy-mode", "edit-only", "--yes"], file);
    expect(result.code).toBe(0);
    expect(hostsIn(file)["agy-lanes"].runner).not.toHaveProperty("agyAcknowledgement");
  });

  for (const [from, to, flags] of [
    ["opencode", "agy", ["--runner", "agy", "--agy-mode", "edit-only"]],
    ["agy", "opencode", ["--runner", "opencode"]],
  ] as const) {
    it(`keeps rank and availability when the runner changes from ${from} to ${to}`, async () => {
      const declared = { rank: 7, availability: "draining" };
      const { file } = fixture((root) =>
        agyEntry(root, from === "agy" ? declared : { kind: "opencode", agyMode: undefined, ...declared }),
      );
      const result = await runHosts(["edit", "agy-lanes", ...flags, "--yes"], file);
      expect(result.code, result.stderr).toBe(0);
      expect(hostsIn(file)["agy-lanes"].runner).toMatchObject({ kind: to, ...declared });
    });
  }

  it("answers usage errors without writing", async () => {
    const { root, file } = fixture(solstice);
    const before = readFileSync(file, "utf8");
    const worktree = `${root}/new`;
    const cases: readonly (readonly [string[], string])[] = [
      [["edit", "solstice", "--agy-mode", "full"], "--agy-mode applies only to an agy runner"],
      [["add", "x", "--runner", "agy", "--port", "46100", "--worktree-root", worktree], "--runner agy requires --agy-mode edit-only|full"],
      [["add", "x", "--runner", "opencode", "--worktree-root", worktree], "--port"],
      [["add", "x", "--agy-mode", "full", "--worktree-root", worktree], "--port"],
      [["edit", "solstice", "--runner", "other"], "Usage:"],
      [["edit", "solstice", "--agy-mode", "other"], "Usage:"],
      [["edit", "solstice", "--move-lane-runner=yes"], "--move-lane-runner takes no value"],
      [["add", "x", "--from-descriptor", `${root}/d.json`, "--runner", "agy"], "cannot be combined"],
      [["add", "x", "--from-descriptor", `${root}/d.json`, "--agy-mode", "full"], "cannot be combined"],
    ];
    for (const [argv, message] of cases) {
      const result = await runHosts([...argv, "--yes"], file);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr, argv.join(" ")).toContain(message);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("refuses an agy tool in a descriptor and names the flags", async () => {
    const { root, file } = fixture(solstice);
    const before = readFileSync(file, "utf8");
    const descriptor = path.join(root, "descriptor.json");
    writeJsonFile(descriptor, { port: 4166, worktreeRoot: `${root}/d`, tools: [{ name: "agy", version: "1.2.3" }] });
    const result = await runHosts(["add", "x", "--from-descriptor", descriptor, "--yes"], file);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pass --runner agy and --agy-mode");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("hosts add and edit: the lane-runner role", () => {
  it("leaves other hosts' roles without --move-lane-runner", async () => {
    const { root, file } = fixture(solstice);
    const result = await runHosts(addAgy(root, "--agy-mode", "edit-only"), file);
    expect(result.code).toBe(0);
    expect(hostsIn(file).solstice.roles).toEqual(ORCHESTRATOR_AND_LANES);
    expect(result.stdout).not.toContain("the lane-runner role moved");
  });

  it("moves the role with --move-lane-runner and drops the donor's alias for it", async () => {
    const { root, file } = fixture((dir) => ({
      mac: { transport: "local", worktreeRoot: `${dir}/mac`, roles: ["orchestrator"] },
      lanehost: {
        transport: "ssh",
        sshAlias: "m",
        roleAliases: { "lane-runner": "m-lanes" },
        worktreeRoot: `${dir}/lanehost`,
        roles: ["lane-runner", "verifier"],
        runner: { kind: "opencode", port: 4166 },
      },
    }));
    const result = await runHosts(addAgy(root, "--agy-mode", "edit-only", "--move-lane-runner"), file);
    expect(result.code, result.stderr).toBe(0);
    const hosts = hostsIn(file);
    expect(hosts.lanehost.roles).toEqual(["verifier"]);
    expect(hosts.lanehost).not.toHaveProperty("roleAliases");
    expect(hosts["agy-lanes"].roles).toEqual(["lane-runner"]);
    expect(result.stdout).toContain("the lane-runner role moved from lanehost");
  });

  it("moves the role off the orchestrator host", async () => {
    const { root, file } = fixture(solstice);
    const result = await runHosts(addAgy(root, "--agy-mode", "edit-only", "--move-lane-runner"), file);
    expect(result.code, result.stderr).toBe(0);
    expect(hostsIn(file).solstice.roles).toEqual(["orchestrator"]);
    expect(result.stdout).toContain("the lane-runner role moved from solstice");
  });

  it("refuses a move that would leave a host with no role", async () => {
    const { root, file } = fixture((dir) => ({
      mac: { transport: "local", worktreeRoot: `${dir}/mac`, roles: ["orchestrator"] },
      lanehost: opencodeHost(dir, "lanehost", ["lane-runner"]),
    }));
    const before = readFileSync(file, "utf8");
    const result = await runHosts(addAgy(root, "--agy-mode", "edit-only", "--move-lane-runner"), file);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("lanehost");
    expect(result.stderr).toContain("no role");
    expect(result.stderr).toContain("nothing was written");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("names the flags in the help", async () => {
    const { file } = fixture(solstice);
    const result = await runHosts(["--help"], file);
    expect(result.code).toBe(0);
    for (const flag of ["--runner", "--agy-mode", "--move-lane-runner"]) {
      expect(result.stdout).toContain(flag);
    }
    expect(result.stdout).not.toContain("exactly one host runs lanes");
  });
});
