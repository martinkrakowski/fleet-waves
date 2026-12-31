import { randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { hostname, uptime } from 'node:os';
import * as path from 'node:path';

// --- file lock: copy-parity section begins (kept identical across the seven file-store copies) ---
/** Why a lock was not taken, or why a takeover happened. */
export type FileLockRefusalReason =
  | 'live-holder'
  | 'other-host'
  | 'no-boot-identity'
  | 'unattributed-legacy'
  | 'empty-lock'
  | 'malformed-lock'
  | 'unreadable-lock'
  | 'stale-takeover-guard';

/** The facts of one takeover of a gone holder's lock. */
export interface LockTakeoverInfo {
  readonly lockPath: string;
  readonly deadPid: number;
  readonly lockAgeMs: number;
  readonly reason: 'dead-pid' | 'earlier-boot';
  readonly format: 'json' | 'legacy-host';
}

export interface FileLockOptions {
  /** Maximum wait time in milliseconds before timing out. Defaults to 10000ms. */
  readonly timeoutMs?: number;
  /** `false` never creates the lock's folder: a missing folder then rejects with ENOENT. Defaults to `true`. */
  readonly createParent?: boolean;
  /** Stale lock threshold in milliseconds (unused, retained for compatibility). */
  readonly staleThresholdMs?: number;
  /**
   * Called after the lock of a gone holder has been removed. A throw is ignored. When absent, the
   * takeover is appended as one JSON line to `<lockPath>.takeovers.jsonl` instead.
   */
  readonly onTakeover?: (info: LockTakeoverInfo) => void | Promise<void>;
  /** Probe override: whether a process with this pid exists on this host. */
  readonly isPidAlive?: (pid: number) => boolean;
  /** Probe override: the boot id. `null` or `''` disables takeover of new-format locks. */
  readonly readBootId?: () => Promise<string | null> | string | null;
  /** Probe override: the host tag recorded in, and matched against, lock files. */
  readonly hostTag?: string;
  /** Probe override: this host's boot time in epoch milliseconds. */
  readonly bootStartMs?: number;
  /** Test seam: runs once the takeover guard is held, just before the same-bytes re-check. */
  readonly beforeTakeoverRecheck?: () => void | Promise<void>;
}

export class FileLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly holderPid?: number | string;
  readonly ageMs?: number;
  readonly reason?: FileLockRefusalReason;

  constructor(
    lockPath: string,
    holderPid?: number | string,
    ageMs?: number,
    reason?: FileLockRefusalReason,
  ) {
    const pidStr = holderPid !== undefined ? `${holderPid}` : 'unknown';
    const ageStr = ageMs !== undefined ? `${ageMs}ms` : 'unknown';
    const reasonStr = reason !== undefined ? ` [${reason}]` : '';
    super(
      `File lock timeout on ${lockPath}${reasonStr}: held by pid ${pidStr} (age ${ageStr}). Remove the lock only after confirming that pid is gone.`,
    );
    this.name = 'FileLockTimeoutError';
    this.lockPath = lockPath;
    this.holderPid = holderPid;
    this.ageMs = ageMs;
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A real lock or guard file is a few dozen bytes; anything larger is never read into memory. */
const LOCK_FILE_MAX_BYTES = 4096;

/**
 * Read a lock or guard file through one descriptor, never more than `LOCK_FILE_MAX_BYTES`.
 * `null` means the file is larger than the cap (judged by its size and by the bytes read);
 * any other failure is thrown as the system reported it.
 */
async function readCappedLockText(filePath: string): Promise<{ text: string; mtimeMs: number } | null> {
  // O_NONBLOCK: a FIFO placed at the path must not block the open.
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > LOCK_FILE_MAX_BYTES) return null;
    const buffer = Buffer.alloc(LOCK_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > LOCK_FILE_MAX_BYTES) return null;
    return { text: buffer.toString('utf8', 0, bytesRead), mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function readLockHolderInfo(
  lockPath: string,
): Promise<{ holderPid?: number | string; ageMs?: number }> {
  try {
    const stat = await fs.stat(lockPath);
    let holderPid: number | string | undefined;
    let lockTime: number | null = null;
    try {
      const capped = await readCappedLockText(lockPath);
      const raw = capped?.text ?? '';
      try {
        const data = JSON.parse(raw) as { pid?: unknown; time?: unknown };
        if (typeof data?.pid === 'number' || typeof data?.pid === 'string') {
          holderPid = data.pid;
        }
        if (typeof data?.time === 'number') {
          lockTime = data.time;
        }
      } catch {
        // Not JSON
      }
      if (holderPid === undefined) {
        const parts = raw.trim().split(/[-:]/);
        if (parts.length >= 1 && parts[0].length > 0) {
          const num = Number(parts[0]);
          holderPid = Number.isFinite(num) ? num : parts[0];
        }
        if (parts.length >= 3) {
          const num = Number(parts[parts.length - 1]);
          if (Number.isFinite(num) && num > 0) {
            lockTime = num;
          }
        }
      }
    } catch {
      // Reading file failed
    }
    const effectiveTime = lockTime ?? stat.mtimeMs;
    const ageMs = Math.max(0, Date.now() - effectiveTime);
    return { holderPid, ageMs };
  } catch {
    return {};
  }
}

function lockHostTag(): string {
  return hostname().replace(/[^A-Za-z0-9.]/g, '_').slice(0, 64) || 'host';
}

/** The Linux boot id; `null` on other platforms or when it cannot be read. */
async function readLinuxBootId(): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

/** `false` only when the system reports that no such process exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: unknown } | null)?.code !== 'ESRCH';
  }
}

/** Linux `pid_max` is at most 2^22; a larger recorded pid cannot name a real holder. */
const MAX_PLAUSIBLE_PID = 4_194_304;

function isPlausiblePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_PLAUSIBLE_PID;
}

interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly bootId: string;
  readonly time?: number;
}

/** Parse a lock file that names its holder completely; anything else is `null`. */
function parseLockRecord(raw: string): LockRecord | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const { pid, host, bootId, time } = data as Record<string, unknown>;
  if (!isPlausiblePid(pid)) return null;
  if (typeof host !== 'string' || host === '') return null;
  if (typeof bootId !== 'string' || bootId === '') return null;
  return { pid, host, bootId, ...(typeof time === 'number' ? { time } : {}) };
}

/** The older token `<pid>-<16 hex>-<epoch ms>[-<host tag>]`; the host part is absent in the oldest. */
function parseLegacyToken(
  raw: string,
): { pid: number; time: number; host: string | undefined } | null {
  const match = /^(\d{1,10})-[0-9a-f]{16}-(\d{10,15})(?:-([A-Za-z0-9._]{1,64}))?$/.exec(raw.trim());
  if (match === null) return null;
  const pid = Number(match[1]);
  if (!isPlausiblePid(pid)) return null;
  return { pid, time: Number(match[2]), host: match[3] };
}

interface TakeoverContext {
  readonly hostTag: string;
  readonly bootId: string | null;
  readonly bootStartMs: number;
  readonly isPidAlive: (pid: number) => boolean;
  readonly onTakeover: FileLockOptions['onTakeover'];
  readonly beforeRecheck?: FileLockOptions['beforeTakeoverRecheck'];
}

const LEGACY_BOOT_MARGIN_MS = 10 * 60 * 1000;
const STALE_GUARD_MS = 30 * 1000;
const TAKEOVER_LOG_MAX_BYTES = 64 * 1024;

type Refusal = {
  readonly reason: FileLockRefusalReason;
  readonly pid?: number;
  readonly ageMs?: number;
};

type Judgement =
  | {
      readonly dead: true;
      readonly pid: number;
      readonly time: number | undefined;
      readonly reason: LockTakeoverInfo['reason'];
      readonly format: LockTakeoverInfo['format'];
    }
  | { readonly dead: false; readonly refusal: Refusal };

const refuse = (reason: FileLockRefusalReason, pid?: number, ageMs?: number): Judgement => ({
  dead: false,
  refusal: { reason, ...(pid !== undefined ? { pid } : {}), ...(ageMs !== undefined ? { ageMs } : {}) },
});

function judgeJsonLock(recorded: LockRecord, mtimeMs: number, context: TakeoverContext): Judgement {
  const ageMs = Math.max(0, Date.now() - (recorded.time ?? mtimeMs));
  if (recorded.host !== context.hostTag) return refuse('other-host', recorded.pid, ageMs);
  if (context.bootId === null) return refuse('no-boot-identity', recorded.pid, ageMs);
  const dead = (reason: LockTakeoverInfo['reason']): Judgement => ({
    dead: true,
    pid: recorded.pid,
    time: recorded.time,
    reason,
    format: 'json',
  });
  if (recorded.bootId !== context.bootId) return dead('earlier-boot');
  if (context.isPidAlive(recorded.pid)) return refuse('live-holder', recorded.pid, ageMs);
  return dead('dead-pid');
}

function judgeLegacyLock(
  legacy: { pid: number; time: number; host: string | undefined },
  context: TakeoverContext,
): Judgement {
  const ageMs = Math.max(0, Date.now() - legacy.time);
  if (legacy.host === undefined) return refuse('unattributed-legacy', legacy.pid, ageMs);
  if (legacy.host !== context.hostTag) return refuse('other-host', legacy.pid, ageMs);
  // A forward clock step after boot can make a live holder's epoch look like an earlier boot's;
  // LOCKTK1b revisits this rule.
  const earlierBoot = legacy.time <= context.bootStartMs - LEGACY_BOOT_MARGIN_MS;
  if (!earlierBoot && context.isPidAlive(legacy.pid)) return refuse('live-holder', legacy.pid, ageMs);
  return {
    dead: true,
    pid: legacy.pid,
    time: legacy.time,
    reason: earlierBoot ? 'earlier-boot' : 'dead-pid',
    format: 'legacy-host',
  };
}

/**
 * Judge the bytes of a lock file. Only a lock that names its holder's host, and whose holder is
 * gone on that same host (or from an earlier boot), is dead. Everything else is refused with a
 * reason, never taken over.
 */
function judgeLock(raw: string, mtimeMs: number, context: TakeoverContext): Judgement {
  const unknownAge = Math.max(0, Date.now() - mtimeMs);
  if (raw.trim() === '') return refuse('empty-lock', undefined, unknownAge);
  const recorded = parseLockRecord(raw);
  if (recorded !== null) return judgeJsonLock(recorded, mtimeMs, context);
  const legacy = parseLegacyToken(raw);
  if (legacy !== null) return judgeLegacyLock(legacy, context);
  return refuse('malformed-lock', undefined, unknownAge);
}

/** Record a takeover: to the caller's observer, else as one line beside the lock. Never throws. */
async function reportTakeover(info: LockTakeoverInfo, context: TakeoverContext): Promise<void> {
  if (context.onTakeover !== undefined) {
    // A synchronous throw and an async rejection from the observer are both ignored.
    try {
      void Promise.resolve(context.onTakeover(info)).catch(() => undefined);
    } catch {
      // A failing observer must not stop the acquisition.
    }
    return;
  }
  const logPath = `${info.lockPath}.takeovers.jsonl`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    // One descriptor: a symlink is refused (O_NOFOLLOW), and the mode and size are judged on the
    // opened file itself, never on a path that could change between a check and the write.
    handle = await fs.open(
      logPath,
      fsConstants.O_WRONLY |
        fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_NOFOLLOW |
        fsConstants.O_NONBLOCK,
      0o600,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size >= TAKEOVER_LOG_MAX_BYTES) return;
    await handle.chmod(0o600);
    await handle.write(`${JSON.stringify({ ...info, atMs: Date.now() })}\n`, null, 'utf8');
  } catch {
    // The record is best effort; the takeover itself already happened.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** A takeover guard left for longer than the stale window is reported, never removed here. */
async function readStaleGuard(guardPath: string): Promise<Refusal | null> {
  try {
    const stat = await fs.stat(guardPath);
    const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
    if (ageMs < STALE_GUARD_MS) return null;
    const holder = Number(/^(\d{1,10})-/.exec((await readCappedLockText(guardPath))?.text ?? '')?.[1]);
    return {
      reason: 'stale-takeover-guard',
      ageMs,
      ...(Number.isSafeInteger(holder) && holder > 0 ? { pid: holder } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Remove the lock at `lockPath` if its holder is gone (see `judgeLock`). The removal happens under
 * an exclusive `${lockPath}.takeover` guard and only while the lock file still holds the bytes that
 * were judged. A guard that already exists is never removed: a young one means another contender
 * is at work, an old one is reported as `stale-takeover-guard` for the operator to clear.
 */
async function takeOverDeadLock(
  lockPath: string,
  context: TakeoverContext,
): Promise<{ readonly taken: boolean; readonly refusal?: Refusal }> {
  let originalRaw: string;
  let mtimeMs: number;
  try {
    // Content and age come from one open descriptor, so both describe the same inode.
    const read = await readCappedLockText(lockPath);
    if (read === null) return { taken: false, refusal: { reason: 'malformed-lock' } };
    originalRaw = read.text;
    mtimeMs = read.mtimeMs;
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    return { taken: false, ...(code === 'ENOENT' ? {} : { refusal: { reason: 'unreadable-lock' } }) };
  }
  const judgement = judgeLock(originalRaw, mtimeMs, context);
  if (!judgement.dead) return { taken: false, refusal: judgement.refusal };

  const guardPath = `${lockPath}.takeover`;
  const guardToken = `${process.pid}-${randomBytes(8).toString('hex')}`;
  let guard: fs.FileHandle;
  try {
    guard = await fs.open(guardPath, 'wx', 0o600);
  } catch (error: unknown) {
    const stale =
      (error as { code?: unknown } | null)?.code === 'EEXIST' ? await readStaleGuard(guardPath) : null;
    return { taken: false, ...(stale !== null ? { refusal: stale } : {}) };
  }
  try {
    try {
      await guard.writeFile(guardToken, 'utf8');
    } catch {
      // The guard was created here, so it is removed even when half written.
      await fs.unlink(guardPath).catch(() => undefined);
      return { taken: false };
    } finally {
      await guard.close();
    }
    await context.beforeRecheck?.();
    if ((await readCappedLockText(lockPath))?.text !== originalRaw) return { taken: false };
    await fs.unlink(lockPath);
    await reportTakeover(
      {
        lockPath,
        deadPid: judgement.pid,
        lockAgeMs: Math.max(0, Date.now() - (judgement.time ?? mtimeMs)),
        reason: judgement.reason,
        format: judgement.format,
      },
      context,
    );
    return { taken: true };
  } catch {
    return { taken: false };
  } finally {
    try {
      if ((await readCappedLockText(guardPath))?.text === guardToken) {
        await fs.unlink(guardPath);
      }
    } catch {
      // ignore
    }
  }
}

/**
 * Acquire an exclusive lock on `lockPath` using `fs.open(path, 'wx')` holding
 * a unique JSON acquisition token (pid, random nonce, time, host tag and, on
 * Linux, boot id). On contention the lock is taken over only when its holder is
 * gone: the same host tag, and either an earlier boot or no process with that pid.
 * A lock that does not name its host (the oldest token), an empty or malformed
 * one, one from another host, a live holder, or a stale takeover guard is never
 * taken over: the wait ends in a FileLockTimeoutError carrying the reason.
 * The lock is released in `finally` only if the lock file still contains
 * this acquisition's token.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options?: FileLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const pollIntervalMs = 25;
  const startTime = Date.now();
  const host = options?.hostTag ?? lockHostTag();
  const bootId =
    options?.readBootId !== undefined ? await options.readBootId() : await readLinuxBootId();
  const takeover: TakeoverContext = {
    hostTag: host,
    bootId: bootId ? bootId : null,
    bootStartMs: options?.bootStartMs ?? Date.now() - uptime() * 1000,
    isPidAlive: options?.isPidAlive ?? processExists,
    onTakeover: options?.onTakeover,
    beforeRecheck: options?.beforeTakeoverRecheck,
  };
  const token = JSON.stringify({
    pid: process.pid,
    nonce: randomBytes(8).toString('hex'),
    time: startTime,
    host,
    ...(bootId ? { bootId } : {}),
  });
  let lastRefusal: Refusal | undefined;

  if (options?.createParent !== false) {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
  }

  while (true) {
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(lockPath, 'wx');
      await handle.writeFile(token, 'utf8');
      await handle.close();
      handle = null;
      break;
    } catch (error: unknown) {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
        try {
          await fs.unlink(lockPath);
        } catch {
          // ignore
        }
        handle = null;
      }

      const isEexist =
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'EEXIST';

      if (!isEexist) {
        throw error;
      }

      const attempt = await takeOverDeadLock(lockPath, takeover);
      if (attempt.taken) {
        continue;
      }
      lastRefusal = attempt.refusal;

      if (Date.now() - startTime >= timeoutMs) {
        const { holderPid, ageMs } = await readLockHolderInfo(lockPath);
        throw new FileLockTimeoutError(
          lockPath,
          lastRefusal?.pid ?? holderPid,
          lastRefusal?.ageMs ?? ageMs,
          lastRefusal?.reason,
        );
      }

      const elapsed = Date.now() - startTime;
      const delay = Math.min(pollIntervalMs, Math.max(1, timeoutMs - elapsed));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = (await readCappedLockText(lockPath))?.text;
      if (current !== undefined && current.trim() === token.trim()) {
        await fs.unlink(lockPath);
      }
    } catch {
      // ignore
    }
  }
}
// --- file lock: copy-parity section ends ---

/** The host tag written into, and matched against, lock files; the judgement and boot id the operator command reuses. */
export { judgeLock, lockHostTag, readLinuxBootId };
export type LockJudgement = ReturnType<typeof judgeLock>;
export type LockJudgeContext = Parameters<typeof judgeLock>[2];

const TEMP_OPEN_ATTEMPTS = 8;

/**
 * Write bytes durably and atomically: an exclusively created owner-only temp file with an unpredictable
 * name is synced, renamed over the target, and the containing directory is synced. A failure before the
 * rename leaves the prior content and removes the temp file; a directory sync failure fails the write.
 */
async function writeBufferAtomically(filePath: string, bytes: Buffer): Promise<void> {
  const dirPath = path.dirname(filePath);
  await fs.mkdir(dirPath, { recursive: true });
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let tempPath = '';
  for (let attempt = 0; handle === undefined; attempt += 1) {
    tempPath = `${filePath}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
    try {
      handle = await fs.open(tempPath, 'wx', 0o600);
    } catch (error: unknown) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 'EEXIST' || attempt + 1 >= TEMP_OPEN_ATTEMPTS) throw error;
    }
  }
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
  } catch (error: unknown) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  // The rename is durable only once the directory entry is synced; a failure here is a failed write.
  const dirHandle = await fs.open(dirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

/**
 * Persist JSON data via an atomic write: syncs an exclusively created, randomly named
 * temp file, renames it over the target path, then syncs the directory.
 */
export async function writeJsonAtomically(filePath: string, data: unknown): Promise<void> {
  await writeBufferAtomically(filePath, Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8'));
}
