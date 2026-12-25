// ExecutorForHost: the executor (and the confirmed hostSpec) the recorded
// host resolves to, built once per host and cached. The gate predicate reads
// `hostSpec.runner.gateSlot` off the result on every evaluation, so the spec
// must come back on the cached path too, not only the cold one.

import { describe, expect, it } from "vitest";

import type {
  CommandExecutorPort,
  CommandRunResult,
} from "../../../application/ports/out/CommandExecutorPort.out-port.js";
import type { AttemptRunnerRecord } from "../../../domain/execution-records.js";
import type { RunnerForAttemptHostSpec } from "../ConfirmRecordedHost.js";
import { ExecutorForHost } from "../ExecutorForHost.helper.js";
import { HostdExecutor } from "../HostdExecutor.adapter.js";
import { LocalExecutor } from "../LocalExecutor.adapter.js";
import { resolveRoleExecutors } from "../ExecutorSelector.adapter.js";
import { SshExecutor } from "../SshExecutor.adapter.js";

class RecordingExecutor implements CommandExecutorPort {
  async run(): Promise<CommandRunResult> {
    return { exitCode: 0, signal: null, stdout: "", stderr: "" };
  }
}

const HOSTS: Record<string, RunnerForAttemptHostSpec> = {
  lanehost: {
    transport: "local",
    roles: ["lane-runner"],
    runner: {
      kind: "opencode",
      port: 46000,
      gateSlot: { path: "/usr/local/bin/gate-slot", slots: 8 },
    },
  },
};

const LEGACY_EXECUTOR = new RecordingExecutor();

function recordedRunner(): AttemptRunnerRecord {
  return {
    kind: "opencode",
    remotePort: 46000,
    host: null,
    hostName: "lanehost",
    agent: null,
    model: "example-provider/example-model",
    variant: null,
  };
}

describe("ExecutorForHost", () => {
  it("returns the confirmed hostSpec on the cold path", () => {
    const forHost = new ExecutorForHost({
      hosts: HOSTS,
      legacyExecutor: LEGACY_EXECUTOR,
    });
    const result = forHost.executorForRecordedHost(recordedRunner());
    expect(result).toMatchObject({
      ok: true,
      hostSpec: {
        transport: "local",
        roles: ["lane-runner"],
        runner: {
          kind: "opencode",
          port: 46000,
          gateSlot: { path: "/usr/local/bin/gate-slot", slots: 8 },
        },
      },
    });
  });

  it("returns the confirmed hostSpec on the cached path too", () => {
    const forHost = new ExecutorForHost({
      hosts: HOSTS,
      legacyExecutor: LEGACY_EXECUTOR,
    });
    const first = forHost.executorForRecordedHost(recordedRunner());
    expect(first.ok).toBe(true);
    const second = forHost.executorForRecordedHost(recordedRunner());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    // The executor is the cached one; the spec comes back with it.
    expect(second.executor).toBe(first.executor);
    expect(second.hostSpec).toEqual(first.hostSpec);
    expect(second.hostSpec?.runner?.gateSlot).toEqual({
      path: "/usr/local/bin/gate-slot",
      slots: 8,
    });
  });

  it("carries no hostSpec for a legacy record", () => {
    const forHost = new ExecutorForHost({
      hosts: HOSTS,
      legacyExecutor: LEGACY_EXECUTOR,
    });
    const result = forHost.executorForRecordedHost(null);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.hostSpec).toBeUndefined();
    }
  });
});

describe("ExecutorForHost host agent setting", () => {
  function sshHosts(hostd?: { mode?: "off" | "shadow" | "on"; sshAlias?: string }) {
    return {
      remote: {
        transport: "ssh" as const,
        sshAlias: "lane.example",
        roles: ["lane-runner"],
        runner: { kind: "opencode" as const, port: 46000 },
        ...(hostd === undefined ? {} : { hostd }),
      },
    };
  }

  function sshRunner(): AttemptRunnerRecord {
    return { ...recordedRunner(), host: "lane.example", hostName: "remote" };
  }

  function executorOf(hosts: ReturnType<typeof sshHosts>) {
    const result = new ExecutorForHost({ hosts, legacyExecutor: LEGACY_EXECUTOR }).executorForRecordedHost(
      sshRunner(),
    );
    if (!result.ok) throw new Error(result.reason);
    return result.executor;
  }

  it("a host without a hostd section or with mode off keeps the plain ssh executor", () => {
    for (const hosts of [sshHosts(), sshHosts({ mode: "off" }), sshHosts({ mode: "off", sshAlias: "x.example" })]) {
      const executor = executorOf(hosts);
      expect(executor).toBeInstanceOf(SshExecutor);
      expect(executor).not.toBeInstanceOf(HostdExecutor);
      expect((executor as SshExecutor).sshHost).toBe("lane.example");
    }
    const local = new ExecutorForHost({ hosts: HOSTS, legacyExecutor: LEGACY_EXECUTOR }).executorForRecordedHost(
      recordedRunner(),
    );
    expect(local.ok && local.executor).toBeInstanceOf(LocalExecutor);
  });

  it("shadow and on select a host agent executor that keeps argv on the host alias", () => {
    for (const mode of ["shadow", "on"] as const) {
      const executor = executorOf(sshHosts({ mode, sshAlias: "agent.example" }));
      expect(executor).toBeInstanceOf(HostdExecutor);
      expect((executor as HostdExecutor).sshHost).toBe("lane.example");
    }
    expect(executorOf(sshHosts({ mode: "on" }))).toBeInstanceOf(HostdExecutor);
  });

  it("one host agent executor is built and cached per host name", () => {
    const forHost = new ExecutorForHost({ hosts: sshHosts({ mode: "on" }), legacyExecutor: LEGACY_EXECUTOR });
    const first = forHost.executorForRecordedHost(sshRunner());
    const second = forHost.executorForRecordedHost(sshRunner());
    expect(first.ok && second.ok && second.executor === first.executor).toBe(true);
  });

  it("explicit worktree and verifier overrides stay a plain ssh executor", () => {
    const roles = resolveRoleExecutors(
      {
        hosts: {
          remote: { transport: "ssh", sshAlias: "lane.example", roles: ["lane-runner", "verifier"], hostd: { mode: "on" } },
        },
      },
      { worktreeSshHost: "wt.example", verifierSshHost: "vf.example" },
    );
    for (const executor of [roles.worktree, roles.verifier]) {
      expect(executor).toBeInstanceOf(SshExecutor);
      expect(executor).not.toBeInstanceOf(HostdExecutor);
    }
    const selected = resolveRoleExecutors({
      hosts: {
        remote: { transport: "ssh", sshAlias: "lane.example", roles: ["lane-runner", "verifier"], hostd: { mode: "on" } },
      },
    });
    expect(selected.worktree).toBeInstanceOf(HostdExecutor);
  });
});

describe("ExecutorForHost with a worktreeHost", () => {
  const copyHost: RunnerForAttemptHostSpec = {
    transport: "ssh",
    sshAlias: "copy.example",
    roles: ["lane-runner"],
    runner: { kind: "agy", worktreeHost: "home" },
  };
  const homeHost: RunnerForAttemptHostSpec = {
    transport: "ssh",
    sshAlias: "home.example",
    roles: ["lane-runner"],
    runner: { kind: "opencode", port: 46000 },
  };
  const record: AttemptRunnerRecord = {
    ...recordedRunner(),
    kind: "agy",
    remotePort: null,
    host: "copy.example",
    hostName: "copy",
  };

  function resolve(hosts: Record<string, RunnerForAttemptHostSpec>, runner = record) {
    return new ExecutorForHost({ hosts, legacyExecutor: LEGACY_EXECUTOR }).executorForRecordedHost(runner);
  }

  it("gives a homed record the named host's executor and spec", () => {
    const result = resolve({ copy: copyHost, home: homeHost });
    expect(result).toMatchObject({ ok: true, hostSpec: homeHost, worktreeHostName: "home" });
    expect(result.ok && (result.executor as SshExecutor).sshHost).toBe("home.example");
  });

  it.each<[string, RunnerForAttemptHostSpec | undefined]>([
    ["gone", undefined],
    ["no longer a lane runner", { ...homeHost, roles: ["verifier"] }],
    ["now an agy host", { ...homeHost, runner: { kind: "agy" } }],
    ["without an ssh alias", { ...homeHost, sshAlias: "" }],
  ])("refuses when the named host is %s", (_label, named) => {
    expect(resolve({ copy: copyHost, ...(named === undefined ? {} : { home: named }) })).toEqual({
      ok: false,
      reason: "recorded host home changed or was removed",
    });
  });

  it("leaves an agy record without worktreeHost on its own host", () => {
    const result = resolve({ copy: { ...copyHost, runner: { kind: "agy" } }, home: homeHost });
    expect(result.ok && (result.executor as SshExecutor).sshHost).toBe("copy.example");
    expect(result.ok && result.worktreeHostName).toBe(undefined);
  });

  it("resolves an alias-only record of the agy host to the named host", () => {
    const result = resolve({ copy: copyHost, home: homeHost }, { ...record, hostName: null });
    expect(result.ok && (result.executor as SshExecutor).sshHost).toBe("home.example");
  });
});
