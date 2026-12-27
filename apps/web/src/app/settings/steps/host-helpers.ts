/**
 * Reads and changes of the hosts in a draft candidate, and the values the host,
 * tool and isolation steps show. Pure and browser-safe.
 *
 * The candidate is read once from its text. A key this module does not know is
 * passed over here and kept in the candidate, for the loader to judge.
 */

import { MAX_SETUP_TEXT_BYTES, isRecord, parseJson, shape } from "../setup-client";
import type { SetupDetection, SetupToolId } from "../setup-types";

export type HostRole = "orchestrator" | "lane-runner" | "verifier";

export const HOST_ROLES: readonly HostRole[] = ["orchestrator", "lane-runner", "verifier"];

export type Capabilities = {
  readonly networkEgressRestricted: boolean;
  readonly cpuAndMemoryLimited: boolean;
  readonly processTreeTermination: boolean;
  readonly filesystemScope: "scoped-worktree" | "inherited-directory";
};

export type RunnerEntry = {
  readonly kind: "opencode" | "agy";
  readonly port?: number;
  readonly capabilities?: Capabilities;
};

export type HostEntry = {
  readonly name: string;
  readonly transport: "local" | "ssh";
  readonly sshAlias?: string;
  readonly worktreeRoot: string;
  readonly roles: readonly HostRole[];
  readonly runner?: RunnerEntry;
};

export type HostsRead =
  | { readonly ok: true; readonly hosts: readonly HostEntry[] }
  | { readonly ok: false; readonly reason: "malformed" };

export type Check = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type Candidate = Readonly<Record<string, unknown>>;

const hostShape = shape("web.setup.host", {
  transport: { kind: "enum", values: ["local", "ssh"] },
  worktreeRoot: { kind: "string" },
  roles: { kind: "array", items: { kind: "enum", values: ["orchestrator", "lane-runner", "verifier"] } },
  sshAlias: { optional: { kind: "string" } },
});

const runnerShape = shape("web.setup.host-runner", {
  kind: { kind: "enum", values: ["opencode", "agy"] },
  port: { optional: { kind: "integer" } },
});

const capabilitiesShape = shape("web.setup.host-capabilities", {
  networkEgressRestricted: { kind: "boolean" },
  cpuAndMemoryLimited: { kind: "boolean" },
  processTreeTermination: { kind: "boolean" },
  filesystemScope: { kind: "enum", values: ["scoped-worktree", "inherited-directory"] },
});

const MALFORMED = { ok: false, reason: "malformed" } as const;

function pick(value: Candidate, keys: readonly string[]): Candidate {
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)));
}

const CAPABILITY_KEYS = [
  "networkEgressRestricted",
  "cpuAndMemoryLimited",
  "processTreeTermination",
  "filesystemScope",
];

function decodeRunner(value: unknown): RunnerEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  const head = runnerShape(pick(value, ["kind", "port"]));
  if (head === null || !Object.hasOwn(value, "capabilities")) {
    return head;
  }
  const declared = value.capabilities;
  const capabilities = isRecord(declared) ? capabilitiesShape(pick(declared, CAPABILITY_KEYS)) : null;
  return capabilities === null ? null : { ...head, capabilities };
}

function decodeHost(name: string, value: unknown): HostEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  const head = hostShape(pick(value, ["transport", "worktreeRoot", "roles", "sshAlias"]));
  if (head === null) {
    return null;
  }
  if (!Object.hasOwn(value, "runner")) {
    return { name, ...head };
  }
  const runner = decodeRunner(value.runner);
  return runner === null ? null : { name, ...head, runner };
}

/** The hosts of a candidate given as JSON text. */
export function readHostEntries(text: string): HostsRead {
  if (new TextEncoder().encode(text).byteLength > MAX_SETUP_TEXT_BYTES) {
    return MALFORMED;
  }
  const value = parseJson(text)?.value;
  if (!isRecord(value) || !isRecord(value.hosts)) {
    return MALFORMED;
  }
  const hosts: HostEntry[] = [];
  for (const [name, entry] of Object.entries(value.hosts)) {
    const host = decodeHost(name, entry);
    if (host === null) {
      return MALFORMED;
    }
    hosts.push(host);
  }
  return { ok: true, hosts };
}

export const SSH_ALIAS_RULE = "Use letters, digits, dot, underscore or hyphen, and do not start with a hyphen.";

export function checkSshAlias(alias: string): Check {
  return /^[A-Za-z0-9._-]+$/.test(alias) && !alias.startsWith("-")
    ? { ok: true }
    : { ok: false, reason: SSH_ALIAS_RULE };
}

export function checkRoles(hosts: readonly HostEntry[]): Check {
  const holding = (role: HostRole) => hosts.filter((host) => host.roles.includes(role)).length;
  if (holding("orchestrator") !== 1) {
    return { ok: false, reason: "Exactly one host must be the orchestrator." };
  }
  return holding("lane-runner") > 0 ? { ok: true } : { ok: false, reason: "At least one host must be a lane runner." };
}

export type PortCheck = { readonly ok: true; readonly port: number } | { readonly ok: false; readonly reason: string };

export const PORT_RULE = "Use a whole number from 1 to 65535. The draft keeps the last valid port.";

/** A runner port as typed: digits only, so no sign, fraction or exponent. */
export function checkPort(text: string): PortCheck {
  const port = /^[0-9]+$/.test(text) ? Number(text) : 0;
  return port >= 1 && port <= 65535 ? { ok: true, port } : { ok: false, reason: PORT_RULE };
}

export type IsolationChoice = "none" | "container" | "custom";

/** Exactly the four declared values, whatever else the input carries. */
export function buildCustomIsolation(values: Capabilities): Capabilities {
  return {
    networkEgressRestricted: values.networkEgressRestricted,
    cpuAndMemoryLimited: values.cpuAndMemoryLimited,
    processTreeTermination: values.processTreeTermination,
    filesystemScope: values.filesystemScope,
  };
}

/** The same declarations `init` writes for these two answers. */
export function buildIsolation(choice: "none" | "container"): Capabilities {
  const limited = choice === "container";
  return {
    networkEgressRestricted: limited,
    cpuAndMemoryLimited: limited,
    processTreeTermination: limited,
    filesystemScope: limited ? "scoped-worktree" : "inherited-directory",
  };
}

export function isolationChoiceOf(declared: Capabilities | undefined): IsolationChoice | undefined {
  if (declared === undefined) {
    return undefined;
  }
  const matches = (choice: "none" | "container") => {
    const built = buildIsolation(choice);
    return Object.entries(built).every(([key, value]) => declared[key as keyof Capabilities] === value);
  };
  if (matches("none")) {
    return "none";
  }
  return matches("container") ? "container" : "custom";
}

function hostsOf(candidate: Candidate): Candidate {
  return isRecord(candidate.hosts) ? candidate.hosts : {};
}

function hostOf(candidate: Candidate, name: string): Candidate {
  const host = hostsOf(candidate)[name];
  return isRecord(host) ? host : {};
}

function withHost(candidate: Candidate, name: string, host: Candidate): Candidate {
  return { ...candidate, hosts: { ...hostsOf(candidate), [name]: host } };
}

const FIRST_RUNNER_PORT = 46000;
const PORT_STEP = 10;

function freeRunnerPort(candidate: Candidate): number {
  const used = new Set(
    Object.values(hostsOf(candidate)).map((host) =>
      isRecord(host) && isRecord(host.runner) ? host.runner.port : undefined,
    ),
  );
  let port = FIRST_RUNNER_PORT;
  while (used.has(port)) {
    port += PORT_STEP;
  }
  return port;
}

export type HostPatch = {
  readonly transport?: "local" | "ssh";
  readonly sshAlias?: string;
  readonly worktreeRoot?: string;
  readonly roles?: readonly HostRole[];
  readonly port?: number;
};

/** A local host takes no alias, and only a role the host holds may have one. */
function dropUnusedAliases(host: Candidate): Candidate {
  const next: Record<string, unknown> = { ...host };
  if (next.transport === "local") {
    delete next.sshAlias;
    delete next.roleAliases;
  }
  const roles = Array.isArray(next.roles) ? (next.roles as readonly unknown[]) : [];
  if (isRecord(next.roleAliases)) {
    next.roleAliases = pick(next.roleAliases, roles.filter((role) => typeof role === "string"));
  }
  return next;
}

/** A lane runner needs a runner block; one is added with a free port. */
export function updateHost(candidate: Candidate, name: string, patch: HostPatch): Candidate {
  const { port, ...fields } = patch;
  const host: Record<string, unknown> = { ...hostOf(candidate, name), ...fields };
  if (patch.roles?.includes("lane-runner") && !isRecord(host.runner)) {
    host.runner = { kind: "opencode", port: freeRunnerPort(candidate) };
  }
  if (port !== undefined && isRecord(host.runner)) {
    host.runner = { ...host.runner, port };
  }
  return withHost(candidate, name, dropUnusedAliases(host));
}

export function setCapabilities(candidate: Candidate, name: string, capabilities: Capabilities): Candidate {
  const host = hostOf(candidate, name);
  const runner = isRecord(host.runner) ? host.runner : {};
  return withHost(candidate, name, { ...host, runner: { ...runner, capabilities } });
}

export type HostAdded = { readonly ok: true; readonly candidate: Candidate } | { readonly ok: false; readonly reason: string };

export function addHost(candidate: Candidate, name: string): HostAdded {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || ["__proto__", "constructor", "prototype"].includes(name)) {
    return { ok: false, reason: "Name the host with letters, digits, dot, underscore or hyphen." };
  }
  if (Object.hasOwn(hostsOf(candidate), name)) {
    return { ok: false, reason: "A host with this name is already listed." };
  }
  const host = {
    transport: "ssh",
    sshAlias: name,
    worktreeRoot: "",
    roles: ["lane-runner"],
    runner: { kind: "opencode", port: freeRunnerPort(candidate) },
  };
  return { ok: true, candidate: withHost(candidate, name, host) };
}

export function removeHost(candidate: Candidate, name: string): Candidate {
  const hosts = Object.fromEntries(Object.entries(hostsOf(candidate)).filter(([key]) => key !== name));
  return { ...candidate, hosts };
}

const LOGIN_COMMANDS: Readonly<Record<SetupToolId, string>> = {
  "claude-code": "claude auth login",
  opencode: "opencode auth login",
  grok: "grok login",
  agy: "agy login",
};

export type ToolReport =
  | { readonly detected: false }
  | {
      readonly detected: true;
      readonly platformTools: SetupDetection["platformTools"];
      readonly tools: readonly (SetupDetection["enabledTools"][number] & { readonly loginCommand?: string })[];
    };

/** What the tools step shows, from an answer the setup client already decoded. */
export function toolReport(detection: SetupDetection | null): ToolReport {
  if (detection === null) {
    return { detected: false };
  }
  const tools = detection.enabledTools.map((tool) =>
    tool.installed && tool.signIn === "signed-out" ? { ...tool, loginCommand: LOGIN_COMMANDS[tool.id] } : tool,
  );
  return { detected: true, platformTools: detection.platformTools, tools };
}
