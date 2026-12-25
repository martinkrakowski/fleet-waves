import { readFileSync } from "node:fs";

import { AlertBox, Button, TextInput } from "@fleet/ui";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { MAX_SETUP_TEXT_BYTES } from "../setup-client";
import type { SetupDetection } from "../setup-types";
import {
  addHost,
  buildCustomIsolation,
  buildIsolation,
  checkPort,
  checkRoles,
  checkSshAlias,
  isolationChoiceOf,
  readHostEntries,
  removeHost,
  setCapabilities,
  updateHost,
  toolReport,
} from "./host-helpers";
import { StepProfileHosts } from "./step-profile-hosts";
import type { HostEntry, HostRole } from "./host-helpers";

// The components are called as functions; state lives in the slots of the current call.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useState: (initial: unknown) => {
    const { slots } = hooks;
    const at = hooks.next++;
    if (at >= slots.length) {
      slots[at] = initial;
    }
    return [slots[at], (value: unknown) => void (slots[at] = value)];
  },
}));

type Props = Record<string, unknown> & { readonly children?: ReactNode };

function render<P>(component: (props: P) => ReactNode, props: P, slots: unknown[]): ReactNode {
  hooks.slots = slots;
  hooks.next = 0;
  return component(props);
}

/** Every element of a type in a rendered tree, without rendering the elements themselves. */
function find(node: ReactNode, type: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    return node.flatMap((child: ReactNode) => find(child, type));
  }
  if (typeof node !== "object" || node === null || !("props" in node)) {
    return [];
  }
  const element = node as ReactElement<Props>;
  return [...(element.type === type ? [element] : []), ...find(element.props.children, type)];
}

const call = (element: ReactElement<Props> | undefined, name: string, ...args: unknown[]) =>
  (element?.props[name] as (...values: unknown[]) => void)(...args);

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

describe("runner port", () => {
  it("accepts only a whole number from 1 to 65535", () => {
    for (const text of ["-5", "0", "70000", "65536", "1e20", "1.5", "", " 22"]) {
      expect(checkPort(text), text).toMatchObject({ ok: false, reason: expect.any(String) });
    }
    expect(checkPort("22")).toEqual({ ok: true, port: 22 });
    expect(checkPort("65535")).toEqual({ ok: true, port: 65535 });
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
});

type HostCardProps = { readonly host: HostEntry };

function profileStep() {
  const onChange = vi.fn();
  const slots: unknown[] = [];
  const draft = {
    version: 1 as const,
    baseHash: "absent",
    withheld: [],
    updatedAtIso: "2026-01-02T03:04:05.006Z",
    candidate: { hosts: { box: HOST } } as Record<string, unknown>,
  };
  const tree = () => render(StepProfileHosts, { draft, onChange }, slots);
  const card = () => {
    const nodes = (tree() as ReactElement<Props>).props.children as ReactNode[];
    const [element] = (nodes.flat() as ReactElement<Props>[]).filter((node) => node?.props?.host !== undefined);
    const component = element?.type as (props: HostCardProps) => ReactElement<Props>;
    return component(element?.props as unknown as HostCardProps);
  };
  const press = (label: string, node: ReactNode) =>
    call(find(node, Button).find((button) => button.props.children === label), "onClick");
  const dialog = () => find(tree(), AlertBox)[0];
  const changedHosts = () => Object.keys(onChange.mock.lastCall?.[0].candidate.hosts ?? {});
  return { draft, onChange, tree, card, press, dialog, changedHosts };
}

describe("profile and hosts step", () => {
  it("adds a host only after the confirmation", () => {
    const step = profileStep();
    const name = find(step.tree(), TextInput).find((input) => input.props.label === "New host name");
    call(name, "onChange", { target: { value: "second" } });
    step.press("Add host", step.tree());
    expect(step.onChange).not.toHaveBeenCalled();
    expect(step.dialog()?.props.open).toBe(true);
    call(step.dialog(), "onConfirm");
    expect(step.changedHosts()).toEqual(["box", "second"]);
  });

  it("removes a host only after the confirmation, and not after a cancel", () => {
    const step = profileStep();
    step.press("Remove host", step.card());
    expect(step.dialog()?.props.open).toBe(true);
    call(step.dialog(), "onCancel");
    expect(step.dialog()?.props.open).toBe(false);
    expect(step.onChange).not.toHaveBeenCalled();
    step.press("Remove host", step.card());
    call(step.dialog(), "onConfirm");
    expect(step.onChange).toHaveBeenCalledTimes(1);
    expect(step.changedHosts()).toEqual([]);
  });
});

describe("profile and hosts layout", () => {
  it("keeps the place of every control when a host is added", () => {
    const step = profileStep();
    const slots = () => (step.tree() as ReactElement<Props>).props.children as ReactNode[];
    const place = () => slots().findIndex((node) => (node as ReactElement<Props>)?.props?.label === "New host name");
    const keys = () =>
      (slots().find((node) => Array.isArray(node)) as ReactElement[] | undefined)?.map((card) => card.key);
    const before = { count: slots().length, place: place() };
    expect(keys()).toEqual(["box"]);
    const name = find(step.tree(), TextInput).find((input) => input.props.label === "New host name");
    call(name, "onChange", { target: { value: "second" } });
    step.press("Add host", step.tree());
    call(step.dialog(), "onConfirm");
    step.draft.candidate = step.onChange.mock.lastCall?.[0].candidate;
    expect(keys()).toEqual(["box", "second"]);
    expect({ count: slots().length, place: place() }).toEqual(before);
  });
});

describe("runner port field", () => {
  it("shows an error for a bad value and passes on only a valid one", () => {
    const step = profileStep();
    const field = step.card();
    const element = (field.props.children as ReactElement<Props>[]).find((node) => node?.props?.onPort !== undefined);
    const component = element?.type as (props: Props) => ReactNode;
    const slots: unknown[] = [];
    const port = () => render(component, element?.props as Props, slots);
    const type = (value: string) => call(find(port(), TextInput)[0], "onChange", { target: { value } });
    for (const value of ["-5", "70000", "1e20", "1.5", ""]) {
      type(value);
      expect(find(port(), "p"), value).toHaveLength(1);
      expect(find(port(), TextInput)[0]?.props.value).toBe(value);
    }
    expect(step.onChange).not.toHaveBeenCalled();
    type("22");
    expect(find(port(), "p")).toHaveLength(0);
    expect(step.onChange.mock.lastCall?.[0].candidate.hosts.box.runner.port).toBe(22);
  });
});
