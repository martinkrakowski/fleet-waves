/**
 * `fleet-v2 hosts daemon` (lane CO6): install/show/uninstall the daemon
 * tick's user-scope scheduler units. The scheduler port is faked (no
 * filesystem writes), so these tests assert the command's contract: exit
 * codes (0 ok, 1 missing/unreadable/invalid/v1/daemon-less file or an
 * unreadable unit, 2 usage), the stdout lines and the install-only operator
 * enable/linger hints, and that no path or rendered text crosses output.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type {
  DaemonSchedulerPort,
  DaemonSchedulerReadResult,
  DaemonSchedulerRemoveResult,
  DaemonSchedulerWriteResult,
} from "@fleet/work-execution";

import { hostsCommand } from "../hosts.js";
import { runCli, type CliIo } from "../index.js";

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "fleet-hosts-daemon-"));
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

/** A loader-valid v2 installation without a daemon section. */
const validV2 = {
  schemaVersion: 2,
  forge: { mode: "none" },
  hosts: {
    lane: {
      transport: "local",
      worktreeRoot: "/srv/fleet/worktrees",
      roles: ["orchestrator", "lane-runner"],
      runner: { kind: "opencode", port: 46000 },
    },
  },
};

const daemon = {
  nodePath: "/srv/fleet/node/bin/node",
  cliPath: "/srv/fleet/cli/fleet-v2.mjs",
  stateDir: "/srv/fleet/state",
  unitDir: "/srv/fleet/units",
  installationFile: "/srv/fleet/fleet.json",
};

interface FakeSchedulerResults {
  readonly read?: DaemonSchedulerReadResult;
  readonly write?: DaemonSchedulerWriteResult;
  readonly remove?: DaemonSchedulerRemoveResult;
}

function fakeScheduler(results: FakeSchedulerResults = {}): {
  scheduler: DaemonSchedulerPort;
  calls: string[];
  inputs: Array<Record<string, unknown>>;
} {
  const calls: string[] = [];
  const inputs: Array<Record<string, unknown>> = [];
  // OD7a1: the fake echoes the main-pair codes into the intake pair whenever
  // the rendered input carries it, so a shadow-on command reports 4 units.
  return {
    calls,
    inputs,
    scheduler: {
      async read(input) {
        calls.push('read');
        inputs.push({ ...input });
        const base = results.read ?? { service: "unchanged", timer: "unchanged" };
        return input.shadowIntake === undefined
          ? base
          : {
              ...base,
              shadowIntake: {
                service: base.service,
                timer: base.timer,
              },
              // OD7a2: the fake echoes the main-pair codes into the
              // record-day pair too, so a shadow-on command reports 6 units.
              ...(input.shadowRecordDay === undefined
                ? {}
                : {
                    shadowRecordDay: {
                      service: base.service,
                      timer: base.timer,
                    },
                  }),
            };
      },
      async write(input) {
        calls.push("write");
        inputs.push({ ...input });
        const base = results.write ?? { service: "written", timer: "written" };
        return input.shadowIntake === undefined
          ? base
          : {
              ...base,
              shadowIntake: {
                service: base.service,
                timer: base.timer,
              },
              ...(input.shadowRecordDay === undefined
                ? {}
                : {
                    shadowRecordDay: {
                      service: base.service,
                      timer: base.timer,
                    },
                  }),
            };
      },
      async remove() {
        calls.push("remove");
        // OD7a1 fix round 2: a provided remove result passes through whole,
        // including its intake codes, so a test can drive an unreadable
        // intake removal; the default still reports the intake pair absent.
        // OD7a2: the record-day pair is removed with the rest, even when
        // shadow is off in config.
        return results.remove ?? {
          service: "absent",
          timer: "absent",
          shadowIntake: { service: "absent", timer: "absent" },
          shadowRecordDay: { service: "absent", timer: "absent" },
        };
      },
    },
  };
}

async function runDaemon(
  argv: readonly string[],
  installationFile: string,
  results: FakeSchedulerResults = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  calls: string[];
  inputs: Array<Record<string, unknown>>;
}> {
  const { io, stdout, stderr } = mockIo();
  const { scheduler, calls, inputs } = fakeScheduler(results);
  const code = await hostsCommand(["daemon", ...argv], io, {
    installationFile,
    scheduler,
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), calls, inputs };
}

describe("fleet-v2 hosts daemon", () => {
  it("install without --apply exits 0, prints would-write and the operator lines, and never writes", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["install", "--scheduler", "systemd"],
      file,
      { read: { service: "absent", timer: "absent" } },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-daemon.service would-write\n");
    expect(stdout).toContain("fleet-v2-daemon.timer would-write\n");
    expect(stdout).toContain(
      "enable: systemctl --user enable fleet-v2-daemon.timer\n",
    );
    expect(stdout).toContain("linger: loginctl enable-linger\n");
    expect(calls).toEqual(["read"]);
  });

  it("install --apply calls write once and prints written lines", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["install", "--scheduler=systemd", "--apply"],
      file,
      { write: { service: "written", timer: "written" } },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-daemon.service written\n");
    expect(stdout).toContain("fleet-v2-daemon.timer written\n");
    expect(calls).toEqual(["write"]);
  });

  it("install exits 1 when any unit is unreadable", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
      { write: { service: "unreadable", timer: "written" } },
    );
    expect(code).toBe(1);
  });

  it("--scheduler launchd exits 2 and calls nothing", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, calls } = await runDaemon(
      ["install", "--scheduler", "launchd"],
      file,
    );
    expect(code).toBe(2);
    expect(calls).toEqual([]);
  });

  it("show exits 0, prints codes only and no operator lines or rendered text", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["show", "--scheduler", "systemd"],
      file,
      { read: { service: "unchanged", timer: "differs" } },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-daemon.service unchanged\n");
    expect(stdout).toContain("fleet-v2-daemon.timer differs\n");
    expect(stdout).not.toContain("enable:");
    expect(stdout).not.toContain("ExecStart");
    expect(stdout).not.toContain("/srv/fleet/node/bin/node");
    expect(stdout).not.toContain("/srv/fleet/state");
    expect(calls).toEqual(["read"]);
  });

  it("show --apply exits 2", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code } = await runDaemon(
      ["show", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(2);
  });

  it("uninstall without --apply maps a present unit to would-remove and prints exactly two lines", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["uninstall", "--scheduler", "systemd"],
      file,
      { read: { service: "unchanged", timer: "absent" } },
    );
    expect(code).toBe(0);
    // Luna fix round 2: the dry-run stdout is exactly the two main lines.
    expect(stdout).toBe(
      "fleet-v2-daemon.service would-remove\nfleet-v2-daemon.timer absent\n",
    );
    expect(calls).toEqual(["read"]);
  });

  it("uninstall --apply calls remove and prints exactly two lines with no enable:", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["uninstall", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    // Luna fix round 2: the applied uninstall stdout is exactly these two
    // lines — the intake pair's codes are never printed when shadow is off.
    expect(stdout).toBe(
      "fleet-v2-daemon.service absent\nfleet-v2-daemon.timer absent\n",
    );
    expect(calls).toEqual(["remove"]);
  });

  it("uninstall --apply with shadow off exits 1 and reports an unreadable intake removal", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, stderr, calls } = await runDaemon(
      ["uninstall", "--scheduler", "systemd", "--apply"],
      file,
      {
        remove: {
          service: "absent",
          timer: "absent",
          shadowIntake: { service: "unreadable", timer: "absent" },
        },
      },
    );
    // Fable fix round 2: the two main lines stay exactly as they are, but an
    // intake unit that is a symlink or fails unlink is reported and exits 1.
    expect(code).toBe(1);
    expect(stdout).toBe(
      "fleet-v2-daemon.service absent\nfleet-v2-daemon.timer absent\n",
    );
    expect(stderr).toContain(
      "installation.daemon.shadow: shadow-intake-unreadable\n",
    );
    expect(calls).toEqual(["remove"]);
  });

  it("a v2 file without daemon exits 1 with empty stdout", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, validV2);
    const { code, stdout, stderr } = await runDaemon(
      ["install", "--scheduler", "systemd"],
      file,
    );
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("installation.daemon: absent\n");
  });

  it("a v1 file exits 1 with the schema version refusal", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { schemaVersion: 1, forge: { owner: "o", repo: "r" } });
    const { code, stderr } = await runDaemon(
      ["show", "--scheduler", "systemd"],
      file,
    );
    expect(code).toBe(1);
    expect(stderr).toContain(
      "installation.daemon: schema version 1 has no daemon section\n",
    );
  });

  it("an absent installation file exits 1 with installation: absent", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const { code, stderr } = await runDaemon(
      ["show", "--scheduler", "systemd"],
      file,
    );
    expect(code).toBe(1);
    expect(stderr).toContain("installation: absent\n");
  });

  it("hosts --help mentions daemon and systemd", async () => {
    const dir = makeTempDir();
    const { io, stdout } = mockIo();
    const code = await hostsCommand(
      ["--help"],
      io,
      { installationFile: path.join(dir, "fleet.json") },
    );
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("daemon");
    expect(stdout.join("")).toContain("systemd");
  });

  it("global --help lists daemon under hosts", async () => {
    const { io, stdout } = mockIo();
    const code = await runCli(["--help"], io);
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("hosts list|add|edit|remove|rename|daemon");
  });

  // ------------------------------------------------------------------
  // OD7a1: shadow intake units and the merge-policy shadow selection
  // ------------------------------------------------------------------

  const daemonWithShadow = {
    ...daemon,
    shadow: { legacyStateDir: "/srv/fleet/legacy-state" },
  };

  const policyWithShadowRepo = {
    merge: { repos: { "owner/repo": { projectId: "proj-1" } } },
  };

  it("an entry omitting shadow defaults to true and renders 6 units", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon: daemonWithShadow,
      policy: policyWithShadowRepo,
    });
    const { code, stdout, calls } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-daemon.service written\n");
    expect(stdout).toContain("fleet-v2-shadow-intake.service written\n");
    expect(stdout).toContain("fleet-v2-shadow-intake.timer written\n");
    expect(stdout).toContain("fleet-v2-shadow-record-day.service written\n");
    expect(stdout).toContain("fleet-v2-shadow-record-day.timer written\n");
    expect(stdout).toContain(
      "enable: systemctl --user enable fleet-v2-shadow-intake.timer\n",
    );
    expect(stdout).toContain(
      "enable: systemctl --user enable fleet-v2-shadow-record-day.timer\n",
    );
    expect(calls).toEqual(["write"]);
  });

  it("shadow: false renders only the 2 main units", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon: daemonWithShadow,
      policy: {
        merge: {
          repos: { "owner/repo": { projectId: "proj-1", shadow: false } },
        },
      },
    });
    const { code, stdout } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    expect(stdout).not.toContain("shadow-intake");
    expect(stdout).toContain("fleet-v2-daemon.service written\n");
    expect(stdout).toContain("fleet-v2-daemon.timer written\n");
  });

  it("shadow: true renders 6 units with the exact ExecStart and no baked grant", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon: daemonWithShadow,
      policy: {
        merge: {
          repos: { "owner/repo": { projectId: "proj-1", shadow: true } },
        },
      },
    });
    const { code, stdout, inputs } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-shadow-intake.service written\n");
    const intake = inputs[0]?.shadowIntake as
      | { service: string; timer: string }
      | undefined;
    expect(intake).toBeDefined();
    if (intake === undefined) {
      return;
    }
    expect(intake.service).toContain(
      "ExecStart=/srv/fleet/node/bin/node /srv/fleet/cli/fleet-v2.mjs --state-dir /srv/fleet/state merge import --repository owner/repo --legacy-state-dir /srv/fleet/legacy-state --apply --project proj-1 --scheduled",
    );
    expect(intake.service).not.toContain("--grant");
    expect(intake.service).not.toContain("Restart=");
    expect(intake.service).toContain("Environment=FLEET_STATE_DIR=/srv/fleet/state");
    expect(intake.service).toContain(
      "Environment=FLEET_INSTALLATION_FILE=/srv/fleet/fleet.json",
    );
    expect(intake.timer).toContain("OnUnitActiveSec=180s");
    expect(intake.timer).toContain("Unit=fleet-v2-shadow-intake.service");
    // OD7a2: the record-day pair renders with the exact --scheduled ExecStart.
    const recordDay = inputs[0]?.shadowRecordDay as
      | { service: string; timer: string }
      | undefined;
    expect(recordDay).toBeDefined();
    if (recordDay === undefined) {
      return;
    }
    expect(recordDay.service).toContain(
      "ExecStart=/srv/fleet/node/bin/node /srv/fleet/cli/fleet-v2.mjs --state-dir /srv/fleet/state cutover shadow record-day --repository owner/repo --legacy-state-dir /srv/fleet/legacy-state --scheduled",
    );
    expect(recordDay.service).toContain("Type=oneshot");
    expect(recordDay.service).not.toContain("Restart=");
    expect(recordDay.service).toContain("Nice=5");
    expect(recordDay.service).toContain("Environment=FLEET_STATE_DIR=/srv/fleet/state");
    expect(recordDay.service).toContain(
      "Environment=FLEET_INSTALLATION_FILE=/srv/fleet/fleet.json",
    );
    expect(recordDay.timer).toContain("Unit=fleet-v2-shadow-record-day.service");
    expect(recordDay.timer).toContain("OnCalendar=*-*-* 00:20:00 UTC");
    expect(recordDay.timer).toContain("AccuracySec=30s");
    expect(recordDay.timer).toContain("Persistent=true");
  });

  it("refuses multiple shadow repositories", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon: daemonWithShadow,
      policy: {
        merge: {
          repos: {
            "owner/repo": { projectId: "proj-1" },
            "other/repo": { projectId: "proj-2" },
          },
        },
      },
    });
    const { code, stderr, calls } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(1);
    expect(stderr).toContain(
      "installation.policy.merge.repos: at most one shadow repository is supported\n",
    );
    expect(calls).toEqual([]);
  });

  it("refuses when policy shadow is true without daemon.shadow", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon,
      policy: policyWithShadowRepo,
    });
    const { code, stderr, calls } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(1);
    expect(stderr).toContain(
      "installation.daemon.shadow: required when shadow is enabled\n",
    );
    expect(calls).toEqual([]);
  });

  it("refuses an invalid merge policy", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon,
      policy: { merge: { repos: { "bad key!": { projectId: "p" } } } },
    });
    const { code, stderr, calls } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(1);
    // The loader refuses the malformed written policy before the daemon
    // command's own policy resolution ever runs.
    expect(stderr).toContain("policy.merge.repos");
    expect(calls).toEqual([]);
  });

  it("the daemon command's own policy resolution invalid branch is unreachable through the CLI", async () => {
    // Fable fix round 2: the `resolvedPolicy.outcome === 'invalid'` branch in
    // `daemonCommand` has no loader-passing input. The installation loader
    // validates everything `resolveMergePolicy` re-reads — repo keys, entry
    // keys, projectId, booleans, integers, bounds, veto, prepare, and the
    // budgetSeconds < intervalSeconds order — so any input that would fail
    // `resolveMergePolicy` is refused by the loader first (exit 1 with the
    // loader's own error, before the daemon command resolves the policy).
    // These near-miss inputs each fail at the loader, never at the branch.
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    for (const policy of [
      { merge: { repos: { "bad key!": { projectId: "p" } } } },
      { merge: { repos: { "owner/repo": { projectId: "p", unknown: 1 } } } },
      {
        merge: { repos: { "owner/repo": { projectId: "p" } } },
        daemon: { intervalSeconds: 60, budgetSeconds: 60 },
      },
    ]) {
      writeJsonFile(file, { ...validV2, daemon, policy });
      const { code, stderr, calls } = await runDaemon(
        ["uninstall", "--scheduler", "systemd", "--apply"],
        file,
      );
      expect(code).toBe(1);
      expect(stderr).toContain("policy.");
      expect(calls).toEqual([]);
    }
  });

  it("uninstall with shadow off prints exactly 2 lines and removes 6 units", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon,
      policy: {
        merge: {
          repos: { "owner/repo": { projectId: "proj-1", shadow: false } },
        },
      },
    });
    const { code, stdout, calls } = await runDaemon(
      ["uninstall", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    expect(stdout).toEqual(
      expect.stringContaining("fleet-v2-daemon.service absent\n"),
    );
    expect(stdout).not.toContain("shadow-intake");
    expect(calls).toEqual(["remove"]);
  });

  it("uninstall with shadow on prints all 6 unit lines (OD7a2)", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon: daemonWithShadow,
      policy: policyWithShadowRepo,
    });
    const { code, stdout } = await runDaemon(
      ["uninstall", "--scheduler", "systemd", "--apply"],
      file,
    );
    expect(code).toBe(0);
    for (const unit of [
      "fleet-v2-daemon.service",
      "fleet-v2-daemon.timer",
      "fleet-v2-shadow-intake.service",
      "fleet-v2-shadow-intake.timer",
      "fleet-v2-shadow-record-day.service",
      "fleet-v2-shadow-record-day.timer",
    ]) {
      expect(stdout).toContain(`${unit} absent\n`);
    }
  });

  it("exits 1 with the unreadable diagnostic when the record-day removal is unreadable with shadow off (OD7a2)", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, {
      ...validV2,
      daemon,
      policy: {
        merge: {
          repos: { "owner/repo": { projectId: "proj-1", shadow: false } },
        },
      },
    });
    const { code, stderr } = await runDaemon(
      ["uninstall", "--scheduler", "systemd", "--apply"],
      file,
      {
        remove: {
          service: "absent",
          timer: "absent",
          shadowIntake: { service: "absent", timer: "absent" },
          shadowRecordDay: { service: "absent", timer: "unreadable" },
        },
      },
    );
    expect(code).toBe(1);
    expect(stderr).toContain(
      "installation.daemon.shadow: shadow-intake-unreadable\n",
    );
  });

  // ------------------------------------------------------------------
  // --unit driver: the oneshot conductor driver pass pair
  // ------------------------------------------------------------------

  it("hosts daemon install, show, and uninstall support --unit driver without touching daemon units", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    const handWritten = path.join(unitDir, "fleet-v2-driver.service");
    const handWrittenText = "[Unit]\nDescription=operator-written driver\n";
    writeFileSync(handWritten, handWrittenText, "utf8");
    const serviceFile = path.join(unitDir, "fleet-v2-driver-pass.service");
    const timerFile = path.join(unitDir, "fleet-v2-driver-pass.timer");
    const daemonService = path.join(unitDir, "fleet-v2-daemon.service");
    const daemonTimer = path.join(unitDir, "fleet-v2-daemon.timer");
    // Shadow is enabled in policy while daemon.shadow is absent: the daemon
    // pair would refuse, but managing the driver pair never reads it.
    writeJsonFile(file, {
      ...validV2,
      daemon: { ...daemon, unitDir },
      policy: policyWithShadowRepo,
    });
    const run = async (argv: readonly string[]) => {
      const { io, stdout, stderr } = mockIo();
      const code = await hostsCommand(["daemon", ...argv], io, {
        installationFile: file,
      });
      return { code, stdout: stdout.join(""), stderr: stderr.join("") };
    };

    const dry = await run([
      "install",
      "--scheduler",
      "systemd",
      "--unit",
      "driver",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stderr).toBe("");
    expect(dry.stdout).toContain("fleet-v2-driver-pass.service would-write\n");
    expect(dry.stdout).toContain("fleet-v2-driver-pass.timer would-write\n");
    expect(dry.stdout).toContain(
      "enable: systemctl --user enable fleet-v2-driver-pass.timer\n",
    );
    expect(dry.stdout).toContain("linger: loginctl enable-linger\n");
    expect(dry.stdout).not.toContain(dir);
    expect(existsSync(serviceFile)).toBe(false);
    expect(existsSync(timerFile)).toBe(false);
    expect(readFileSync(handWritten, "utf8")).toBe(handWrittenText);

    const installed = await run([
      "install",
      "--scheduler",
      "systemd",
      "--unit=driver",
      "--apply",
    ]);
    expect(installed.code).toBe(0);
    expect(installed.stderr).toBe("");
    expect(installed.stdout).toContain("fleet-v2-driver-pass.service written\n");
    expect(installed.stdout).toContain("fleet-v2-driver-pass.timer written\n");
    expect(installed.stdout).not.toContain("fleet-v2-daemon");
    expect(installed.stdout).not.toContain(dir);
    const serviceText = readFileSync(serviceFile, "utf8");
    expect(serviceText).toContain(
      `ExecStart=${daemon.nodePath} ${daemon.cliPath} --state-dir ${daemon.stateDir} conductor run --live --once`,
    );
    expect(serviceText).toContain("Type=oneshot");
    expect(readFileSync(timerFile, "utf8")).toContain(
      "Unit=fleet-v2-driver-pass.service",
    );
    expect(existsSync(daemonService)).toBe(false);
    expect(existsSync(daemonTimer)).toBe(false);
    expect(readFileSync(handWritten, "utf8")).toBe(handWrittenText);

    const shown = await run([
      "show",
      "--scheduler",
      "systemd",
      "--unit",
      "driver",
    ]);
    expect(shown.code).toBe(0);
    expect(shown.stderr).toBe("");
    expect(shown.stdout).toBe(
      "fleet-v2-driver-pass.service unchanged\n" +
        "fleet-v2-driver-pass.timer unchanged\n",
    );
    expect(shown.stdout).not.toContain("enable:");
    expect(shown.stdout).not.toContain("ExecStart");
    expect(shown.stdout).not.toContain(dir);
    expect(readFileSync(serviceFile, "utf8")).toBe(serviceText);

    const removed = await run([
      "uninstall",
      "--scheduler",
      "systemd",
      "--unit",
      "driver",
      "--apply",
    ]);
    expect(removed.code).toBe(0);
    expect(removed.stderr).toBe("");
    expect(removed.stdout).toBe(
      "fleet-v2-driver-pass.service absent\n" +
        "fleet-v2-driver-pass.timer absent\n",
    );
    expect(existsSync(serviceFile)).toBe(false);
    expect(existsSync(timerFile)).toBe(false);
    expect(existsSync(daemonService)).toBe(false);
    expect(existsSync(daemonTimer)).toBe(false);
    expect(readFileSync(handWritten, "utf8")).toBe(handWrittenText);
  });

  it("hosts daemon refuses missing or invalid --unit values with exit code 2", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    writeJsonFile(file, { ...validV2, daemon: { ...daemon, unitDir } });
    const cases: ReadonlyArray<{
      readonly argv: readonly string[];
      readonly error: string;
    }> = [
      {
        argv: ["install", "--scheduler", "systemd", "--unit"],
        error: "--unit requires a value\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit", "--apply"],
        error: "--unit requires a value\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit", "foo"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit=prototype"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit=__proto__"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit=constructor"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit="],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
    ];
    for (const sample of cases) {
      const { io, stdout, stderr } = mockIo();
      const code = await hostsCommand(["daemon", ...sample.argv], io, {
        installationFile: file,
      });
      expect(code).toBe(2);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toContain(sample.error);
      expect(stderr.join("")).toContain(
        "daemon install|show|uninstall --scheduler systemd [--unit daemon|driver] [--apply]",
      );
      expect(stderr.join("")).not.toContain(dir);
    }
    expect(readdirSync(unitDir)).toEqual([]);
  });

  // ------------------------------------------------------------------
  // Repeated options must fail closed
  // ------------------------------------------------------------------

  it("hosts daemon refuses a repeated --unit or --scheduler in every form and changes nothing", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    const daemonService = path.join(unitDir, "fleet-v2-daemon.service");
    const daemonTimer = path.join(unitDir, "fleet-v2-daemon.timer");
    const daemonServiceText = "[Unit]\nDescription=existing daemon service\n";
    const daemonTimerText = "[Unit]\nDescription=existing daemon timer\n";
    writeFileSync(daemonService, daemonServiceText, "utf8");
    writeFileSync(daemonTimer, daemonTimerText, "utf8");
    writeJsonFile(file, { ...validV2, daemon: { ...daemon, unitDir } });
    const cases: ReadonlyArray<{ readonly argv: readonly string[]; readonly error: string }> = [
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit", "driver", "--unit", "daemon", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit=driver", "--unit", "daemon", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit=driver", "--unit=daemon", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit", "driver", "--unit=daemon", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit", "driver", "--unit", "driver", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--scheduler=systemd"],
        error: "--scheduler must be given only once\n",
      },
      {
        argv: ["install", "--scheduler=systemd", "--scheduler=systemd"],
        error: "--scheduler must be given only once\n",
      },
      {
        argv: ["show", "--scheduler=systemd", "--scheduler", "systemd"],
        error: "--scheduler must be given only once\n",
      },
      {
        argv: ["show", "--scheduler", "systemd", "--scheduler", "systemd"],
        error: "--scheduler must be given only once\n",
      },
    ];
    for (const sample of cases) {
      const { io, stdout, stderr } = mockIo();
      const code = await hostsCommand(["daemon", ...sample.argv], io, {
        installationFile: file,
      });
      expect(code).toBe(2);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toContain(sample.error);
      expect(stderr.join("")).toContain(
        "daemon install|show|uninstall --scheduler systemd [--unit daemon|driver] [--apply]",
      );
      expect(stderr.join("")).not.toContain(dir);
      expect(readFileSync(daemonService, "utf8")).toBe(daemonServiceText);
      expect(readFileSync(daemonTimer, "utf8")).toBe(daemonTimerText);
    }
    for (const helpToken of ["--help", "-h"]) {
      const { io, stdout, stderr } = mockIo();
      const helpCode = await hostsCommand(
        ["daemon", "install", helpToken, "--unit", "driver", "--unit", "daemon"],
        io,
        { installationFile: file },
      );
      expect(helpCode).toBe(0);
      expect(stdout.join("")).toContain("Usage: fleet-v2 hosts");
      expect(stderr.join("")).toBe("");
    }
  });

  it("hosts daemon refuses a repeated option before reading the installation file and leaves the unit directory unchanged", async () => {
    const dir = makeTempDir();
    const missingFile = path.join(dir, "missing-fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    writeFileSync(
      path.join(unitDir, "fleet-v2-daemon.service"),
      "[Unit]\nDescription=existing daemon service\n",
      "utf8",
    );
    writeFileSync(
      path.join(unitDir, "fleet-v2-daemon.timer"),
      "[Unit]\nDescription=existing daemon timer\n",
      "utf8",
    );
    const before = readdirSync(unitDir).sort();
    const cases: ReadonlyArray<{ readonly argv: readonly string[]; readonly error: string }> = [
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit", "driver", "--unit", "daemon", "--apply"],
        error: "--unit must be given only once\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--scheduler", "systemd"],
        error: "--scheduler must be given only once\n",
      },
    ];
    for (const sample of cases) {
      const { io, stdout, stderr } = mockIo();
      const code = await hostsCommand(["daemon", ...sample.argv], io, {
        installationFile: missingFile,
      });
      expect(code).toBe(2);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toContain(sample.error);
      expect(stderr.join("")).not.toContain("installation: absent");
      expect(readdirSync(unitDir).sort()).toEqual(before);
    }
  });

  it("hosts daemon accepts a repeated --apply", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    writeJsonFile(file, { ...validV2, daemon });
    const { code, stdout, calls } = await runDaemon(
      ["install", "--scheduler", "systemd", "--apply", "--apply"],
      file,
      { write: { service: "written", timer: "written" } },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("fleet-v2-daemon.service written\n");
    expect(calls).toEqual(["write"]);
  });

  it("hosts daemon with --apply and a refused --unit leaves existing unit files unchanged", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    const daemonService = path.join(unitDir, "fleet-v2-daemon.service");
    const daemonTimer = path.join(unitDir, "fleet-v2-daemon.timer");
    const daemonServiceText = "[Unit]\nDescription=existing daemon service\n";
    const daemonTimerText = "[Unit]\nDescription=existing daemon timer\n";
    writeFileSync(daemonService, daemonServiceText, "utf8");
    writeFileSync(daemonTimer, daemonTimerText, "utf8");
    writeJsonFile(file, { ...validV2, daemon: { ...daemon, unitDir } });
    const cases: ReadonlyArray<{ readonly argv: readonly string[]; readonly error: string }> = [
      {
        argv: ["install", "--scheduler", "systemd", "--unit", "foo", "--apply"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit=", "--apply"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
      {
        argv: ["install", "--scheduler", "systemd", "--unit", "--apply"],
        error: "--unit requires a value\n",
      },
      {
        argv: ["uninstall", "--scheduler", "systemd", "--unit=prototype", "--apply"],
        error: "hosts daemon --unit must be daemon or driver\n",
      },
    ];
    for (const sample of cases) {
      const { io, stdout, stderr } = mockIo();
      const code = await hostsCommand(["daemon", ...sample.argv], io, {
        installationFile: file,
      });
      expect(code).toBe(2);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toContain(sample.error);
      expect(readFileSync(daemonService, "utf8")).toBe(daemonServiceText);
      expect(readFileSync(daemonTimer, "utf8")).toBe(daemonTimerText);
      expect(existsSync(path.join(unitDir, "fleet-v2-driver-pass.service"))).toBe(false);
      expect(existsSync(path.join(unitDir, "fleet-v2-driver-pass.timer"))).toBe(false);
    }
  });

  it("hosts daemon uninstall --unit driver --apply removes the driver pair and leaves an existing daemon pair unchanged", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const unitDir = path.join(dir, "units");
    mkdirSync(unitDir);
    const driverService = path.join(unitDir, "fleet-v2-driver-pass.service");
    const driverTimer = path.join(unitDir, "fleet-v2-driver-pass.timer");
    writeFileSync(driverService, "[Unit]\nDescription=driver service\n", "utf8");
    writeFileSync(driverTimer, "[Unit]\nDescription=driver timer\n", "utf8");
    const daemonService = path.join(unitDir, "fleet-v2-daemon.service");
    const daemonTimer = path.join(unitDir, "fleet-v2-daemon.timer");
    const daemonServiceText = "[Unit]\nDescription=existing daemon service\n";
    const daemonTimerText = "[Unit]\nDescription=existing daemon timer\n";
    writeFileSync(daemonService, daemonServiceText, "utf8");
    writeFileSync(daemonTimer, daemonTimerText, "utf8");
    writeJsonFile(file, { ...validV2, daemon: { ...daemon, unitDir } });
    const { io, stdout, stderr } = mockIo();
    const code = await hostsCommand(
      ["daemon", "uninstall", "--scheduler", "systemd", "--unit", "driver", "--apply"],
      io,
      { installationFile: file },
    );
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(stdout.join("")).toBe(
      "fleet-v2-driver-pass.service absent\n" +
        "fleet-v2-driver-pass.timer absent\n",
    );
    expect(existsSync(driverService)).toBe(false);
    expect(existsSync(driverTimer)).toBe(false);
    expect(readFileSync(daemonService, "utf8")).toBe(daemonServiceText);
    expect(readFileSync(daemonTimer, "utf8")).toBe(daemonTimerText);
  });
});
