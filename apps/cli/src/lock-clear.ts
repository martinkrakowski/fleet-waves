import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  judgeLock,
  lockHostTag,
  readLinuxBootId,
  type FileLockRefusalReason,
  type LockJudgeContext,
} from './file-store.js';
import type { CliIo } from './index.js';

export type LockClearRefusal =
  | 'missing-assertion'
  | 'not-in-state-dir'
  | 'not-a-lock'
  | 'live-holder'
  | 'other-host'
  | 'no-boot-identity'
  | 'attributed-lock'
  | 'too-young'
  | 'changed'
  | 'guard-held'
  | 'clear-in-progress'
  | 'malformed-lock'
  | 'unreadable-lock'
  | 'journal-unwritable';

/** What the operator command does for every reason the automatic takeover can refuse with. */
export const LOCK_CLEAR_REASON_TABLE: Readonly<Record<FileLockRefusalReason, 'clear' | LockClearRefusal>> = {
  'live-holder': 'live-holder',
  'other-host': 'other-host',
  'no-boot-identity': 'no-boot-identity',
  'unattributed-legacy': 'clear',
  'empty-lock': 'clear',
  'malformed-lock': 'malformed-lock',
  'unreadable-lock': 'unreadable-lock',
  'stale-takeover-guard': 'clear',
};

export interface LockClearHooks {
  /** Test seam: the boot id the judgement uses (default: the Linux boot id). */
  readonly readBootId?: () => Promise<string | null>;
  /** Test seam: runs after the journal intent and before the takeover guard is taken. */
  readonly beforeGuard?: () => Promise<void>;
  /** Test seam: runs after the guard is held and before the re-read that precedes the removal. */
  readonly beforeRecheck?: () => Promise<void>;
}

export interface LockClearOptions {
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly hooks?: LockClearHooks;
}

const MIN_AGE_MS = 60_000;
const MAX_LOCK_BYTES = 4096;
const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const APPEND_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

class Refused extends Error {
  readonly code: LockClearRefusal;
  readonly blockedBy: string | undefined;
  constructor(code: LockClearRefusal, blockedBy?: string) {
    super(code);
    this.code = code;
    this.blockedBy = blockedBy;
  }
}

interface Snapshot {
  readonly bytes: Buffer;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/** Read a small regular file through an O_NOFOLLOW, O_NONBLOCK descriptor; never follows a link, never blocks. */
async function readSnapshot(file: string): Promise<Snapshot> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, READ_FLAGS);
  } catch (error: unknown) {
    const code = errorCode(error);
    throw new Refused(code === 'EACCES' || code === 'EPERM' ? 'unreadable-lock' : 'not-a-lock');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Refused('not-a-lock');
    if (stat.size > MAX_LOCK_BYTES) throw new Refused('malformed-lock');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { bytes: buffer.subarray(0, offset), mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
  } catch (error: unknown) {
    if (error instanceof Refused) throw error;
    throw new Refused('unreadable-lock');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function lstatOrNull(file: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(file);
  } catch {
    return null;
  }
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    return errorCode(error) === 'ESRCH';
  }
}

interface Target {
  readonly mode: 'lock' | 'guard';
  readonly dir: string;
  readonly lockPath: string;
  readonly guardPath: string;
  readonly journalPath: string;
  readonly clearingPath: string;
  readonly targetPath: string;
}

async function resolveTarget(arg: string, stateDir: string): Promise<Target> {
  const resolved = path.resolve(arg);
  const base = path.basename(resolved);
  const mode = base.endsWith('.lock.takeover') ? 'guard' : base.endsWith('.lock') ? 'lock' : null;
  if (mode === null) throw new Refused('not-a-lock');
  let stateReal: string;
  let dir: string;
  try {
    stateReal = await fs.realpath(stateDir);
    dir = await fs.realpath(path.dirname(resolved));
  } catch {
    throw new Refused('not-in-state-dir');
  }
  if (dir !== stateReal && !dir.startsWith(stateReal + path.sep)) throw new Refused('not-in-state-dir');
  const lockName = mode === 'guard' ? base.slice(0, -'.takeover'.length) : base;
  const lockPath = path.join(dir, lockName);
  const guardPath = `${lockPath}.takeover`;
  const journalPath = `${lockPath}.takeovers.jsonl`;
  const targetPath = mode === 'guard' ? guardPath : lockPath;
  const target = await lstatOrNull(targetPath);
  if (target === null || !target.isFile()) throw new Refused('not-a-lock');
  const journal = await lstatOrNull(journalPath);
  if (journal !== null && !journal.isFile()) throw new Refused('journal-unwritable');
  if (mode === 'lock') {
    const guard = await lstatOrNull(guardPath);
    if (guard !== null) {
      throw guard.isFile() ? new Refused('guard-held', guardPath) : new Refused('not-a-lock');
    }
  }
  return { mode, dir, lockPath, guardPath, journalPath, clearingPath: `${lockPath}.lock-clear`, targetPath };
}

interface Decision {
  readonly reason: FileLockRefusalReason;
  readonly pid?: number;
  readonly ageMs: number;
}

async function buildContext(hooks: LockClearHooks | undefined): Promise<LockJudgeContext> {
  return {
    hostTag: lockHostTag(),
    bootId: await (hooks?.readBootId ?? readLinuxBootId)(),
    bootStartMs: Date.now() - os.uptime() * 1000,
    isPidAlive: (pid: number): boolean => !pidIsGone(pid),
    onTakeover: undefined,
  };
}

async function decideLock(snapshot: Snapshot, hooks: LockClearHooks | undefined): Promise<Decision> {
  const now = Date.now();
  const raw = snapshot.bytes.toString('utf8');
  const judgement = judgeLock(raw, snapshot.mtimeMs, await buildContext(hooks));
  if (judgement.dead) throw new Refused('attributed-lock');
  const { reason, pid } = judgement.refusal;
  const action = LOCK_CLEAR_REASON_TABLE[reason];
  if (action !== 'clear') throw new Refused(action);
  if (reason === 'stale-takeover-guard') throw new Refused('guard-held');
  let ageMs = Math.max(0, now - snapshot.mtimeMs);
  if (reason === 'unattributed-legacy') {
    if (pid === undefined || !pidIsGone(pid)) throw new Refused('live-holder');
    const recorded = Number(/^\d{1,10}-[0-9a-f]{16}-(\d{10,15})$/.exec(raw.trim())?.[1]);
    if (!Number.isFinite(recorded) || recorded > now) throw new Refused('too-young');
    ageMs = Math.min(ageMs, now - recorded);
  }
  if (ageMs < MIN_AGE_MS) throw new Refused('too-young');
  return { reason, ...(pid !== undefined ? { pid } : {}), ageMs };
}

async function decideGuard(target: Target, snapshot: Snapshot, hooks: LockClearHooks | undefined): Promise<Decision> {
  const now = Date.now();
  try {
    const sibling = await readSnapshot(target.lockPath);
    const judgement = judgeLock(sibling.bytes.toString('utf8'), sibling.mtimeMs, await buildContext(hooks));
    if (!judgement.dead && judgement.refusal.reason === 'other-host') throw new Refused('other-host');
  } catch (error: unknown) {
    if (error instanceof Refused && error.code === 'other-host') throw error;
  }
  const match = /^(\d{1,10})-[0-9a-f]{16}$/.exec(snapshot.bytes.toString('utf8'));
  const pid = match === null ? undefined : Number(match[1]);
  if (pid !== undefined && !pidIsGone(pid)) throw new Refused('live-holder');
  const ageMs = Math.max(0, now - snapshot.mtimeMs);
  if (ageMs < MIN_AGE_MS) throw new Refused('too-young');
  return { reason: 'stale-takeover-guard', ...(pid !== undefined ? { pid } : {}), ageMs };
}

async function appendJournal(journalPath: string, record: Record<string, unknown>, required: boolean): Promise<void> {
  try {
    const handle = await fs.open(journalPath, APPEND_FLAGS, 0o600);
    try {
      if (!(await handle.stat()).isFile()) throw new Refused('journal-unwritable');
      await handle.chmod(0o600);
      const line = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
      const { bytesWritten } = await handle.write(line, 0, line.length);
      if (bytesWritten !== line.length) throw new Refused('journal-unwritable');
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    if (required) throw new Refused('journal-unwritable');
  }
}

async function releaseIfOurs(file: string, token: string): Promise<void> {
  try {
    const held = await readSnapshot(file);
    if (held.bytes.toString('utf8') === token) await fs.unlink(file);
  } catch {
    // Left for the operator; never removes bytes that are not ours.
  }
}

async function takeFile(file: string, token: string): Promise<'ok' | 'exists' | 'error'> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'wx', 0o600);
  } catch (error: unknown) {
    return errorCode(error) === 'EEXIST' ? 'exists' : 'error';
  }
  try {
    await handle.writeFile(token, 'utf8');
  } catch {
    await handle.close().catch(() => undefined);
    await fs.unlink(file).catch(() => undefined);
    return 'error';
  }
  await handle.close().catch(() => undefined);
  return 'ok';
}

async function execute(
  target: Target,
  first: Snapshot,
  decision: Decision,
  options: LockClearOptions,
): Promise<void> {
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const clearing = await takeFile(target.clearingPath, token);
  if (clearing === 'exists') throw new Refused('clear-in-progress', target.clearingPath);
  if (clearing === 'error') throw new Refused('unreadable-lock');
  let guardToken: string | null = null;
  const base = {
    kind: 'operator-clear',
    reason: `operator-cleared:${decision.reason}`,
    target: target.mode,
    lockPath: target.lockPath,
    ...(decision.pid !== undefined ? { pid: decision.pid } : {}),
    ageMs: decision.ageMs,
    bytesLength: first.bytes.length,
    sha256: createHash('sha256').update(first.bytes).digest('hex'),
  };
  try {
    await appendJournal(target.journalPath, { ...base, phase: 'intent', atMs: Date.now() }, true);
    const abort = async (code: LockClearRefusal, blockedBy?: string): Promise<never> => {
      await appendJournal(
        target.journalPath,
        { ...base, phase: 'result', outcome: `aborted:${code}`, atMs: Date.now() },
        false,
      );
      throw new Refused(code, blockedBy);
    };
    if (target.mode === 'lock') {
      await options.hooks?.beforeGuard?.();
      guardToken = `${process.pid}-${randomBytes(8).toString('hex')}`;
      const taken = await takeFile(target.guardPath, guardToken);
      if (taken !== 'ok') {
        guardToken = null;
        return await abort(taken === 'exists' ? 'guard-held' : 'unreadable-lock', taken === 'exists' ? target.guardPath : undefined);
      }
    }
    await options.hooks?.beforeRecheck?.();
    let again: Snapshot;
    try {
      again = await readSnapshot(target.targetPath);
    } catch {
      return await abort('changed');
    }
    if (
      !again.bytes.equals(first.bytes) ||
      again.dev !== first.dev ||
      again.ino !== first.ino ||
      again.mtimeMs !== first.mtimeMs
    ) {
      return await abort('changed');
    }
    try {
      await fs.unlink(target.targetPath);
    } catch {
      return await abort('changed');
    }
    await appendJournal(
      target.journalPath,
      { ...base, phase: 'result', outcome: 'cleared', atMs: Date.now() },
      false,
    );
  } finally {
    if (guardToken !== null) await releaseIfOurs(target.guardPath, guardToken);
    await releaseIfOurs(target.clearingPath, token);
  }
}

export async function lockClearCommand(
  argv: readonly string[],
  io: CliIo,
  stateDir: string,
  options: LockClearOptions & { readonly defaultConfirm: (io: CliIo) => (question: string) => Promise<boolean> },
): Promise<number> {
  let yes = false;
  let soleWriter = false;
  const positional: string[] = [];
  for (const token of argv) {
    if (token === '--yes') yes = true;
    else if (token === '--sole-writer') soleWriter = true;
    else if (token.startsWith('-')) {
      io.stderr(`Unknown state lock-clear option: ${token}\n`);
      return 2;
    } else positional.push(token);
  }
  if (positional.length !== 1) {
    io.stderr('state lock-clear requires exactly one lock path\n');
    return 2;
  }
  try {
    if (!soleWriter) throw new Refused('missing-assertion');
    const target = await resolveTarget(positional[0]!, stateDir);
    const first = await readSnapshot(target.targetPath);
    const decision = target.mode === 'lock' ? await decideLock(first, options.hooks) : await decideGuard(target, first, options.hooks);
    if (!yes) {
      const confirm = options.confirm ?? options.defaultConfirm(io);
      if (!(await confirm(`clear ${decision.reason} ${target.mode}? [y/N]`))) {
        io.stderr('not confirmed; nothing was cleared\n');
        return 1;
      }
    }
    await execute(target, first, decision, options);
    io.stdout(`cleared ${decision.reason} pid=${decision.pid ?? 'none'} ageMs=${Math.round(decision.ageMs)}\n`);
    return 0;
  } catch (error: unknown) {
    const blocked = error instanceof Refused && error.blockedBy !== undefined ? ` ${error.blockedBy}` : '';
    io.stderr(`refused ${error instanceof Refused ? error.code : 'unreadable-lock'}${blocked}\n`);
    return 1;
  }
}
