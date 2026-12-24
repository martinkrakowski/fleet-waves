import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { MAX_SETUP_TEXT_BYTES } from "../setup-client";
import type { SetupDetection } from "../setup-types";
import {
  addHost,
  buildCustomIsolation,
  buildIsolation,
  checkRoles,
  checkSshAlias,
  isolationChoiceOf,
  readHostEntries,
  removeHost,
  setCapabilities,
  updateHost,
  toolReport,
} from "./host-helpers";
import type { HostEntry, HostRole } from "./host-helpers";

const CAPABILITY_KEYS = [
  "cpuAndMemoryLimited",
  "filesystemScope",
  "networkEgressRestricted",
  "processTreeTermination",
];

const HOST = {
  transport: "local",
  worktreeRoot: "/work",
  roles: ["orchestrator", "lane-runner"],
  runner: { kind: "opencode", port: 46000 },
};

const candidateText = (host: unknown) => JSON.stringify({ hosts: { box: host } });
const MALFORMED = { ok: false, reason: "malformed" };

const entry = (name: string, roles: readonly HostRole[]): HostEntry => ({
  name,
  transport: "local",
  worktreeRoot: "/work",
  roles,
});

describe("readHostEntries", () => {
  it("reads the listed hosts and passes over keys it does not know", () => {
    const read = readHostEntries(candidateText({ ...HOST, tmpDir: "/t", extra: 1 }));
    expect(read).toEqual({ ok: true, hosts: [{ name: "box", ...HOST }] });
  });

  it("reports an unreadable candidate", () => {
    const texts = [
      "{",
      "null",
      "{}",
      JSON.stringify({ hosts: null }),
      JSON.stringify({ hosts: [] }),
      candidateText(null),
      candidateText({ ...HOST, transport: undefined }),
      candidateText({ ...HOST, transport: "carrier" }),
      candidateText({ ...HOST, worktreeRoot: 3 }),
      candidateText({ ...HOST, sshAlias: null }),
      candidateText({ ...HOST, runner: null }),
      candidateText({ ...HOST, runner: { kind: "opencode", capabilities: {} } }),
      candidateText({ ...HOST, roles: { 0: "orchestrator", length: 1 } }),
    ];
    for (const text of texts) {
      expect(readHostEntries(text), text).toEqual(MALFORMED);
    }
  });

  it("refuses a reserved key at any depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const text = `{"hosts":{},"policy":{"${key}":1}}`;
      expect(readHostEntries(text), key).toEqual(MALFORMED);
    }
  });

  it("refuses text over the byte limit that it would read at the limit", () => {
    const text = candidateText(HOST);
    const atLimit = text + " ".repeat(MAX_SETUP_TEXT_BYTES - text.length);
    expect(readHostEntries(atLimit).ok).toBe(true);
    expect(readHostEntries(`${atLimit} `)).toEqual(MALFORMED);
  });
});

describe("validators", () => {
  it("refuses bad aliases and missing roles", () => {
    for (const alias of ["", "a b", "a;b", "user@box", "-option"]) {
      expect(checkSshAlias(alias), alias).toMatchObject({ ok: false, reason: expect.any(String) });
    }
    expect(checkSshAlias("lane-box_1.local")).toEqual({ ok: true });
    expect(checkRoles([entry("a", ["lane-runner"])])).toMatchObject({ ok: false });
    expect(checkRoles([entry("a", ["orchestrator"])])).toMatchObject({ ok: false });
    expect(checkRoles([entry("a", ["orchestrator", "lane-runner"])])).toEqual({ ok: true });
  });

  it("refuses two orchestrators", () => {
    const hosts = [entry("a", ["orchestrator", "lane-runner"]), entry("b", ["orchestrator"])];
    expect(checkRoles(hosts)).toEqual({ ok: false, reason: "Exactly one host must be the orchestrator." });
  });
});

describe("isolation builders", () => {
  it("builds the four values and never a source", () => {
    const custom = {
      networkEgressRestricted: true,
      cpuAndMemoryLimited: false,
      processTreeTermination: true,
      filesystemScope: "scoped-worktree" as const,
      source: "declared",
    };
    for (const built of [buildIsolation("none"), buildIsolation("container"), buildCustomIsolation(custom)]) {
      expect(Object.keys(built).sort()).toEqual(CAPABILITY_KEYS);
    }
    expect(buildIsolation("none").filesystemScope).toBe("inherited-directory");
    expect(buildIsolation("container").networkEgressRestricted).toBe(true);
    expect(buildCustomIsolation(custom).cpuAndMemoryLimited).toBe(false);
  });

  it("names the choice that a declaration matches", () => {
    expect(isolationChoiceOf(undefined)).toBeUndefined();
    expect(isolationChoiceOf(buildIsolation("none"))).toBe("none");
    expect(isolationChoiceOf(buildIsolation("container"))).toBe("container");
    expect(isolationChoiceOf({ ...buildIsolation("none"), cpuAndMemoryLimited: true })).toBe("custom");
  });
});

describe("candidate changes", () => {
  const candidate = {
    keep: 1,
    hosts: {
      box: {
        ...HOST,
        transport: "ssh",
        sshAlias: "box",
        roleAliases: { "lane-runner": "lane" },
        extra: 2,
        runner: { ...HOST.runner, more: 3 },
      },
    },
  };

  it("keeps unknown keys when capabilities are set", () => {
    const next = setCapabilities(candidate, "box", buildIsolation("container"));
    expect(next).toEqual({
      keep: 1,
      hosts: {
        box: { ...candidate.hosts.box, runner: { ...candidate.hosts.box.runner, capabilities: buildIsolation("container") } },
      },
    });
  });

  it("drops the aliases of a host that becomes local or loses a role", () => {
    const local = updateHost(candidate, "box", { transport: "local" });
    expect(local.hosts).toEqual({ box: expect.not.objectContaining({ sshAlias: "box" }) });
    expect(local.hosts).toEqual({ box: expect.not.objectContaining({ roleAliases: expect.anything() }) });
    const fewer = updateHost(candidate, "box", { roles: ["orchestrator"] });
    expect(fewer.hosts).toEqual({ box: expect.objectContaining({ roleAliases: {}, extra: 2 }) });
  });

  it("adds a host with its own runner port and removes only that host", () => {
    const added = addHost(candidate, "second");
    expect(added).toMatchObject({
      ok: true,
      candidate: { hosts: { second: { transport: "ssh", runner: { port: 46010 } } } },
    });
    const next = added.ok ? removeHost(added.candidate, "second") : null;
    expect(next).toEqual(candidate);
    for (const name of ["", "box", "__proto__"]) {
      expect(addHost(candidate, name), name).toMatchObject({ ok: false });
    }
  });
});

describe("toolReport", () => {
  const detection: SetupDetection = {
    platform: "Linux",
    cwd: "/work",
    platformTools: [
      { name: "git", present: true, version: "git 2" },
      { name: "gh", present: false },
    ],
    enabledTools: [
      { id: "grok", installed: false, detectOutput: "", signIn: "signed-out", models: "unknown" },
      { id: "agy", installed: true, detectOutput: "1.0", signIn: "signed-out", models: "unknown" },
      { id: "opencode", installed: true, detectOutput: "2.0", signIn: "unknown", models: "unknown" },
    ],
  };

  it("never reports an undetected tool as present", () => {
    expect(toolReport(null)).toEqual({ detected: false });
    const report = toolReport(detection);
    expect(report).toMatchObject({
      platformTools: [{ present: true }, { name: "gh", present: false }],
      tools: [{ id: "grok", installed: false }, { installed: true }, { installed: true }],
    });
  });

  it("gives a login command only for an installed, signed-out tool", () => {
    const report = toolReport(detection);
    const commands = report.detected ? report.tools.map((tool) => tool.loginCommand) : [];
    expect(commands).toEqual([undefined, "agy login", undefined]);
  });
});

describe("step components", () => {
  const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

  it("shows the refusal banner for a none declaration", () => {
    expect(source("step-isolation.tsx")).toMatch(/choice === "none"[\s\S]{0,80}<Banner[\s\S]{0,200}Dispatch will refuse/);
  });

  it("writes no capability source in any step file", () => {
    for (const name of ["step-profile-hosts.tsx", "step-tools.tsx", "step-isolation.tsx"]) {
      expect(source(name), name).not.toMatch(/\bsource\s*[:=]/);
    }
  });

  it("confirms adding and removing a host before the draft changes", () => {
    const text = source("step-profile-hosts.tsx");
    expect(text).toContain("<AlertBox");
    expect(text).toContain("onConfirm={confirm}");
    expect(text).not.toMatch(/<Button[^>]*onClick=\{\(\) => (addHost|removeHost|apply)\(/);
  });
});
