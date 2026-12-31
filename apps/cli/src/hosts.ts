/**
 * `fleet-v2 hosts` (plan 2026-10-16_add-host.md, section 4): list, add, edit
 * and remove the named hosts of the v2 installation file, on the shared
 * onboarding engine (section 5). This module owns only argument handling and
 * output; every rule about the file comes from the engine and the loader:
 *
 * - drafts are built by `draftHost`, applied by `applyHostDraft` through
 *   `validateHostDraft`, and its errors are the loader's own text;
 * - probes are the engine's probe plan, run through the doctor argv executor;
 * - writes are the engine's compare-and-swap write under `<file>.lock`, with
 *   the hash the file was read at — there is no `--force`.
 *
 * A schema version 1 file is converted on the first write: the sections the
 * v2 form can carry without inventing operator choices map over (forge mode
 * `github`, verification procedures, waves), the v1-only sections (runner,
 * worktree, reviewer, shelf) do not, and the drafted host's runner is written
 * with the isolation floor today's v1 runner already asserts, so a converted
 * runner is never silently undeclared.
 */

import { readFile } from "node:fs/promises";

import {
  createNodeDoctorExecutor,
  diffInstallationText,
  draftHost,
  hostProbeSpecFromDraft,
  hostProbesHaveFailure,
  parseHostDescriptor,
  planHostRename,
  probeHost,
  readHashOf,
  readInstallationFile,
  renderInstallationDiff,
  serialiseInstallationCandidate,
  sha256Of,
  validateHostDraft,
  writeInstallation,
  type HostDraftCandidate,
  type HostDraftInput,
  type HostDescriptor,
  type HostProbeExecutor,
  type HostRunnerDraft,
  type InstallationFileRead,
  type PlanHostRenameReason,
} from "@fleet/onboarding";

import {
  HOST_NAME_SECRET_REFUSAL,
  HOST_NAME_TOO_LONG,
  MAX_HOST_NAME_ARGUMENT_LENGTH,
  hostNameHasSecretShape,
  isSafeSshHost,
  isValidHostName,
  parseInstallation,
  resolveInstallationFile,
  resolveRunnerAvailability,
  resolveRunnerRank,
  resolveMergePolicy,
  screenErrorLine,
  screenHostKey,
  type DaemonSection,
  type FleetInstallation,
  type HostRole,
  type HostSection,
  type ResolvedMergeRepositoryPolicy,
  type RunnerCapabilityDeclaration,
} from "@fleet/installation";
import {
  AttemptRepositoryAdapter,
  CAPACITY_RELEASE_STATES,
  ExecutionJournalAdapter,
  ManageDaemonSchedulerUseCase,
  resolveInstallationHostForRole,
  SystemdUserSchedulerAdapter,
  type DaemonSchedulerFacts,
  type DaemonSchedulerPort,
  type DaemonSchedulerUnit,
} from "@fleet/work-execution";

import { formatDoctorLine, type CliIo } from "./index.js";

/** Options the driver and tests inject; every default composes the real thing. */
export interface HostsCliOptions {
  /**
   * The durable-state directory behind remove's live-work check, injected by
   * the driver from `--state-dir` / `FLEET_STATE_DIR`. Without it every store
   * is in-memory and the process is disposable.
   */
  readonly stateDir?: string;
  /** Installation file; the loader's own resolution applies when omitted. */
  readonly installationFile?: string;
  /** Host probe executor; the node doctor executor composes when omitted. */
  readonly probeExecutor?: HostProbeExecutor;
  /**
   * The confirmation gate for a write. The default reads one line from
   * stdin and accepts only an explicit y/yes; a declined or closed stdin
   * refuses the write.
   */
  readonly confirm?: (question: string) => Promise<boolean>;
  /** Daemon scheduler port; the systemd user adapter composes when omitted. */
  readonly scheduler?: DaemonSchedulerPort;
}

const HOSTS_HELP = `Usage: fleet-v2 hosts <subcommand> [flags]

Manage the named hosts of the v2 installation file. Every write runs the
shared onboarding engine: draft, the loader's own validation, the host's
probe plan, a diff, an explicit confirmation and a compare-and-swap write.
A schema version 1 file is converted to v2 on the first write.

  list                         print one line per configured host
  show [<name>] [--role <role>] print the host table for all hosts, one
                               named host, or the host holding a role; a
                               role held by several hosts is refused
  add <name> [--ssh <alias>] [--port <n>] [--worktree-root <path>]
                               [--container <name>] [--tunnel-offset <n>]
                               [--role-alias <role>=<alias>]...
                               [--runner opencode|agy] [--agy-mode edit-only|full]
                               [--from-descriptor <file>] [--role <role>]...
                               [--move-lane-runner] [--yes]
                               draft a new host; the default role is
                               lane-runner, and without --ssh the host is
                               local. With --from-descriptor the file carries
                               the port, worktree root, tool and capabilities.
  edit <name> [--ssh <alias>] [--port <n>] [--worktree-root <path>]
                               [--container <name>] [--tunnel-offset <n>]
                               [--role-alias <role>=<alias>]...
                               [--runner opencode|agy] [--agy-mode edit-only|full]
                               [--role <role>]... [--move-lane-runner] [--yes]
                               change an existing host; flags left out keep
                               the entry's current values
  remove <name> [--yes]        remove a host; refuses the orchestrator host,
                               the last lane-runner and a host with live work
  rename <old> <new> [--yes]  renames one host key, prints the screened
                               current key, works when the loader refuses
                               that key, keeps the entry
  daemon install|show|uninstall --scheduler systemd [--unit daemon|driver] [--apply]
                               render the daemon tick's user-scope scheduler
                               units (systemd service and timer); install
                               prints the enable and linger commands, and
                               --apply writes or removes the unit files

Roles: orchestrator, lane-runner, verifier. Several hosts may hold
lane-runner. hosts add and hosts edit leave every other host's roles as they
are, unless --move-lane-runner is given with a host that holds lane-runner:
then the role moves off every other host, refused when a host would be left
with no role. hosts remove refuses the last lane-runner host. hosts show
--role refuses a role held by more than one host; name the host.

--runner defaults to opencode; an existing host keeps its runner kind and its
agy mode when the flags are omitted. An agy runner needs a port and a mode.
edit-only needs no acknowledgement; full is refused until the entry already
has the acknowledgement and the isolation floor. --from-descriptor still
refuses an agy tool and takes neither --runner nor --agy-mode.

Exit codes: 0 written (or listed), 1 refused — a probe FAIL, a loader
refusal, a secret-shaped host name, a changed or locked file, live work on
remove — 2 usage error. There is no --force.`;

const HOST_ROLES: readonly HostRole[] = [
  "orchestrator",
  "lane-runner",
  "verifier",
];

/**
 * The isolation floor a converted v1 runner is written with: exactly what
 * today's v1 mapping asserts (`legacy-asserted`), so converting the file
 * keeps the same assertion instead of leaving the runner undeclared.
 */
const CONVERSION_ISOLATION_FLOOR: RunnerCapabilityDeclaration = {
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  filesystemScope: "scoped-worktree",
};

/** Which flags each subcommand accepts; anything else is a usage error. */
const SUBCOMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  list: new Set([]),
  show: new Set(["role"]),
  add: new Set([
    "ssh",
    "port",
    "worktree-root",
    "container",
    "tunnel-offset",
    "role-alias",
    "from-descriptor",
    "role",
    "runner",
    "agy-mode",
    "move-lane-runner",
    "yes",
  ]),
  edit: new Set([
    "ssh",
    "port",
    "worktree-root",
    "container",
    "tunnel-offset",
    "role-alias",
    "role",
    "runner",
    "agy-mode",
    "move-lane-runner",
    "yes",
  ]),
  remove: new Set(["yes"]),
  rename: new Set(["yes"]),
};

interface HostsArgs {
  readonly subcommand: string;
  readonly name?: string;
  readonly newName?: string;
  readonly sshAlias?: string;
  readonly port?: number;
  readonly worktreeRoot?: string;
  readonly container?: string;
  readonly tunnelOffset?: number;
  /** The `--role-alias role=alias` pairs as parsed, in flag order. */
  readonly roleAliasFlags: readonly (readonly [string, string])[];
  readonly fromDescriptor?: string;
  readonly roles: readonly HostRole[];
  readonly showRole?: HostRole;
  readonly runnerKind?: "opencode" | "agy";
  readonly agyMode?: "edit-only" | "full";
  readonly moveLaneRunner?: boolean;
  readonly yes: boolean;
}

type ParsedHostsArgs =
  | { readonly ok: true; readonly help: boolean; readonly args: HostsArgs }
  | { readonly ok: false; readonly error: string };

function isHelpToken(token: string): boolean {
  return token === "help" || token === "--help" || token === "-h";
}

/** Parse one hosts invocation; every problem is a usage message, never a guess. */
function parseHostsArgs(tokens: readonly string[]): ParsedHostsArgs {
  const emptyArgs: HostsArgs = {
    subcommand: "",
    roles: [],
    roleAliasFlags: [],
    yes: false,
  };
  const subcommand = tokens[0] ?? "";
  if (isHelpToken(subcommand)) {
    return { ok: true, help: true, args: emptyArgs };
  }
  const allowed = Object.hasOwn(SUBCOMMAND_FLAGS, subcommand)
    ? SUBCOMMAND_FLAGS[subcommand]
    : undefined;
  if (allowed === undefined) {
    return {
      ok: false,
      error: `Unknown hosts subcommand: ${subcommand === "" ? "(none)" : subcommand}\n${HOSTS_HELP}`,
    };
  }
  const args: {
    subcommand: string;
    name?: string;
    newName?: string;
    sshAlias?: string;
    port?: number;
    worktreeRoot?: string;
    container?: string;
    tunnelOffset?: number;
    roleAliasFlags: [string, string][];
    fromDescriptor?: string;
    roles: HostRole[];
    showRole?: HostRole;
    runnerKind?: "opencode" | "agy";
    agyMode?: "edit-only" | "full";
    moveLaneRunner?: boolean;
    yes: boolean;
  } = { subcommand, roles: [], roleAliasFlags: [], yes: false };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isHelpToken(token)) {
      return { ok: true, help: true, args: emptyArgs };
    }
    if (!token.startsWith("--") || token === "--") {
      if (args.name === undefined) {
        args.name = token;
      } else if (subcommand === "rename" && args.newName === undefined) {
        args.newName = token;
      } else {
        return {
          ok: false,
          error:
            subcommand === "rename"
              ? `hosts rename: unexpected extra argument\n${HOSTS_HELP}`
              : `Unexpected argument: ${token}\n${HOSTS_HELP}`,
        };
      }
      continue;
    }
    const body = token.slice(2);
    const separator = body.indexOf("=");
    const flag = separator === -1 ? body : body.slice(0, separator);
    const inlineValue =
      separator === -1 ? undefined : body.slice(separator + 1);
    if (!allowed.has(flag)) {
      return {
        ok: false,
        error: `Unknown hosts ${subcommand} option: --${flag}\n${HOSTS_HELP}`,
      };
    }
    if (flag === "yes") {
      if (inlineValue !== undefined) {
        return { ok: false, error: "--yes takes no value\n" + HOSTS_HELP };
      }
      args.yes = true;
      continue;
    }
    if (flag === "move-lane-runner") {
      if (inlineValue !== undefined) {
        return { ok: false, error: "--move-lane-runner takes no value\n" + HOSTS_HELP };
      }
      args.moveLaneRunner = true;
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      const next = tokens[index + 1];
      if (next === undefined || next.startsWith("--")) {
        return {
          ok: false,
          error: `--${flag} requires a value\n${HOSTS_HELP}`,
        };
      }
      value = next;
      index += 1;
    }
    if (value.trim() === "") {
      return { ok: false, error: `--${flag} requires a value\n${HOSTS_HELP}` };
    }
    if (flag === "runner") {
      if (value !== "opencode" && value !== "agy") {
        return { ok: false, error: `--runner must be opencode or agy\n${HOSTS_HELP}` };
      }
      args.runnerKind = value;
    } else if (flag === "agy-mode") {
      if (value !== "edit-only" && value !== "full") {
        return { ok: false, error: `--agy-mode must be edit-only or full\n${HOSTS_HELP}` };
      }
      args.agyMode = value;
    } else if (flag === "ssh") {
      args.sshAlias = value;
    } else if (flag === "worktree-root") {
      args.worktreeRoot = value;
    } else if (flag === "container") {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value) || value.length > 128) {
        return {
          ok: false,
          error: `--container must be 1..128 characters of letters, digits, '.', '_' or '-', starting with a letter or digit\n${HOSTS_HELP}`,
        };
      }
      args.container = value;
    } else if (flag === "tunnel-offset") {
      if (!/^-?\d{1,6}$/.test(value)) {
        return {
          ok: false,
          error: `--tunnel-offset must be an integer\n${HOSTS_HELP}`,
        };
      }
      args.tunnelOffset = Number(value);
    } else if (flag === "role-alias") {
      const separator = value.indexOf("=");
      if (separator === -1) {
        return {
          ok: false,
          error: `--role-alias must be <role>=<alias> with a role from: ${HOST_ROLES.join(", ")}\n${HOSTS_HELP}`,
        };
      }
      const role = value.slice(0, separator).trim();
      const alias = value.slice(separator + 1).trim();
      if (!HOST_ROLES.includes(role as HostRole)) {
        return {
          ok: false,
          error: `--role-alias must name one of: ${HOST_ROLES.join(", ")}\n${HOSTS_HELP}`,
        };
      }
      if (alias === "" || !isSafeSshHost(alias)) {
        return {
          ok: false,
          error: `--role-alias alias must be a safe ssh host: an alias, user@alias or dotted host that cannot start a shell option\n${HOSTS_HELP}`,
        };
      }
      args.roleAliasFlags.push([role as HostRole, alias]);
    } else if (flag === "port") {
      if (!/^\d+$/.test(value)) {
        return {
          ok: false,
          error: `--port must be an integer\n${HOSTS_HELP}`,
        };
      }
      args.port = Number(value);
    } else if (flag === "from-descriptor") {
      args.fromDescriptor = value;
    } else if (subcommand === "show") {
      if (value.split(",").length > 1) {
        return {
          ok: false,
          error: `hosts show takes one role\n${HOSTS_HELP}`,
        };
      }
      const role = value.trim();
      if (!HOST_ROLES.includes(role as HostRole)) {
        return {
          ok: false,
          error: `hosts show --role must be one of: ${HOST_ROLES.join(", ")}\n${HOSTS_HELP}`,
        };
      }
      if (args.showRole !== undefined) {
        return {
          ok: false,
          error: `hosts show takes one --role\n${HOSTS_HELP}`,
        };
      }
      args.showRole = role as HostRole;
    } else {
      const segments = value.split(",");
      const roles: HostRole[] = [];
      for (const segment of segments) {
        const role = segment.trim();
        if (role === "") {
          return {
            ok: false,
            error: `--role requires role names\n${HOSTS_HELP}`,
          };
        }
        if (!HOST_ROLES.includes(role as HostRole)) {
          return {
            ok: false,
            error: `--role must be one of: ${HOST_ROLES.join(", ")}\n${HOSTS_HELP}`,
          };
        }
        roles.push(role as HostRole);
      }
      args.roles.push(...roles);
    }
  }
  if (subcommand === "show" && args.name !== undefined && args.showRole !== undefined) {
    return {
      ok: false,
      error: `hosts show takes a host name or --role, not both\n${HOSTS_HELP}`,
    };
  }
  return { ok: true, help: false, args };
}

/** The file on disk plus the loader's verdict on it. */
export type InstallationState =
  | { readonly status: "absent"; readonly read: InstallationFileRead }
  | {
      readonly status: "unreadable";
      readonly read: InstallationFileRead;
      readonly reason: string;
    }
  | {
      readonly status: "invalid";
      readonly read: InstallationFileRead;
      readonly errors: readonly string[];
    }
  | {
      readonly status: "v1";
      readonly read: InstallationFileRead;
      readonly installation: FleetInstallation;
    }
  | {
      readonly status: "v2";
      readonly read: InstallationFileRead;
      readonly installation: FleetInstallation;
      /** The decoded file value, verbatim; candidates copy it untouched. */
      readonly value: unknown;
    };

export async function readInstallationState(file: string): Promise<InstallationState> {
  const read = await readInstallationFile(file);
  if (read.status === "unreadable") {
    return { status: "unreadable", read, reason: read.reason };
  }
  if (read.status === "absent") {
    return { status: "absent", read };
  }
  const parsed = parseInstallation(read.value);
  if (!parsed.ok) {
    return { status: "invalid", read, errors: parsed.errors };
  }
  return parsed.installation.schemaVersion === 1
    ? { status: "v1", read, installation: parsed.installation }
    : {
        status: "v2",
        read,
        installation: parsed.installation,
        value: read.value,
      };
}

export function printErrors(
  out: CliIo,
  errors: readonly string[],
  keys: readonly string[] = [],
): void {
  for (const error of errors) {
    // Every line is screened again here, however its producer built it: a
    // line carrying secret-shaped text is withheld whole, and a known host
    // key — including a long opaque token run — is replaced by its screened
    // code (HN1 fix round 2, finding 1).
    out.stderr(`${screenHostsLine(error, keys)}\n`);
  }
}

/**
 * The v2 form of a v1 file, before the drafted host is applied: the sections
 * the v2 format can hold without inventing operator choices carry over, the
 * v1-only sections do not (their routing is re-declared as hosts, their
 * seats by `init --migrate` or by hand). An absent v1 forge stays absent: the
 * loader then refuses the candidate with its own "forge: required" instead
 * of the conversion inventing a mode D6 forbids as a fallback.
 */
function convertV1File(installation: FleetInstallation): HostDraftCandidate {
  const forge = installation.forge;
  const verification = installation.verification;
  const waves = installation.waves;
  return {
    schemaVersion: 2 as const,
    hosts: {},
    ...(forge !== undefined && "owner" in forge
      ? { forge: { mode: "github", owner: forge.owner, repo: forge.repo } }
      : {}),
    ...(verification !== undefined
      ? { verification: { procedures: verification.procedures } }
      : {}),
    ...(waves !== undefined ? { waves: { ...waves } } : {}),
  };
}

/**
 * A plain data record: an object whose prototype is `Object.prototype` or
 * `null`. Everything a hosts command reads off a runtime value is read
 * through this check first, so a class instance or a falsy value is refused,
 * never run.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Read one own data property of a plain record without running a getter: an
 * accessor property reads as absent. Wrapped in `try/catch` so a hostile
 * value can never throw through the command.
 */
function ownData(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || descriptor.get !== undefined) {
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

/** True when any own property of `record` is an accessor; never runs one. */
function hasAccessor(record: object): boolean {
  try {
    for (const key of Reflect.ownKeys(record)) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (
        descriptor !== undefined &&
        (descriptor.get !== undefined || descriptor.set !== undefined)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function hostsOf(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const hosts = ownData(value, "hosts");
  return isPlainObject(hosts) ? hosts : undefined;
}

/** The dense string roles of one host entry, read without running a getter; `undefined` otherwise. */
function rolesOf(host: unknown): readonly string[] | undefined {
  if (!isPlainObject(host)) {
    return undefined;
  }
  const rawRoles = ownData(host, "roles");
  if (!Array.isArray(rawRoles)) {
    return undefined;
  }
  const roles: string[] = [];
  for (let index = 0; index < rawRoles.length; index += 1) {
    const role = ownData(rawRoles, String(index));
    if (typeof role !== "string") {
      return undefined;
    }
    roles.push(role);
  }
  return roles;
}

/**
 * Copy a plain record's own data properties, skipping accessors; `undefined`
 * for anything that is not a plain record. A hostile value never throws and
 * never runs a getter.
 */
function copyOwnDataOf(record: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(record)) {
    return undefined;
  }
  try {
    return Object.fromEntries(
      Object.keys(record)
        .map((key) => [key, ownData(record, key)] as const)
        .filter(([, value]) => value !== undefined),
    );
  } catch {
    return undefined;
  }
}

/**
 * By default the current value comes back unchanged: the loader allows several
 * lane-runner hosts, so an add or edit leaves every other host's roles alone.
 * With `move` the lane-runner role (and its role alias) is taken off every host
 * but `name`. A host that holds no other role is never written with an empty
 * list: it is left as it is and named in `stranded`, and nothing is moved. An
 * accessor on the host map is refused with `refused: "accessor"` on the same
 * value. The current value is never mutated and the function does not throw.
 */
export function moveLaneRunnerRole(
  current: unknown,
  name: string,
  move = false,
): {
  readonly value: unknown;
  readonly movedFrom: readonly string[];
  readonly stranded?: readonly string[];
  readonly refused?: "accessor";
} {
  const hosts = hostsOf(current);
  if (hosts === undefined) {
    return { value: current, movedFrom: [] };
  }
  // A host map holding an accessor is refused outright: the value comes back
  // unchanged, and neither `Object.entries` nor a spread ever runs the getter.
  if (hasAccessor(hosts)) {
    return { value: current, movedFrom: [], refused: "accessor" };
  }
  if (!move) {
    return { value: current, movedFrom: [] };
  }
  const donors = Object.keys(hosts).filter(
    (hostName) => hostName !== name && rolesOf(ownData(hosts, hostName))?.includes("lane-runner") === true,
  );
  const stranded = donors.filter(
    (hostName) => rolesOf(ownData(hosts, hostName))?.every((role) => role === "lane-runner") === true,
  );
  if (stranded.length > 0) {
    return { value: current, movedFrom: [], stranded };
  }
  if (donors.length === 0) {
    return { value: current, movedFrom: [] };
  }
  const nextHosts = copyOwnDataOf(hosts) ?? {};
  for (const hostName of donors) {
    const rawHost = ownData(hosts, hostName);
    const { roleAliases, ...host } = copyOwnDataOf(rawHost) ?? {};
    const keptAliases = Object.entries(copyOwnDataOf(roleAliases) ?? {}).filter(
      ([role]) => role !== "lane-runner",
    );
    nextHosts[hostName] = {
      ...host,
      roles: (rolesOf(rawHost) ?? []).filter((role) => role !== "lane-runner"),
      ...(keptAliases.length > 0 ? { roleAliases: Object.fromEntries(keptAliases) } : {}),
    };
  }
  return {
    value: { ...(copyOwnDataOf(current) ?? {}), hosts: nextHosts },
    movedFrom: donors,
  };
}

/**
 * Role-alias keys the pre-write file held that the candidate no longer holds:
 * `(hostName, role)` pairs present before and absent after, sorted by host
 * name then role. An edit that removes a role (or a host) drops the alias
 * that named it, and the operator must see that without asking.
 */
function droppedRoleAliasesBetween(
  before: Readonly<Record<string, HostSection>> | undefined,
  after: Readonly<Record<string, HostSection>> | undefined,
): { readonly hostName: string; readonly role: HostRole }[] {
  const dropped: { readonly hostName: string; readonly role: HostRole }[] = [];
  if (before === undefined || after === undefined) {
    return dropped;
  }
  for (const [hostName, host] of Object.entries(before)) {
    const aliases = host.roleAliases;
    if (aliases === undefined) {
      continue;
    }
    const afterHost = Object.hasOwn(after, hostName) ? after[hostName] : undefined;
    for (const role of Object.keys(aliases)) {
      if (afterHost?.roleAliases === undefined) {
        dropped.push({ hostName, role: role as HostRole });
      } else if (!Object.hasOwn(afterHost.roleAliases, role)) {
        dropped.push({ hostName, role: role as HostRole });
      }
    }
  }
  return dropped.sort(
    (a, b) =>
      a.hostName.localeCompare(b.hostName) || a.role.localeCompare(b.role),
  );
}

/** The default confirmation: one stdin line, only an explicit y/yes writes. */
export function confirmFromStdin(out: CliIo): (question: string) => Promise<boolean> {
  return (question) =>
    new Promise<boolean>((resolve) => {
      out.stdout(`${question} `);
      const stdin = process.stdin;
      if (stdin.readableEnded) {
        out.stdout("\n");
        resolve(false);
        return;
      }
      let settled = false;
      let answer = "";
      const finish = (confirmed: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        stdin.removeListener("data", onData);
        stdin.removeListener("end", onEnd);
        stdin.removeListener("error", onError);
        stdin.pause();
        resolve(confirmed);
      };
      const decided = (): boolean => {
        const newline = answer.indexOf("\n");
        const line =
          newline === -1 ? answer.trim() : answer.slice(0, newline).trim();
        finish(/^y(?:es)?$/i.test(line));
        return true;
      };
      const onData = (chunk: Buffer | string): void => {
        answer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (answer.includes("\n")) {
          decided();
        }
      };
      const onEnd = (): void => {
        if (answer.trim() !== "") {
          decided();
          return;
        }
        finish(false);
      };
      const onError = (): void => finish(false);
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.on("error", onError);
      stdin.resume();
    });
}

/**
 * The runner draft flags can express: an opencode or agy runner with a port. `kind` and `agyMode` are the
 * resolved values; an acknowledgement is only ever copied from an agy entry whose mode stays the same.
 */
function runnerDraftFor(
  existing: HostSection | undefined,
  port: number | undefined,
  tunnelOffset: number | undefined,
  converting: boolean,
  kind: "opencode" | "agy",
  agyMode: "edit-only" | "full" | undefined,
): HostRunnerDraft | undefined {
  const runner = existing?.runner;
  const offset =
    tunnelOffset !== undefined
      ? tunnelOffset
      : existing?.runner?.tunnelOffset;
  const floor = converting && runner?.capabilities === undefined
    ? { capabilities: CONVERSION_ISOLATION_FLOOR }
    : {};
  const dialPort = port ?? runner?.port;
  if (dialPort === undefined) {
    return undefined;
  }
  const common = {
    port: dialPort,
    ...(offset !== undefined ? { tunnelOffset: offset } : {}),
    ...(runner?.authFile !== undefined ? { authFile: runner.authFile } : {}),
    ...(runner?.capabilities !== undefined
      ? { capabilities: runner.capabilities }
      : floor),
    ...(runner?.maxLanes !== undefined ? { maxLanes: runner.maxLanes } : {}),
    ...(runner?.gateSlot !== undefined ? { gateSlot: runner.gateSlot } : {}),
    ...(runner?.optional !== undefined ? { optional: runner.optional } : {}),
  };
  if (kind === "agy" && agyMode !== undefined) {
    return {
      kind: "agy",
      ...common,
      agyMode,
      ...(runner?.kind === "agy" &&
      runner.agyMode === agyMode &&
      runner.agyAcknowledgement !== undefined
        ? { agyAcknowledgement: runner.agyAcknowledgement }
        : {}),
    };
  }
  return { kind: "opencode", ...common };
}

/**
 * Every host key the diff could carry, from both sides: the candidate's hosts
 * and the current file's. The current text is parsed defensively — an invalid
 * or absent file contributes no keys, and its loader errors are screened by
 * `printErrors` instead.
 */
function currentHostKeys(currentText: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(currentText);
    return Object.keys(hostsOf(parsed) ?? {});
  } catch {
    return [];
  }
}

/** Replace every occurrence of a withheld key with its screened code. */
function screenHostKeysIn(
  text: string,
  keys: readonly string[],
): string {
  let screened = text;
  for (const key of keys) {
    const code = screenHostKey(key);
    if (code !== key) {
      screened = screened.split(key).join(code);
    }
  }
  return screened;
}

/**
 * The ONE screen every line the hosts command prints passes, on stdout and
 * stderr alike: every known host key is replaced by its screened code — which
 * withholds a secret-shaped key and a long opaque token run alike — then
 * every residual TOKEN-SHAPE run is put through the same test, and a line
 * still carrying secret-shaped text withholds the whole line (HN1 fix round
 * 2, finding 1). A line carrying no known key is still screened for secrets.
 */
function screenHostsLine(line: string, keys: readonly string[]): string {
  return screenErrorLine(screenTokenRunsIn(screenHostKeysIn(line, keys)));
}

const LONG_TOKEN_RUN = /[A-Za-z0-9]{20,}/g;

/**
 * The line-level TOKEN-SHAPE rule (HN1b fix round 2, finding 1): every
 * alphanumeric run of every printed line — wherever the text came from:
 * file, argv, descriptor, computed — is handed to `screenHostKey` itself, so
 * the replacement decision is the same long-token (or secret-shape) test the
 * host-key screen makes and the two cannot drift. Ordinary values — hostnames
 * like `solstice.lan`, paths, ports, role names, subcommand words — carry no
 * run long enough to be token-shaped and pass through untouched.
 */
function screenTokenRunsIn(line: string): string {
  return line.replace(LONG_TOKEN_RUN, (run) => screenHostKey(run));
}

/**
 * Every text a line must never carry: each key, the value of a `--flag=value`
 * argument, and every long opaque run inside either (a token embedded in a
 * path or an `alias@token` pair). Longest first, so a key that contains a
 * shorter one is replaced whole.
 */
function screenKeyTexts(keys: readonly string[]): readonly string[] {
  const texts = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string" || key === "") {
      continue;
    }
    const candidates = [key];
    if (key.startsWith("--") && key.includes("=")) {
      candidates.push(key.slice(key.indexOf("=") + 1));
    }
    for (const candidate of candidates) {
      if (candidate === "") {
        continue;
      }
      texts.add(candidate);
      for (const run of candidate.match(LONG_TOKEN_RUN) ?? []) {
        texts.add(run);
      }
    }
  }
  return [...texts].sort((a, b) => b.length - a.length);
}

/** Screen one line body; a withheld line keeps its own terminator. */
function screenHostsText(text: string, keys: readonly string[]): string {
  const terminated = text.endsWith("\n");
  const body = terminated ? text.slice(0, -1) : text;
  return `${screenHostsLine(body, keys)}${terminated ? "\n" : ""}`;
}

/** The hosts command's output: raw streams reach the operator only through it. */
export interface ScreenedHostsIo extends CliIo {
  /** The same screen for text that does not travel through stdout or stderr. */
  readonly screen: (text: string) => string;
  /**
   * Add strings a subcommand read later (a descriptor file's keys and string
   * leaves) to the screen's keys; every line printed afterwards is screened
   * against them too (HN1b fix round 1).
   */
  readonly addKeys: (keys: readonly string[]) => void;
  /**
   * Write one line that carries our own write digest. When `before` or
   * `after` is not a string, or `digest` fails `isWriteDigest(digest)`, no
   * byte is written to stdout, `hosts: invalid write digest\n` is written to
   * stderr, and `false` is returned. Otherwise the screened `before`, the
   * digest, and the screened `after` are written to stdout and `true` is
   * returned.
   */
  readonly stdoutDigest: (
    before: string,
    digest: WriteDigest,
    after: string,
  ) => boolean;
}

declare const writeDigestBrand: unique symbol;

/**
 * A sha256 digest our own code computed for an installation write — the
 * write receipt's digest, or the rename request's digest. It is the ONE kind
 * of value the hosts screen writes through unscreened: it is not operator
 * input, not file content and not a secret, and the frozen hosts-command
 * contract prints both digests in full. Every other 64-hex value — from a
 * config field, argv or the file — is still withheld by the token-shape
 * screen (HN1b fix round 2, finding 2: no general "64-hex is fine" rule).
 */
export type WriteDigest = string & {
  readonly [writeDigestBrand]: "sha256";
};

const WRITE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const INVALID_WRITE_DIGEST_LINE = "hosts: invalid write digest\n";

/** A write digest is exactly 64 lowercase hexadecimal characters. */
export function isWriteDigest(value: unknown): value is WriteDigest {
  return typeof value === "string" && WRITE_DIGEST_PATTERN.test(value);
}

/**
 * Copy a runtime string list without reading through accessors. Holes and
 * getter-backed elements are skipped; a hostile array cannot make the hosts
 * output wrapper throw or run a getter.
 */
function copyStringList(items: unknown): string[] {
  let length: number;
  try {
    if (!Array.isArray(items)) {
      return [];
    }
    length = items.length;
  } catch {
    return [];
  }
  const copied: string[] = [];
  for (let index = 0; index < length; index += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(items, index);
    } catch {
      continue;
    }
    if (descriptor === undefined || !("value" in descriptor)) {
      continue;
    }
    if (typeof descriptor.value === "string") {
      copied.push(descriptor.value);
    }
  }
  return copied;
}

/**
 * The ONE output wrapper of the hosts command. Every line written through it,
 * on stdout and stderr alike, is split on `\n` (newlines kept) and passes the
 * one hosts line screen with `keys`: every host key of the installation file
 * and every argv token. A known key — a secret-shaped one or a long opaque
 * token run — is replaced by its screened code, and a line still carrying
 * secret-shaped text is withheld whole. `hostsCommand` wraps once; handlers
 * and helpers get only the wrapped io, so no print site can forget the screen.
 */
export function screenedHostsIo(
  io: CliIo,
  keys: readonly string[],
): ScreenedHostsIo {
  const known: string[] = copyStringList(keys);
  let texts = screenKeyTexts(known);
  const addKeys = (added: readonly string[]): void => {
    known.push(...copyStringList(added));
    texts = screenKeyTexts(known);
  };
  const screen = (text: string): string => {
    if (typeof text !== "string") {
      return "";
    }
    return text
      .split(/(?<=\n)/)
      .map((piece) => screenHostsText(piece, texts))
      .join("");
  };
  return {
    screen,
    addKeys,
    stdoutDigest: (before, digest, after) => {
      if (
        typeof before !== "string" ||
        typeof after !== "string" ||
        !isWriteDigest(digest)
      ) {
        io.stderr(screenHostsText(INVALID_WRITE_DIGEST_LINE, texts));
        return false;
      }
      io.stdout(screenHostsText(before, texts));
      io.stdout(digest);
      io.stdout(screenHostsText(after, texts));
      return true;
    },
    stdout: (text) => {
      if (typeof text !== "string") {
        return;
      }
      for (const piece of text.split(/(?<=\n)/)) {
        io.stdout(screenHostsText(piece, texts));
      }
    },
    stderr: (text) => {
      if (typeof text !== "string") {
        return;
      }
      for (const piece of text.split(/(?<=\n)/)) {
        io.stderr(screenHostsText(piece, texts));
      }
    },
  };
}

/**
 * Every non-array own enumerable object key AND every string leaf of the
 * installation file (HN1b fix round 1): host keys and any key under one,
 * plus the string values the file carries — an `sshAlias`, a worktree root,
 * a capability name — so a long opaque token run inside a value is screened
 * like one inside a key. The walk is bounded (depth 8 and at most 2000
 * visited nodes, key inspections, and collected strings), skips accessors
 * without running them, and never throws.
 */
const INSTALLATION_WALK_MAX_DEPTH = 8;
const INSTALLATION_WALK_MAX_NODES = 2000;

/**
 * Collect every non-array own enumerable object key and every string value
 * within the installation walk's depth and size bounds. Property getters are
 * skipped without being invoked, cycles are visited once, and hostile proxy
 * traps are contained.
 */
export function installationKeys(value: unknown): readonly string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  let visited = 0;
  let inspected = 0;
  const pending: Array<{ node: unknown; depth: number }> = [
    { node: value, depth: 0 },
  ];
  while (pending.length > 0 && visited < INSTALLATION_WALK_MAX_NODES) {
    const next = pending.pop();
    if (next === undefined) {
      continue;
    }
    const { node, depth } = next;
    visited += 1;
    if (depth > INSTALLATION_WALK_MAX_DEPTH) {
      continue;
    }
    if (typeof node === "string") {
      if (found.length < INSTALLATION_WALK_MAX_NODES) {
        found.push(node);
      }
      continue;
    }
    if (typeof node !== "object" || node === null) {
      continue;
    }
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    let isArray: boolean;
    let keys: string[];
    try {
      isArray = Array.isArray(node);
      keys = Object.keys(node);
    } catch {
      // An exotic object that refuses enumeration: keep what we have.
      continue;
    }
    for (
      let index = 0;
      index < keys.length &&
      inspected < INSTALLATION_WALK_MAX_NODES &&
      found.length < INSTALLATION_WALK_MAX_NODES;
      index += 1
    ) {
      inspected += 1;
      const key = keys[index];
      if (!isArray && typeof key === "string") {
        found.push(key);
      }
      if (
        depth < INSTALLATION_WALK_MAX_DEPTH &&
        pending.length < INSTALLATION_WALK_MAX_NODES
      ) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(node, key);
        } catch {
          continue;
        }
        if (descriptor === undefined || !("value" in descriptor)) {
          continue;
        }
        const child = descriptor.value;
        if (
          typeof child === "string" ||
          (typeof child === "object" && child !== null)
        ) {
          pending.push({ node: child, depth: depth + 1 });
        }
      }
    }
  }
  return found;
}

/** Diff the file as it sits against the candidate as the write would put it. */
export function printDiff(
  out: CliIo,
  currentText: string,
  candidate: HostDraftCandidate,
): void {
  const diff = renderInstallationDiff(
    diffInstallationText(
      currentText,
      serialiseInstallationCandidate(candidate),
    ),
  );
  if (diff === "") {
    out.stdout("no changes\n");
    return;
  }
  // Every host key on either side is screened the same way, for edit and for
  // remove alike, and each line passes the one hosts screen (HN1 fix round
  // 1, finding 2; round 2, finding 1).
  const keys = [
    ...new Set([...Object.keys(candidate.hosts), ...currentHostKeys(currentText)]),
  ];
  const screened = diff
    .split("\n")
    .map((line) => screenHostsLine(line, keys))
    .join("\n");
  out.stdout(`${screened}\n`);
}

/** Probe, diff, confirm, then the compare-and-swap write. */
export async function confirmAndWrite(
  file: string,
  read: InstallationFileRead,
  candidate: HostDraftCandidate,
  args: { readonly yes: boolean },
  out: CliIo,
  options: {
    readonly confirm?: (question: string) => Promise<boolean>;
    readonly write?: typeof writeInstallation;
  },
): Promise<number> {
  const currentText = read.status === "read" ? read.text : "";
  printDiff(out, currentText, candidate);
  if (!args.yes) {
    const confirm = options.confirm ?? confirmFromStdin(out);
    if (!(await confirm(`write ${file} with this change? [y/N]`))) {
      out.stderr("not confirmed; nothing was written\n");
      return 1;
    }
  }
  const write = options.write ?? writeInstallation;
  const result = await write({
    file,
    candidate,
    expectedHash: readHashOf(read),
  });
  if (result.status === "refused") {
    printErrors(out, result.errors);
    out.stderr("nothing was written\n");
    return 1;
  }
  return printWriteReceipt(out, file, result.hash) ? 0 : 1;
}

/**
 * The write receipt. A malformed hash is refused with one fixed line before
 * anything reaches stdout. Through the hosts wrapper the branded digest — and
 * only it — travels unscreened, while the path and the fixed words around it
 * pass the one line screen. A caller whose io has no wrapper (seats, policy)
 * has no screen to bypass and prints the line as before.
 */
function printWriteReceipt(out: CliIo, file: string, hash: unknown): boolean {
  if (!isWriteDigest(hash)) {
    out.stderr(INVALID_WRITE_DIGEST_LINE);
    return false;
  }
  const wrapped = out as Partial<ScreenedHostsIo>;
  if (typeof wrapped.stdoutDigest === "function") {
    return wrapped.stdoutDigest(`written ${file} (sha256 `, hash, ")\n");
  }
  out.stdout(`written ${file} (sha256 ${hash})\n`);
  return true;
}

async function writeHost(
  mode: "add" | "edit",
  args: HostsArgs,
  file: string,
  out: ScreenedHostsIo,
  options: HostsCliOptions,
): Promise<number> {
  const name = args.name;
  if (name === undefined || name.trim() === "") {
    out.stderr(`hosts ${mode} requires a host name\n${HOSTS_HELP}\n`);
    return 2;
  }
  if (name.length > MAX_HOST_NAME_ARGUMENT_LENGTH) {
    out.stderr(`${HOST_NAME_TOO_LONG}\n`);
    return 1;
  }
  if (hostNameHasSecretShape(name)) {
    out.stderr(`${HOST_NAME_SECRET_REFUSAL}\n`);
    return 1;
  }
  if (!isValidHostName(name)) {
    // The same rule the loader applies to v2 host-map keys, refused at the
    // boundary before anything is drafted.
    out.stderr(
      `hosts ${mode}: '${screenHostKey(name)}' is not a valid host name (identifier-shaped, no '..')\n${HOSTS_HELP}\n`,
    );
    return 2;
  }
  if (args.sshAlias !== undefined && !isSafeSshHost(args.sshAlias)) {
    // The value never appears in the message: an alias is operator input.
    out.stderr(
      `hosts.${screenHostKey(name)}.sshAlias: must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option\n${HOSTS_HELP}\n`,
    );
    return 2;
  }
  // The descriptor path: the file carries the port, worktree root, runner
  // and capabilities; the operator still supplies the alias and the roles.
  let descriptor: HostDescriptor | undefined;
  if (args.fromDescriptor !== undefined) {
    if (args.runnerKind !== undefined || args.agyMode !== undefined) {
      out.stderr(
        `hosts add --from-descriptor: --runner and --agy-mode cannot be combined with it\n${HOSTS_HELP}\n`,
      );
      return 2;
    }
    if (args.port !== undefined || args.worktreeRoot !== undefined) {
      out.stderr(
        `hosts add --from-descriptor: the descriptor carries the worktree root and the port; --worktree-root and --port cannot be given with it\n${HOSTS_HELP}\n`,
      );
      return 2;
    }
    let text: string;
    try {
      text = await readFile(args.fromDescriptor, "utf8");
    } catch {
      out.stderr(
        // The operator-supplied path can be a credential path; nothing from it appears here.
        "hosts add --from-descriptor: the host descriptor file could not be read\n",
      );
      return 1;
    }
    let descriptorValue: unknown;
    try {
      descriptorValue = JSON.parse(text);
    } catch {
      out.stderr(
        "hosts add --from-descriptor: the descriptor file is not JSON\n",
      );
      return 1;
    }
    // The descriptor's keys and string leaves join the screen before any
    // error or echo can carry one of its values (HN1b fix round 1).
    out.addKeys(installationKeys(descriptorValue));
    const parsed = parseHostDescriptor(descriptorValue);
    if (!parsed.ok) {
      out.stderr("the descriptor is refused:\n");
      printErrors(out, parsed.errors);
      return 1;
    }
    descriptor = parsed.descriptor;
  }
  if (
    mode === "add" &&
    args.worktreeRoot === undefined &&
    descriptor === undefined
  ) {
    out.stderr(
      `hosts add requires --worktree-root <path> or --from-descriptor <file>\n${HOSTS_HELP}\n`,
    );
    return 2;
  }
  const state = await readInstallationState(file);
  if (state.status === "unreadable") {
    out.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "invalid") {
    out.stderr(
      `the installation file is invalid; fix it by hand before changing hosts:\n`,
    );
    printErrors(out, state.errors);
    return 1;
  }
  const converting = state.status === "v1";
  if (converting && mode === "add") {
    out.stdout(
      "converting the schema version 1 file to version 2: the v1 runner, worktree, reviewer and shelf sections do not carry over, and neither do their seats — add seats with init or by hand before the next dispatch\n",
    );
  }
  const existing =
    state.status === "v2" ? state.installation.hosts?.[name] : undefined;
  if (mode === "edit" && existing === undefined) {
    // The engine reports the same fact for a v1 or absent file; name it here.
    out.stderr(
      `hosts.${screenHostKey(name)}: not in the installation file; adding is a separate mode\n`,
    );
    return 1;
  }
  if (
    mode === "edit" &&
    args.sshAlias !== undefined &&
    existing?.transport === "local"
  ) {
    out.stderr(
      `hosts.${screenHostKey(name)}: the entry's transport is local; --ssh changes an ssh host's alias\n`,
    );
    return 2;
  }

  const roles = args.roles.length > 0 ? args.roles : undefined;
  const kind = args.runnerKind ?? existing?.runner?.kind ?? "opencode";
  const agyMode =
    kind === "agy"
      ? (args.agyMode ?? (existing?.runner?.kind === "agy" ? existing.runner.agyMode : undefined))
      : undefined;
  if (args.runnerKind !== undefined || args.agyMode !== undefined) {
    let refusal: string | undefined;
    if (args.port === undefined && existing?.runner?.port === undefined) {
      refusal = "--port is required: there is no runner to change";
    } else if (kind === "opencode" && args.agyMode !== undefined) {
      refusal = "--agy-mode applies only to an agy runner";
    } else if (kind === "agy" && agyMode === undefined) {
      refusal = "--runner agy requires --agy-mode edit-only|full";
    }
    if (refusal !== undefined) {
      out.stderr(`hosts ${mode}: ${refusal}\n${HOSTS_HELP}\n`);
      return 2;
    }
  }
  const runner: HostRunnerDraft | undefined =
    descriptor !== undefined
      ? {
          kind: "opencode",
          port: descriptor.port,
          ...(descriptor.capabilities !== undefined
            ? { capabilities: descriptor.capabilities }
            : converting && mode === "add"
              ? { capabilities: CONVERSION_ISOLATION_FLOOR }
              : {}),
        }
      : runnerDraftFor(existing, args.port, args.tunnelOffset, converting && mode === "add", kind, agyMode);
  // With --role-alias flags the supplied aliases merge over the entry's
  // existing aliases filtered to the target roles: a named role updates while
  // untouched aliases on kept roles are preserved. Without the flag the field
  // is left undefined so the engine inherits and prunes the entry's aliases.
  let roleAliases: Record<string, string> | undefined;
  if (args.roleAliasFlags.length > 0) {
    const targetRoles = roles ?? [...(existing?.roles ?? ["lane-runner"])];
    const merged: Record<string, string> = {};
    if (mode === "edit" && existing?.roleAliases !== undefined) {
      for (const [role, alias] of Object.entries(existing.roleAliases)) {
        if (targetRoles.includes(role as HostRole)) {
          merged[role] = alias;
        }
      }
    }
    for (const [role, alias] of args.roleAliasFlags) {
      merged[role] = alias;
    }
    roleAliases = merged;
  }
  const input: HostDraftInput = {
    name,
    transport:
      existing?.transport ?? (args.sshAlias === undefined ? "local" : "ssh"),
    ...(args.sshAlias !== undefined
      ? { sshAlias: args.sshAlias }
      : existing?.transport === "ssh" && existing.sshAlias !== undefined
        ? { sshAlias: existing.sshAlias }
        : {}),
    ...(args.container !== undefined ? { container: args.container } : {}),
    worktreeRoot:
      descriptor?.worktreeRoot ?? args.worktreeRoot ?? existing?.worktreeRoot ?? "",
    ...(existing?.tmpDir !== undefined ? { tmpDir: existing.tmpDir } : {}),
    roles: roles ?? [...(existing?.roles ?? ["lane-runner"])],
    ...(roleAliases !== undefined ? { roleAliases } : {}),
    ...(runner !== undefined ? { runner } : {}),
  };
  const drafted = draftHost(input);
  if (!drafted.ok) {
    // The draft errors name the host being drafted; its key is screened here
    // too, so a key the screen withholds (secret-shaped or a long opaque
    // token run) never reaches the operator (HN1 fix round 2, finding 1).
    printErrors(out, drafted.errors, [
      name,
      ...currentHostKeys(state.read.status === "read" ? state.read.text : ""),
    ]);
    return 1;
  }
  const draft = drafted.draft;

  let current: unknown;
  if (state.status === "v1") {
    current = mode === "add" ? convertV1File(state.installation) : undefined;
  } else if (state.status === "v2") {
    current = state.value;
  }
  let movedFrom: readonly string[] = [];
  if (draft.host.roles.includes("lane-runner")) {
    const moved = moveLaneRunnerRole(current, name, args.moveLaneRunner === true);
    if (moved.refused !== undefined) {
      out.stderr(
        "hosts: the installation's host map carries an accessor property; nothing was written\n",
      );
      return 1;
    }
    if (moved.stranded !== undefined) {
      out.stderr(
        `hosts ${mode}: --move-lane-runner would leave ${moved.stranded
          .map((key) => screenHostKey(key))
          .join(", ")} with no role; nothing was written\n`,
      );
      return 1;
    }
    current = moved.value;
    movedFrom = moved.movedFrom;
  }

  const validated = validateHostDraft(current, draft, mode);
  if (!validated.ok) {
    out.stderr("the loader refuses this change:\n");
    printErrors(
      out,
      validated.errors,
      validated.candidate === undefined
        ? [name]
        : [
            ...new Set([
              ...Object.keys(validated.candidate.hosts),
              name,
              ...currentHostKeys(
                state.read.status === "read" ? state.read.text : "",
              ),
            ]),
          ],
    );
    if (validated.candidate !== undefined) {
      printDiff(
        out,
        state.read.status === "read" ? state.read.text : "",
        validated.candidate,
      );
    }
    return 1;
  }
  const candidate = validated.candidate;

  // A verifier host must see the lane-runner's worktree root; the candidate
  // is the post-apply file, so a role moved in this same write counts.
  const laneRunnerName = resolveInstallationHostForRole(
    validated.installation,
    "lane-runner",
  );
  const laneRunnerHost =
    laneRunnerName !== undefined
      ? validated.installation.hosts?.[laneRunnerName]
      : undefined;
  const spec = {
    ...hostProbeSpecFromDraft(draft),
    ...(draft.host.roles.includes("verifier") &&
    laneRunnerName !== undefined &&
    laneRunnerHost !== undefined
      ? {
          laneRunnerWorktreeRoot: {
            hostName: laneRunnerName,
            worktreeRoot: laneRunnerHost.worktreeRoot,
          },
        }
      : {}),
  };
  const executor = options.probeExecutor ?? createNodeDoctorExecutor();
  const lines = await probeHost(spec, executor);
  for (const line of lines) {
    // The probe lines name the host; a key the screen withholds is never
    // echoed (HN1 fix round 1, finding 1).
    out.stdout(`${screenHostsLine(formatDoctorLine(line), [name])}\n`);
  }
  if (hostProbesHaveFailure(lines)) {
    out.stderr("refused: a probe reported FAIL; nothing was written\n");
    return 1;
  }
  // The probe beats the descriptor's claim: the only claim the probe can
  // measure is the runner tool's version, and the file carries no version
  // field, so the claim is never written. Neither value is printed — the
  // descriptor's value is untrusted file content, the measured one already
  // sits on the probe line above.
  if (descriptor !== undefined) {
    const versionLine = lines.find((line) => line.check === "version-opencode");
    if (versionLine !== undefined) {
      if (versionLine.status === "UNKNOWN") {
        out.stdout(
          "the descriptor's claimed opencode version could not be measured; the claim is not written\n",
        );
      } else if (versionLine.status === "PASS") {
        const prefix = "opencode: version ";
        if (versionLine.detail.startsWith(prefix)) {
          const measured = versionLine.detail.slice(prefix.length);
          if (measured !== descriptor.tools[0].version) {
            out.stdout(
              "the descriptor's claimed opencode version does not match the measured one; the measured version stands\n",
            );
          }
        }
      }
    }
  }
  if (movedFrom.length > 0) {
    out.stdout(
      `lanes now run on ${screenHostKey(name)} (the lane-runner role moved from ${movedFrom
        .map((key) => screenHostKey(key))
        .join(", ")})\n`,
    );
  }
  // An edit that removes a role (or a host) can silently drop the role alias
  // that named it; under --yes there is no diff-confirm step, so the dropped
  // aliases are named here, on stdout, one line, ids only.
  const dropped = droppedRoleAliasesBetween(
    state.status === "v2" ? state.installation.hosts : undefined,
    validated.installation.hosts,
  );
  if (args.yes && dropped.length > 0) {
    out.stdout(
      `dropped role alias: ${dropped
        .map((d) => `hosts.${screenHostKey(d.hostName)}.roleAliases.${d.role}`)
        .join(", ")}\n`,
    );
  }
  return confirmAndWrite(file, state.read, candidate, args, out, options);
}

async function removeHost(
  args: HostsArgs,
  file: string,
  out: CliIo,
  options: HostsCliOptions,
): Promise<number> {
  const name = args.name;
  if (name === undefined || name.trim() === "") {
    out.stderr(`hosts remove requires a host name\n${HOSTS_HELP}\n`);
    return 2;
  }
  const state = await readInstallationState(file);
  if (state.status === "unreadable") {
    out.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "absent") {
    out.stderr("no installation file; there is no host to remove\n");
    return 1;
  }
  if (state.status === "invalid") {
    out.stderr(
      "the installation file is invalid; fix it by hand before changing hosts:\n",
    );
    printErrors(out, state.errors);
    return 1;
  }
  if (state.status === "v1") {
    out.stderr(
      "the installation file is schema version 1 and has no named hosts; the first hosts add converts it\n",
    );
    return 1;
  }
  const hosts = state.installation.hosts ?? {};
  const host = Object.hasOwn(hosts, name) ? hosts[name] : undefined;
  if (host === undefined) {
    out.stderr(`hosts.${screenHostKey(name)}: not in the installation file\n`);
    return 1;
  }
  if (host.roles.includes("orchestrator")) {
    out.stderr(
      `hosts.${screenHostKey(name)} holds the orchestrator role, and an installation needs exactly one orchestrator host; move the role to another host first (hosts edit)\n`,
    );
    return 1;
  }
  const otherLaneRunner = Object.entries(hosts).find(
    ([hostName, entry]) =>
      hostName !== name && entry.roles.includes("lane-runner"),
  );
  if (host.roles.includes("lane-runner") && otherLaneRunner === undefined) {
    out.stderr(
      `hosts.${screenHostKey(name)} is the last lane-runner host; move the lane-runner role to another host before removing it\n`,
    );
    return 1;
  }

  // Live work: an attempt recorded on this host that has not released its
  // capacity, or an active reservation naming it, keeps the host in place.
  // Read-only: the check must leave the state directory as it found it.
  const attempts = new AttemptRepositoryAdapter({ stateDir: options.stateDir, readOnly: true });
  const journal = new ExecutionJournalAdapter({ stateDir: options.stateDir, readOnly: true });
  const liveAttempts = (await attempts.listAllAttempts()).filter(
    (attempt) =>
      attempt.runner?.hostName === name &&
      !CAPACITY_RELEASE_STATES.includes(attempt.state),
  );
  if (liveAttempts.length > 0) {
    for (const attempt of liveAttempts) {
      out.stderr(
        `${screenHostsLine(`attempt ${attempt.id} is ${attempt.state} on ${name}`, [name])}\n`,
      );
    }
    out.stderr(
      `${screenHostsLine(`hosts.${name} has live work; nothing was removed`, [name])}\n`,
    );
    return 1;
  }
  const reservations = await journal.listActiveReservations(name);
  if (reservations.length > 0) {
    for (const reservation of reservations) {
      out.stderr(
        `${screenHostsLine(`reservation ${reservation.id} holds a slot for attempt ${reservation.attemptId} on ${name}`, [name])}\n`,
      );
    }
    out.stderr(
      `${screenHostsLine(`hosts.${name} has live work; nothing was removed`, [name])}\n`,
    );
    return 1;
  }

  if (host.runner !== undefined && host.transport === "ssh") {
    const forwardPort =
      host.runner.port + (host.runner.tunnelOffset ?? 1);
    out.stdout(
      `note: a leftover ssh -f -N forward for this host may still listen on 127.0.0.1:${forwardPort}; find it with pgrep -f 'ssh .*-L 127.0.0.1:${forwardPort}' and kill the pid\n`,
    );
  }

  const remaining: Record<string, HostSection> = { ...hosts };
  delete remaining[name];
  const candidate: HostDraftCandidate = {
    schemaVersion: 2 as const,
    ...(state.value as Readonly<Record<string, unknown>>),
    hosts: remaining,
  };
  if (
    host.transport === "ssh" &&
    Object.values(remaining).every((entry) => entry.transport !== "ssh")
  ) {
    out.stdout(
      "the installation is single-machine again: no host is reached over ssh\n",
    );
  }
  return confirmAndWrite(file, state.read, candidate, args, out, options);
}

/** The one stderr line for a rename refusal reason; never echoes a name. */
function renameRefusalLine(reason: PlanHostRenameReason): string {
  switch (reason) {
    case "name-too-long":
      return HOST_NAME_TOO_LONG;
    case "secret-new-name":
      return HOST_NAME_SECRET_REFUSAL;
    case "invalid-new-name":
      return "hosts rename: the new host name is not a valid host name";
    case "same-name":
      return "hosts rename: the new name is the same as the current name";
    case "missing":
      return "hosts rename: no host has that name";
    case "exists":
      return "hosts rename: the new name is already a host";
    case "not-v2":
      return "installation: not a schema version 2 file";
    case "hosts-not-object":
    case "not-object":
      return "installation: invalid";
    case "unreadable":
      return "installation: unreadable";
  }
}

/**
 * `fleet-v2 hosts rename <old> <new>`: rewrite one host key through the
 * compare-and-swap write, so a key the loader refuses for secret-shaped text
 * can be renamed. It reads the raw file (no parse), plans the rename on the
 * value, confirms, and writes under `<file>.lock`. The old key is never
 * echoed: only `host:<12 hex>` of it appears.
 */
async function renameHost(
  args: HostsArgs,
  file: string,
  out: CliIo,
  options: HostsCliOptions,
): Promise<number> {
  const oldName = args.name;
  const newName = args.newName;
  if (oldName === undefined || newName === undefined) {
    out.stderr(
      `hosts rename requires the current name and the new name\n${HOSTS_HELP}\n`,
    );
    return 2;
  }
  const read = await readInstallationFile(file);
  if (read.status === "unreadable") {
    out.stderr("installation: unreadable\n");
    return 1;
  }
  if (read.status === "absent") {
    out.stderr("installation: absent\n");
    return 1;
  }
  if (read.value === undefined) {
    out.stderr("installation: invalid\n");
    return 1;
  }
  const planned = planHostRename(read.value, oldName, newName);
  if (!planned.ok) {
    out.stderr(
      `${screenHostsLine(renameRefusalLine(planned.reason), [oldName])}\n`,
    );
    return 1;
  }
  const screened = `host:${sha256Of(oldName).slice(0, 12)}`;
  const digest = sha256Of(
    JSON.stringify({ expectedHash: read.hash, newName, oldName }),
  );
  if (!isWriteDigest(digest)) {
    out.stderr(INVALID_WRITE_DIGEST_LINE);
    return 1;
  }
  if (!args.yes) {
    const confirm = options.confirm ?? confirmFromStdin(out);
    if (!(await confirm(
        `rename host ${screened} to ${screenHostKey(newName)}? [y/N]`,
      ))) {
      out.stderr("not confirmed; nothing was written\n");
      return 1;
    }
  }
  const result = await writeInstallation({
    file,
    candidate: planned.candidate,
    expectedHash: read.hash,
  });
  if (result.status === "refused") {
    out.stderr(`installation: ${result.reason}\n`);
    return 1;
  }
  // Our own digest of our own rename request — not operator input, not file
  // content — written through the same branded path as the write receipt,
  // which the frozen hosts-command contract prints in full (F96-8).
  const wrapped = out as Partial<ScreenedHostsIo>;
  if (typeof wrapped.stdoutDigest === "function") {
    if (
      !wrapped.stdoutDigest(
        `renamed host ${screened} to ${screenHostKey(newName)} request:`,
        digest,
        "\n",
      )
    ) {
      return 1;
    }
  } else {
    out.stdout(
      `renamed host ${screened} to ${screenHostKey(newName)} request:${digest}\n`,
    );
  }
  return 0;
}

async function listHosts(file: string, out: CliIo): Promise<number> {
  const state = await readInstallationState(file);
  if (state.status === "unreadable") {
    out.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "invalid") {
    out.stderr("the installation file is invalid; fix it by hand:\n");
    printErrors(out, state.errors);
    return 1;
  }
  if (state.status === "absent") {
    out.stdout("no installation file\n");
    return 0;
  }
  if (state.status === "v1") {
    out.stdout(
      "the installation file is schema version 1; it has no named hosts, and the first hosts add converts it to version 2\n",
    );
    return 0;
  }
  const hosts = state.installation.hosts ?? {};
  const names = [...Object.keys(hosts)].sort((a, b) => a.localeCompare(b));
  if (names.length === 0) {
    out.stdout("no hosts are configured\n");
    return 0;
  }
  for (const name of names) {
    const host = hosts[name];
    const parts = [
      // Every line passes the one hosts screen: the raw key is replaced by
      // its screened code there, so a secret-shaped key or a long opaque
      // token run is never echoed, even from a file that parsed (HN1 fix
      // round 1, finding 1; round 2, finding 1).
      name,
      host.transport,
      ...(host.sshAlias !== undefined
        ? [`alias ${host.sshAlias}`]
        : []),
      `roles: ${host.roles.join(", ")}`,
      `worktree-root: ${host.worktreeRoot}`,
      ...(host.tmpDir !== undefined
        ? [`tmp-dir: ${host.tmpDir}`]
        : []),
      ...(host.runner !== undefined
        ? [`runner: ${host.runner.kind}, port ${host.runner.port}`]
        : []),
    ];
    out.stdout(`${screenHostsLine(parts.join("  "), names)}\n`);
  }
  return 0;
}

/**
 * The refusal when a role resolves to more than one host: plain operator text
 * naming the role and telling the operator how to proceed. Host names pass
 * through the one host-key screen; the role name is a fixed enum value.
 */
export function formatRoleAmbiguousRefusal(
  role: HostRole,
  hostNames?: readonly string[],
): string {
  const suffix =
    hostNames !== undefined && hostNames.length > 0
      ? ` (${hostNames.map((key) => screenHostKey(key)).join(", ")})`
      : "";
  return `hosts: role '${role}' is held by more than one host${suffix}; name the host explicitly (fleet-v2 hosts show <name>)`;
}

/**
 * `hosts show [<name>] [--role <role>]`: the host table for every host, one
 * named host, or the host holding a role. Like `list` this reads the file and
 * mutates nothing; a role held by several hosts is refused until the
 * operator names the host explicitly.
 */
async function showHosts(
  args: HostsArgs,
  file: string,
  out: ScreenedHostsIo,
): Promise<number> {
  let state: InstallationState;
  try {
    state = await readInstallationState(file);
  } catch {
    out.stderr("installation: unknown (unreadable)\n");
    return 1;
  }
  if (state.status === "unreadable") {
    out.stderr("installation: unknown (unreadable)\n");
    return 1;
  }
  if (state.status === "absent") {
    out.stderr("installation: absent\n");
    return 1;
  }
  if (state.status === "v1") {
    out.stderr("installation.hosts: schema version 1 has no hosts section\n");
    return 1;
  }
  if (state.status === "invalid") {
    out.stderr("the installation file is invalid; fix it by hand:\n");
    printErrors(out, state.errors);
    return 1;
  }
  const hosts = state.installation.hosts ?? {};
  const names = [...Object.keys(hosts)].sort((a, b) => a.localeCompare(b));
  if (names.length > 256) {
    out.stderr("hosts show: host count exceeds maximum (256)\n");
    return 1;
  }
  if (args.showRole !== undefined) {
    const role = args.showRole;
    const holding = names.filter((name) => {
      const host = hosts[name];
      return Array.isArray(host?.roles) && host.roles.includes(role);
    });
    if (holding.length === 0) {
      out.stderr(`hosts: no host holds the ${role} role\n`);
      return 1;
    }
    if (holding.length > 1) {
      out.stderr(`${formatRoleAmbiguousRefusal(role, holding)}\n`);
      return 1;
    }
    return printHostTable(out, [holding[0] as string], hosts);
  }
  if (args.name !== undefined) {
    if (!isValidHostName(args.name)) {
      // The operator-supplied name never appears in the message.
      out.stderr(
        `hosts show: that name is not a valid host name (identifier-shaped, no '..')\n${HOSTS_HELP}\n`,
      );
      return 2;
    }
    if (!Object.hasOwn(hosts, args.name)) {
      out.stderr(
        `hosts.${screenHostKey(args.name)}: not in the installation file\n`,
      );
      return 1;
    }
    return printHostTable(out, [args.name], hosts);
  }
  if (names.length === 0) {
    out.stdout("no hosts are configured\n");
    return 0;
  }
  return printHostTable(out, names, hosts);
}

/** The hosts show table: one aligned row per named host, in that order. */
function printHostTable(
  out: ScreenedHostsIo,
  names: readonly string[],
  hosts: Readonly<Record<string, HostSection>>,
): number {
  const rows = names.map((name) => {
    const host = hosts[name];
    const runner = host.runner;
    const tunnelOffset = runner?.tunnelOffset ?? 1;
    const rank = runner === undefined ? "-" : String(resolveRunnerRank(runner));
    const availability =
      runner === undefined ? "-" : resolveRunnerAvailability(runner);
    const dialPort =
      runner === undefined
        ? "-"
        : host.transport === "ssh"
          ? String(runner.port + tunnelOffset)
          : String(runner.port);
    const alias = host.sshAlias ?? "-";
    const container = host.container ?? "-";
    const roleAliases =
      host.roleAliases === undefined ||
      Object.keys(host.roleAliases).length === 0
        ? "-"
        : Object.entries(host.roleAliases)
            .map(([role, alias]) => `${role}=${alias}`)
            .join(", ");
    return {
      name,
      transport: host.transport,
      alias,
      container,
      roles: host.roles.join(", "),
      roleAliases,
      runner:
        runner === undefined
          ? "-"
          : `${runner.kind}, port ${runner.port}`,
      tunnelOffset:
        runner === undefined ? "-" : String(runner.tunnelOffset ?? 1),
      dialPort,
      auth: runner?.authFile !== undefined ? "configured" : "-",
      optional: runner === undefined ? "-" : String(runner.optional ?? false),
      rank,
      availability,
    };
  });
  const widths = {
    name: Math.max("HOST".length, ...rows.map((r) => r.name.length)),
    transport: Math.max("TRANSPORT".length, ...rows.map((r) => r.transport.length)),
    alias: Math.max("SSH".length, ...rows.map((r) => r.alias.length)),
    container: Math.max("CONTAINER".length, ...rows.map((r) => r.container.length)),
    roles: Math.max("ROLES".length, ...rows.map((r) => r.roles.length)),
    roleAliases: Math.max("ROLE_ALIASES".length, ...rows.map((r) => r.roleAliases.length)),
    runner: Math.max("RUNNER".length, ...rows.map((r) => r.runner.length)),
    tunnelOffset: Math.max("TUNNEL_OFFSET".length, ...rows.map((r) => r.tunnelOffset.length)),
    dialPort: Math.max("DIAL_PORT".length, ...rows.map((r) => r.dialPort.length)),
    auth: Math.max("AUTH".length, ...rows.map((r) => r.auth.length)),
    optional: Math.max("OPTIONAL".length, ...rows.map((r) => r.optional.length)),
    rank: Math.max("RANK".length, ...rows.map((r) => r.rank.length)),
    availability: Math.max("AVAILABILITY".length, ...rows.map((r) => r.availability.length)),
  };
  const header = [
    "HOST".padEnd(widths.name),
    "TRANSPORT".padEnd(widths.transport),
    "SSH".padEnd(widths.alias),
    "CONTAINER".padEnd(widths.container),
    "ROLES".padEnd(widths.roles),
    "ROLE_ALIASES".padEnd(widths.roleAliases),
    "RUNNER".padEnd(widths.runner),
    "TUNNEL_OFFSET".padEnd(widths.tunnelOffset),
    "DIAL_PORT".padEnd(widths.dialPort),
    "AUTH".padEnd(widths.auth),
    "OPTIONAL".padEnd(widths.optional),
    "RANK".padEnd(widths.rank),
    "AVAILABILITY".padEnd(widths.availability),
  ].join("  ");
  out.stdout(`${header}\n`);
  for (const row of rows) {
    out.stdout(
      [
        row.name.padEnd(widths.name),
        row.transport.padEnd(widths.transport),
        row.alias.padEnd(widths.alias),
        row.container.padEnd(widths.container),
        row.roles.padEnd(widths.roles),
        row.roleAliases.padEnd(widths.roleAliases),
        row.runner.padEnd(widths.runner),
        row.tunnelOffset.padEnd(widths.tunnelOffset),
        row.dialPort.padEnd(widths.dialPort),
        row.auth.padEnd(widths.auth),
        row.optional.padEnd(widths.optional),
        row.rank.padEnd(widths.rank),
        row.availability.padEnd(widths.availability),
      ].join("  ") + "\n",
    );
  }
  return 0;
}

type DaemonAction = "install" | "show" | "uninstall";

interface DaemonCommandArgs {
  readonly action: DaemonAction;
  readonly apply: boolean;
  readonly unit: DaemonSchedulerUnit;
}

type ParsedDaemonArgs =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly args: DaemonCommandArgs }
  | { readonly ok: false; readonly error: string };

/** The closed set of scheduler unit pairs `hosts daemon` manages. */
function isDaemonSchedulerUnit(
  value: string | undefined,
): value is DaemonSchedulerUnit {
  return value === "daemon" || value === "driver";
}

/** Read one `--flag value` or `--flag=value` pair, refusing a missing value. */
function readDaemonFlagValue(
  tokens: readonly string[],
  index: number,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } | undefined {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index };
  }
  const next = tokens[index + 1];
  if (next === undefined || next.startsWith("--")) {
    return undefined;
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Read one `--scheduler` or `--unit` option of `hosts daemon`, refusing its
 * second occurrence even with the same value: a repeated option names two
 * targets, and the command must fail closed instead of acting on one of them.
 */
function readDaemonOption(
  tokens: readonly string[],
  index: number,
  inlineValue: string | undefined,
  flag: string,
  current: string | undefined,
):
  | { readonly ok: true; readonly value: string; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string } {
  if (current !== undefined) {
    return {
      ok: false,
      error: `--${flag} must be given only once\n${HOSTS_HELP}`,
    };
  }
  const parsed = readDaemonFlagValue(tokens, index, inlineValue);
  if (parsed === undefined) {
    return {
      ok: false,
      error: `--${flag} requires a value\n${HOSTS_HELP}`,
    };
  }
  return { ok: true, value: parsed.value, nextIndex: parsed.nextIndex };
}

/**
 * Parse one `hosts daemon` invocation. `--scheduler` is required and must be
 * `systemd`; `--unit` defaults to `daemon` and is strictly `daemon|driver`;
 * `--apply` is refused on show. Every problem is a usage message.
 */
function parseDaemonArgs(tokens: readonly string[]): ParsedDaemonArgs {
  if (isHelpToken(tokens[0] ?? "")) {
    return { ok: true, help: true };
  }
  const action = tokens[0];
  if (action !== "install" && action !== "show" && action !== "uninstall") {
    return {
      ok: false,
      error: `Unknown hosts daemon action: ${action === undefined ? "(none)" : action}\n${HOSTS_HELP}`,
    };
  }
  let scheduler: string | undefined;
  let unit: string | undefined;
  let apply = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isHelpToken(token)) {
      return { ok: true, help: true };
    }
    const body = token.startsWith("--") ? token.slice(2) : "";
    const separator = body.indexOf("=");
    const flag = separator === -1 ? body : body.slice(0, separator);
    const inlineValue =
      separator === -1 ? undefined : body.slice(separator + 1);
    if (flag === "apply") {
      if (inlineValue !== undefined) {
        return { ok: false, error: `--apply takes no value\n${HOSTS_HELP}` };
      }
      apply = true;
      continue;
    }
    if (flag === "scheduler" || flag === "unit") {
      const parsed = readDaemonOption(
        tokens,
        index,
        inlineValue,
        flag,
        flag === "scheduler" ? scheduler : unit,
      );
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      if (flag === "scheduler") {
        scheduler = parsed.value;
      } else {
        unit = parsed.value;
      }
      index = parsed.nextIndex;
      continue;
    }
    return {
      ok: false,
      error: `Unknown hosts daemon option: --${flag}\n${HOSTS_HELP}`,
    };
  }
  return finishDaemonArgs(action, scheduler, unit, apply);
}

/** Validate the collected daemon options and build the typed command args. */
function finishDaemonArgs(
  action: DaemonAction,
  scheduler: string | undefined,
  unit: string | undefined,
  apply: boolean,
): ParsedDaemonArgs {
  if (scheduler === undefined) {
    return {
      ok: false,
      error: `hosts daemon requires --scheduler <name>\n${HOSTS_HELP}`,
    };
  }
  if (scheduler !== "systemd") {
    return {
      ok: false,
      error: `hosts daemon --scheduler must be systemd\n${HOSTS_HELP}`,
    };
  }
  if (unit !== undefined && !isDaemonSchedulerUnit(unit)) {
    return {
      ok: false,
      error: `hosts daemon --unit must be daemon or driver\n${HOSTS_HELP}`,
    };
  }
  if (action === "show" && apply) {
    return {
      ok: false,
      error: `hosts daemon show does not take --apply\n${HOSTS_HELP}`,
    };
  }
  return {
    ok: true,
    help: false,
    args: { action, apply, unit: isDaemonSchedulerUnit(unit) ? unit : "daemon" },
  };
}

/**
 * Resolve the shadow intake facts from the installation's merge policy and
 * `daemon.shadow`. The `driver` pair never calls this: shadow intake belongs
 * to the `daemon` pair only.
 */
function resolveDaemonShadow(
  daemon: DaemonSection,
  repositories: readonly ResolvedMergeRepositoryPolicy[],
):
  | { readonly ok: true; readonly shadow: DaemonSchedulerFacts["shadow"] }
  | { readonly ok: false; readonly error: string } {
  const shadowEntries = repositories.filter((entry) => entry.shadow === true);
  if (shadowEntries.length > 1) {
    return {
      ok: false,
      error:
        "installation.policy.merge.repos: at most one shadow repository is supported\n",
    };
  }
  if (shadowEntries.length === 0) {
    return { ok: true, shadow: undefined };
  }
  const legacyStateDir = daemon.shadow?.legacyStateDir;
  if (legacyStateDir === undefined) {
    return {
      ok: false,
      error: "installation.daemon.shadow: required when shadow is enabled\n",
    };
  }
  const entry = shadowEntries[0]!;
  return {
    ok: true,
    shadow: {
      repository: entry.repositoryKey,
      legacyStateDir,
      projectId: entry.projectId,
    },
  };
}

/**
 * `fleet-v2 hosts daemon <action>`: install/show/uninstall the daemon tick's
 * user-scope scheduler units. The installation file resolves exactly as the
 * other hosts commands; its path is never printed. A missing, unreadable,
 * invalid, v1 or daemon-less file is exit 1; usage problems are exit 2.
 */
async function daemonCommand(
  argv: readonly string[],
  file: string,
  out: ScreenedHostsIo,
  options: HostsCliOptions,
): Promise<number> {
  const parsed = parseDaemonArgs(argv);
  if (!parsed.ok) {
    out.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    out.stdout(`${HOSTS_HELP}\n`);
    return 0;
  }
  const args = parsed.args;
  const state = await readInstallationState(file);
  if (state.status === "absent") {
    out.stderr("installation: absent\n");
    return 1;
  }
  if (state.status === "unreadable") {
    out.stderr("installation: unreadable\n");
    return 1;
  }
  if (state.status === "invalid") {
    printErrors(out, state.errors);
    return 1;
  }
  if (state.status === "v1") {
    out.stderr("installation.daemon: schema version 1 has no daemon section\n");
    return 1;
  }
  const daemon = state.installation.daemon;
  if (daemon === undefined) {
    out.stderr("installation.daemon: absent\n");
    return 1;
  }
  const resolvedPolicy = resolveMergePolicy(state.installation.policy ?? {});
  if (resolvedPolicy.outcome === "invalid") {
    out.stderr(`installation.policy: ${resolvedPolicy.reason}\n`);
    return 1;
  }
  // OD7a1: the shadow intake repository comes from the resolved merge policy,
  // never from CLI flags; `resolveMergePolicy` defaults `shadow` to true, so
  // an entry omitting the key counts. The driver pair has no shadow intake.
  let shadow: DaemonSchedulerFacts["shadow"];
  if (args.unit === "driver") {
    shadow = undefined;
  } else {
    const resolvedShadow = resolveDaemonShadow(
      daemon,
      resolvedPolicy.repositories,
    );
    if (!resolvedShadow.ok) {
      out.stderr(resolvedShadow.error);
      return 1;
    }
    shadow = resolvedShadow.shadow;
  }
  const scheduler =
    options.scheduler ??
    new SystemdUserSchedulerAdapter({ unitDir: daemon.unitDir });
  const useCase = new ManageDaemonSchedulerUseCase({ scheduler });
  const result = await useCase.execute({
    action: args.action,
    apply: args.apply,
    unit: args.unit,
    daemon:
      shadow === undefined
        ? { ...daemon, shadow: undefined }
        : { ...daemon, shadow },
  });
  if (result.refusal !== undefined) {
    out.stderr(`installation.daemon.shadow: ${result.refusal}\n`);
    return 1;
  }
  if (result.intakeUnreadable === true) {
    // Fable fix round 2: the intake pair's codes are not printed when shadow
    // is off, so an unreadable intake removal is reported here instead.
    // OD7a2: the record-day pair shares this flag — the port removes it even
    // when shadow is off, and an unreadable removal must surface the same way.
    out.stderr("installation.daemon.shadow: shadow-intake-unreadable\n");
  }
  for (const unit of result.units) {
    out.stdout(`${unit.key} ${unit.code}\n`);
  }
  if (result.operatorLines !== null) {
    for (const line of result.operatorLines) {
      out.stdout(`${line}\n`);
    }
  }
  return result.units.some((unit) => unit.code === "unreadable") ||
    result.intakeUnreadable === true
    ? 1
    : 0;
}

/**
 * The one tag an escaped error is named by: `error.code` when it is an
 * upper-case identifier, else `error.name` when it is an `*Error` name, else
 * `unknown`. A non-Error has no tag at all.
 */
function errorTag(error: unknown): string {
  if (!(error instanceof Error)) {
    return "unknown";
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(code)) {
    return code;
  }
  if (/^[A-Za-z]{1,60}Error$/.test(error.name)) {
    return error.name;
  }
  return "unknown";
}

/**
 * `fleet-v2 hosts <subcommand>`; exit codes: 0 written/listed, 1 refused, 2
 * usage. No thrown error escapes the screened io (HN1b fix a): the file read
 * is guarded before the installation keys are known — it reports a tag-only
 * line — and every later throw is caught and reported as exactly one screened
 * line, never a stack and never a raw non-Error value.
 */
export async function hostsCommand(
  argv: readonly string[],
  rawIo: CliIo,
  hostsOptions: HostsCliOptions = {},
): Promise<number> {
  // Runtime guard: a malformed argv or hostile options object is a typed
  // refusal, never a throw. Tokens and token count are bounded; every token
  // must be a dense string element the array itself owns.
  try {
    if (!Array.isArray(argv) || argv.length > 128) {
      return 2;
    }
    for (let index = 0; index < argv.length; index += 1) {
      if (
        !(index in argv) ||
        typeof argv[index] !== "string" ||
        (argv[index] as string).length > 1024
      ) {
        return 2;
      }
    }
    if (
      hostsOptions !== null &&
      typeof hostsOptions === "object" &&
      Object.getPrototypeOf(hostsOptions) !== Object.prototype &&
      Object.getPrototypeOf(hostsOptions) !== null
    ) {
      return 1;
    }
  } catch {
    return 1;
  }
  const out = screenedHostsIo(rawIo, [...argv]);
  let file: string;
  let read: Awaited<ReturnType<typeof readInstallationFile>>;
  try {
    file =
      hostsOptions.installationFile ??
      resolveInstallationFile(undefined, process.env, process.cwd());
    read = await readInstallationFile(file);
  } catch (error: unknown) {
    out.stderr(`error: ${errorTag(error)}\n`);
    return 1;
  }
  if (read.status === "read") {
    out.addKeys(installationKeys(read.value));
  }
  try {
    // The confirmation question reaches an injected gate without passing the
    // wrapped stdout, so it is screened here with the same screen.
    const injectedConfirm = hostsOptions.confirm;
    const options: HostsCliOptions =
      injectedConfirm === undefined
        ? hostsOptions
        : {
            ...hostsOptions,
            confirm: (question) => injectedConfirm(out.screen(question)),
          };
    if (argv[0] === "daemon") {
      return await daemonCommand(argv.slice(1), file, out, options);
    }
    const parsed = parseHostsArgs(argv);
    if (!parsed.ok) {
      out.stderr(`${parsed.error}\n`);
      return 2;
    }
    if (parsed.help) {
      out.stdout(`${HOSTS_HELP}\n`);
      return 0;
    }
    const args = parsed.args;
    if (args.subcommand === "list") {
      return await listHosts(file, out);
    }
    if (args.subcommand === "show") {
      return await showHosts(args, file, out);
    }
    if (args.subcommand === "remove") {
      return await removeHost(args, file, out, options);
    }
    if (args.subcommand === "rename") {
      return await renameHost(args, file, out, options);
    }
    return await writeHost(
      args.subcommand === "edit" ? "edit" : "add",
      args,
      file,
      out,
      options,
    );
  } catch (error: unknown) {
    if (error instanceof Error) {
      out.stderr(`error: ${errorTag(error)}: ${error.message.split("\n")[0]}\n`);
    } else {
      out.stderr("error: unknown\n");
    }
    return 1;
  }
}
