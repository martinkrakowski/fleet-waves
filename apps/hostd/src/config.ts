import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const MAX_WORKTREE_ROOTS = 64;
const AUDIT_LOG_FILE = 'audit.jsonl';

export interface HostdConfig {
  readonly worktreeRoots: readonly string[];
  readonly auditLogPath: string;
  readonly gateStateDir: string;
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

async function gateStateDirOutsideRoots(gateStateDir: string, worktreeRoots: readonly string[]): Promise<boolean> {
  try {
    const [realGateStateDir, realRoots] = await Promise.all([
      realPathOfExistingAncestor(gateStateDir),
      Promise.all(worktreeRoots.map((root) => realPathOfExistingAncestor(root))),
    ]);
    return !realRoots.some((root) => isWithin(root, realGateStateDir));
  } catch {
    return false;
  }
}

async function parseConfig(value: unknown, stateDir: string): Promise<ConfigLoadResult> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return MALFORMED;
  const record = value as Record<string, unknown>;
  const worktreeRoots = readWorktreeRoots(record['worktreeRoots']);
  if (worktreeRoots === undefined) return MALFORMED;

  // `gateStateDir` is the only accepted spelling: no environment variable is
  // read anywhere in hostd. When omitted the gate jobs live beside the other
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
    if (!(await gateStateDirOutsideRoots(gateStateDir, worktreeRoots))) return MALFORMED;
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

  return { ok: true, config: { worktreeRoots, auditLogPath, gateStateDir } };
}

export async function loadConfig(configPath: string, stateDir: string): Promise<ConfigLoadResult> {
  const resolvedStateDir = path.resolve(stateDir);
  let text: string;
  try {
    text = await readFile(configPath, 'utf8');
  } catch (error) {
    return { ok: false, reason: isMissingFile(error) ? 'missing' : 'unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return MALFORMED;
  }
  return await parseConfig(parsed, resolvedStateDir);
}
