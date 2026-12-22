import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

/** Far above any real config; a larger file is refused before it is parsed. */
export const MAX_CONFIG_FILE_BYTES = 1_048_576;
const MAX_WORKTREE_ROOTS = 64;
const AUDIT_LOG_FILE = 'audit.jsonl';
const MAX_GATE_REPOSITORIES = 64;
const MAX_GATE_COMMANDS = 32;
const MAX_GATE_ARGV_ITEMS = 64;
const MAX_GATE_ARGV_ITEM_LENGTH = 4096;
const MAX_GATE_REPOSITORY_LENGTH = 128;
const GATE_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** What the pull agent needs to start real lanes. Absent, it never starts one. */
export interface LaneLauncherConfig {
  readonly runnerScript: string;
  readonly runnerScriptSha256: string;
  /** The loopback port of the session server on this host. */
  readonly remotePort: number;
  /** Path of the session server's credential file, handed to the runner script by name only. */
  readonly authFile?: string;
  readonly allowedModels: readonly string[];
}

// `repositories` is printed by `fleet-v2 hostd render-config`, so an installed file has it; the agent does not use it.
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'worktreeRoots',
  'auditLogPath',
  'gateStateDir',
  'gateCommands',
  'laneLauncher',
  'repositories',
]);

export interface HostdConfig {
  readonly worktreeRoots: readonly string[];
  readonly auditLogPath: string;
  readonly gateStateDir: string;
  readonly gateCommands?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  readonly laneLauncher?: LaneLauncherConfig;
}

export type ConfigFailureReason = 'missing' | 'unreadable' | 'malformed';

export type ConfigLoadResult =
  | { readonly ok: true; readonly config: HostdConfig }
  | { readonly ok: false; readonly reason: ConfigFailureReason };

const MALFORMED: ConfigLoadResult = { ok: false, reason: 'malformed' };

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function readWorktreeRoots(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_WORKTREE_ROOTS) return undefined;
  const roots: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const root: unknown = value[index];
    if (!Object.prototype.hasOwnProperty.call(value, index)) return undefined;
    if (typeof root !== 'string' || root.length === 0 || root.includes('\0') || !path.isAbsolute(root)) return undefined;
    roots.push(root);
  }
  return roots;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isGateRepository(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_GATE_REPOSITORY_LENGTH &&
    !hasControlCharacter(value) &&
    !value.split('/').includes('..') &&
    !RESERVED_KEYS.has(value)
  );
}

function isGateCommandName(value: string): boolean {
  return GATE_COMMAND_PATTERN.test(value) && !RESERVED_KEYS.has(value);
}

function readGateArgv(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_GATE_ARGV_ITEMS) return undefined;
  const argv: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return undefined;
    const item: unknown = value[index];
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_GATE_ARGV_ITEM_LENGTH || item.includes('\0')) {
      return undefined;
    }
    argv.push(item);
  }
  return argv;
}

function readGateCommands(value: unknown): ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> | undefined {
  if (!isPlainObject(value)) return undefined;
  const repositories = Object.keys(value);
  if (repositories.length > MAX_GATE_REPOSITORIES) return undefined;
  const gateCommands = new Map<string, ReadonlyMap<string, readonly string[]>>();
  for (const repository of repositories) {
    if (!isGateRepository(repository)) return undefined;
    const commands = value[repository];
    if (!isPlainObject(commands)) return undefined;
    const names = Object.keys(commands);
    if (names.length > MAX_GATE_COMMANDS) return undefined;
    const registered = new Map<string, readonly string[]>();
    for (const name of names) {
      if (!isGateCommandName(name)) return undefined;
      const argv = readGateArgv(commands[name]);
      if (argv === undefined) return undefined;
      registered.set(name, argv);
    }
    gateCommands.set(repository, registered);
  }
  return gateCommands;
}

const LANE_LAUNCHER_KEYS: ReadonlySet<string> = new Set(['runnerScript', 'runnerScriptSha256', 'remotePort', 'authFile', 'allowedModels']);

function isAbsoluteFile(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && !value.endsWith('/') && !hasControlCharacter(value);
}

function readLaneLauncher(value: unknown): LaneLauncherConfig | undefined {
  if (!isPlainObject(value) || Object.keys(value).some((key) => !LANE_LAUNCHER_KEYS.has(key))) return undefined;
  const { runnerScript, runnerScriptSha256, remotePort, authFile } = value;
  if (!isAbsoluteFile(runnerScript) || (authFile !== undefined && !isAbsoluteFile(authFile))) return undefined;
  if (typeof runnerScriptSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(runnerScriptSha256)) return undefined;
  if (typeof remotePort !== 'number' || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) return undefined;
  const allowedModels = readGateArgv(value['allowedModels']);
  if (allowedModels === undefined) return undefined;
  return { runnerScript, runnerScriptSha256, remotePort, allowedModels, ...(authFile === undefined ? {} : { authFile }) };
}

async function entryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function realPathOfExistingAncestor(target: string): Promise<string> {
  let current = target;
  const suffix: string[] = [];
  for (;;) {
    try {
      const resolved = await realpath(current);
      return suffix.length === 0 ? resolved : path.join(resolved, ...suffix.reverse());
    } catch {
      if (await entryExists(current)) throw new Error('unresolvable path component');
      const parent = path.dirname(current);
      if (parent === current) return current;
      suffix.push(path.relative(parent, current));
      current = parent;
    }
  }
}

async function containmentAllows(stateDir: string, auditLogPath: string, worktreeRoots: readonly string[]): Promise<boolean> {
  let realStateDir: string;
  let realAuditLogPath: string;
  let realRoots: readonly string[];
  try {
    [realStateDir, realAuditLogPath, realRoots] = await Promise.all([
      realPathOfExistingAncestor(stateDir),
      realPathOfExistingAncestor(auditLogPath),
      Promise.all(worktreeRoots.map((root) => realPathOfExistingAncestor(root))),
    ]);
  } catch {
    return false;
  }
  return (
    isWithin(realStateDir, realAuditLogPath) &&
    realAuditLogPath !== realStateDir &&
    !realRoots.some((root) => isWithin(root, realAuditLogPath))
  );
}

async function realPathOutsideRoots(target: string, worktreeRoots: readonly string[]): Promise<boolean> {
  try {
    const [realTarget, realRoots] = await Promise.all([
      realPathOfExistingAncestor(target),
      Promise.all(worktreeRoots.map((root) => realPathOfExistingAncestor(root))),
    ]);
    return !realRoots.some((root) => isWithin(root, realTarget));
  } catch {
    return false;
  }
}

async function parseConfig(value: unknown, stateDir: string): Promise<ConfigLoadResult> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return MALFORMED;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !CONFIG_KEYS.has(key))) return MALFORMED;
  const repositories = record['repositories'];
  if (repositories !== undefined && !(Array.isArray(repositories) && repositories.every((name) => typeof name === 'string'))) {
    return MALFORMED;
  }
  const worktreeRoots = readWorktreeRoots(record['worktreeRoots']);
  if (worktreeRoots === undefined) return MALFORMED;
  const declaredGateCommands = record['gateCommands'];
  const gateCommands = declaredGateCommands === undefined ? undefined : readGateCommands(declaredGateCommands);
  if (declaredGateCommands !== undefined && gateCommands === undefined) return MALFORMED;
  const declaredLauncher = record['laneLauncher'];
  const laneLauncher = declaredLauncher === undefined ? undefined : readLaneLauncher(declaredLauncher);
  if (declaredLauncher !== undefined && laneLauncher === undefined) return MALFORMED;
  // A lane may write anywhere in its worktree, so neither the script it is started with nor the settings file that
  // script reads ever lies in one.
  for (const file of [laneLauncher?.runnerScript, laneLauncher?.authFile]) {
    if (file !== undefined && !(await realPathOutsideRoots(file, worktreeRoots))) return MALFORMED;
  }

  // `gateStateDir` is the only accepted spelling: no environment variable
  // configures hostd (the gate child's allow-listed variables are copied, never read as settings). When omitted the gate jobs live beside the other
  // state; when present it must be a non-empty absolute path without NUL that
  // stays outside every configured worktree root, so a job directory can
  // never alias a worktree path the agent is asked to confine.
  const declaredGateStateDir = record['gateStateDir'];
  let gateStateDir = path.join(stateDir, 'gate-jobs');
  if (declaredGateStateDir !== undefined) {
    if (typeof declaredGateStateDir !== 'string' || declaredGateStateDir.length === 0) return MALFORMED;
    if (declaredGateStateDir.includes('\0') || !path.isAbsolute(declaredGateStateDir)) return MALFORMED;
    gateStateDir = path.resolve(declaredGateStateDir);
    if (worktreeRoots.some((root) => isWithin(path.resolve(root), gateStateDir))) return MALFORMED;
    if (!(await realPathOutsideRoots(gateStateDir, worktreeRoots))) return MALFORMED;
  }

  const declaredAuditLog = record['auditLogPath'];
  if (declaredAuditLog !== undefined && (typeof declaredAuditLog !== 'string' || declaredAuditLog.length === 0)) {
    return MALFORMED;
  }
  const auditLogPath =
    declaredAuditLog === undefined ? path.join(stateDir, AUDIT_LOG_FILE) : path.resolve(stateDir, declaredAuditLog);

  if (!isWithin(stateDir, auditLogPath) || auditLogPath === stateDir) return MALFORMED;
  if (worktreeRoots.some((root) => isWithin(path.resolve(root), auditLogPath))) return MALFORMED;

  // Lexical containment is not enough: a symlinked path component (for
  // example `<stateDir>/logs` pointing outside the state directory) must not
  // let the audit sink escape. Re-check containment against the real paths
  // after resolving symlinks in the existing ancestors.
  if (!(await containmentAllows(stateDir, auditLogPath, worktreeRoots))) return MALFORMED;

  return {
    ok: true,
    config: {
      worktreeRoots,
      auditLogPath,
      gateStateDir,
      ...(gateCommands === undefined ? {} : { gateCommands }),
      ...(laneLauncher === undefined ? {} : { laneLauncher }),
    },
  };
}

/**
 * Reads the config through one handle, never more than one byte past the limit; undefined when it is larger. A link is
 * followed, since the operator may install the file as one. O_NONBLOCK keeps a FIFO from blocking the open.
 */
async function readConfigText(configPath: string): Promise<string | undefined> {
  const handle = await open(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('not a regular file');
    const buffer = Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total > MAX_CONFIG_FILE_BYTES ? undefined : buffer.toString('utf8', 0, total);
  } finally {
    await handle.close();
  }
}

export async function loadConfig(configPath: string, stateDir: string): Promise<ConfigLoadResult> {
  const resolvedStateDir = path.resolve(stateDir);
  let text: string | undefined;
  try {
    text = await readConfigText(configPath);
  } catch (error) {
    return { ok: false, reason: isMissingFile(error) ? 'missing' : 'unreadable' };
  }
  if (text === undefined) return MALFORMED;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return MALFORMED;
  }
  return await parseConfig(parsed, resolvedStateDir);
}
