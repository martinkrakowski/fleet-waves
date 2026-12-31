import { createHash, randomBytes } from 'node:crypto';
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

let quarantineCounter = 0;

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

/**
 * Persist raw bytes via an atomic write: syncs an exclusively created, randomly named
 * temp file, renames it over the target path, then syncs the directory.
 */
export async function writeBytesAtomically(filePath: string, bytes: Buffer): Promise<void> {
  await writeBufferAtomically(filePath, bytes);
}

export interface QuarantinePostWriteNotes {
  readonly chmodFailed?: boolean;
  readonly pruneFailures?: number;
}

export interface QuarantineFs {
  mkdir(
    dirPath: string,
    options?: { recursive?: boolean; mode?: number },
  ): Promise<unknown>;
  chmod(targetPath: string, mode: number): Promise<void>;
  readFile(targetPath: string): Promise<Uint8Array>;
  writeFile(
    targetPath: string,
    data: Uint8Array,
    options?: { mode?: number; flag?: string },
  ): Promise<void>;
  readdir(dirPath: string): Promise<string[]>;
  rm(targetPath: string, options?: { force?: boolean }): Promise<void>;
  lstat?(targetPath: string): Promise<{ isFile(): boolean; isDirectory(): boolean }>;
}

/**
 * Error thrown when a JSON state file cannot be parsed or validated. The
 * quarantine path names the byte-exact copy kept for recovery; it is null
 * only when the copy itself failed.
 */
export class StateFileUnreadableError extends Error {
  readonly filePath: string;
  readonly quarantinePath: string | null;
  readonly detail: string;

  constructor(
    filePath: string,
    quarantinePath: string | null,
    detail: string,
    copyError?: unknown,
    postWriteNotes?: QuarantinePostWriteNotes,
  ) {
    const notes: string[] = [];
    if (postWriteNotes?.chmodFailed === true) {
      notes.push('tightening its permissions failed');
    }
    if (
      typeof postWriteNotes?.pruneFailures === 'number' &&
      postWriteNotes.pruneFailures > 0
    ) {
      notes.push(`pruning old copies failed (${postWriteNotes.pruneFailures})`);
    }
    let disposition: string;
    if (quarantinePath !== null) {
      const notesSuffix = notes.length > 0 ? `; ${notes.join('; ')}` : '';
      disposition = `its bytes were kept at ${quarantinePath}${notesSuffix}`;
    } else if (copyError instanceof Error && copyError.message !== '') {
      disposition = `its bytes could not be copied (${copyError.message})`;
    } else {
      disposition = 'its bytes could not be copied';
    }
    super(
      `State file ${filePath} is unreadable (${detail}); ${disposition}; restore it from that copy or repair it by hand; no command reads or writes this store until then`,
    );
    this.name = 'StateFileUnreadableError';
    this.filePath = filePath;
    this.quarantinePath = quarantinePath;
    this.detail = detail;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** UTC stamp in the compact yyyymmddThhmmss.SSSZ form used in quarantine names. */
function quarantineUtcStamp(): string {
  const now = new Date();
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const pad3 = (n: number): string => String(n).padStart(3, '0');
  return (
    `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}` +
    `T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}` +
    `.${pad3(now.getUTCMilliseconds())}Z`
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A fresh quarantine copy name for `basename` given the first 12 hex of the
 * sha256 of the copy's bytes; always matches `quarantineCopyPattern(basename)`.
 */
export function nextQuarantineCopyName(basename: string, digest12: string): string {
  return `${basename}.${quarantineUtcStamp()}-${quarantineCounter++}.${digest12}`;
}

/** The quarantine copy name pattern for one store basename (see `quarantineUnreadable`). */
function quarantineCopyPattern(basename: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(basename)}\\.(\\d{8}T\\d{6}\\.\\d{3}Z)-(\\d+)\\.[0-9a-f]{12}(?:-dup(\\d+))?$`,
  );
}

/**
 * Best-effort housekeeping: keep only the 5 newest quarantine copies for a
 * basename by name order, and never delete the copy just written. Protected
 * names are never deleted and are kept in addition to the five. Every
 * candidate is tried even if an `rm` fails; returns the count of failures.
 */
async function pruneQuarantineCopies(
  quarantineDir: string,
  basename: string,
  justWrittenName: string,
  fsImpl: QuarantineFs,
  protectNames: readonly string[],
): Promise<number> {
  const pattern = quarantineCopyPattern(basename);
  let entries: string[];
  try {
    entries = await fsImpl.readdir(quarantineDir);
  } catch {
    return 1;
  }
  const copies = entries
    .filter((name) => pattern.test(name))
    .sort((a, b) => {
      const matchA = pattern.exec(a);
      const matchB = pattern.exec(b);
      if (matchA !== null && matchB !== null) {
        if (matchA[1] !== matchB[1]) {
          return matchA[1].localeCompare(matchB[1]);
        }
        const counterDiff = Number(matchA[2]) - Number(matchB[2]);
        if (counterDiff !== 0) {
          return counterDiff;
        }
        const dupA = matchA[3] !== undefined ? Number(matchA[3]) : 0;
        const dupB = matchB[3] !== undefined ? Number(matchB[3]) : 0;
        if (dupA !== dupB) {
          return dupA - dupB;
        }
      }
      return a.localeCompare(b);
    });
  // The copy just written is always kept, even when a clock step makes it
  // sort as the oldest; the other four kept are the newest of the rest.
  const others = copies.filter((name) => name !== justWrittenName && !protectNames.includes(name));
  const candidates = others.slice(0, Math.max(0, others.length - 4));
  let failures = 0;
  for (const oldest of candidates) {
    try {
      await fsImpl.rm(path.join(quarantineDir, oldest), { force: true });
    } catch {
      failures += 1;
    }
  }
  return failures;
}

/**
 * Quarantine an unreadable or invalid state file: write the exact `bytes` the
 * reader held into a
 * `<dirname>/quarantine/<basename>.<UTC stamp>-<n>.<first 12 hex of sha256>`
 * file (directory mode 0o700, copy mode 0o600, never overwriting an existing
 * copy, reusing a pre-existing copy only when its contents equal `bytes`, and
 * keeping the 5 newest copies per basename), then throw
 * `StateFileUnreadableError`. Only a failed write of the copy yields
 * `quarantinePath: null`; a later `chmod` or prune failure still reports the
 * written `quarantinePath`.
 */
/** Write `bytes` under the first free name: `baseName`, then `-dup1` … `-dup5` on EEXIST. */
async function writeFirstFreeCopy(
  quarantineDir: string,
  baseName: string,
  bytes: Buffer,
  fsImpl: QuarantineFs,
  dupIndex = 0,
): Promise<string> {
  const candidateName = dupIndex === 0 ? baseName : `${baseName}-dup${dupIndex}`;
  try {
    await fsImpl.writeFile(path.join(quarantineDir, candidateName), bytes, { mode: 0o600, flag: 'wx' });
    return candidateName;
  } catch (error: unknown) {
    if (errorCodeOf(error) !== 'EEXIST' || dupIndex === 5) {
      throw error;
    }
    return writeFirstFreeCopy(quarantineDir, baseName, bytes, fsImpl, dupIndex + 1);
  }
}

export interface QuarantineCopy {
  readonly quarantinePath: string;
  /** True when an existing copy with equal bytes was reused and nothing was written. */
  readonly reused: boolean;
  readonly chmodFailed: boolean;
  readonly pruneFailures: number;
}

export interface KeepQuarantineCopyOptions {
  /** Quarantine copy names that pruning must never delete. */
  readonly protectNames?: readonly string[];
}

/**
 * Keep `bytes` as a quarantine copy of `filePath` (same naming, modes,
 * reuse-on-equal-bytes and pruning as `quarantineUnreadable`). Throws the
 * underlying error only when no copy could be written.
 */
export async function keepQuarantineCopy(
  filePath: string,
  bytes: Buffer,
  options: KeepQuarantineCopyOptions = {},
  fsImpl: QuarantineFs = fs,
): Promise<QuarantineCopy> {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const basename = path.basename(filePath);
  const quarantineDir = path.join(path.dirname(filePath), 'quarantine');
  const existingPattern = new RegExp(
    `^${escapeRegExp(basename)}\\.\\d{8}T\\d{6}\\.\\d{3}Z-\\d+\\.${digest}(?:-dup\\d+)?$`,
  );
  const lstat = fsImpl.lstat ?? fs.lstat;
  try {
    const stat = await lstat(quarantineDir);
    if (!stat.isDirectory()) {
      throw new Error('quarantine directory is not a real directory');
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('quarantine directory is not a real directory');
    }
    // The directory may not exist yet; write a new copy.
  }
  let entries: string[] = [];
  try {
    entries = await fsImpl.readdir(quarantineDir);
  } catch {
    // The directory may not exist yet; write a new copy.
  }
  const matches = await Promise.all(
    entries
      .filter((name) => existingPattern.test(name))
      .map(async (name) => {
        const existingPath = path.join(quarantineDir, name);
        try {
          if (fsImpl.lstat !== undefined && !(await fsImpl.lstat(existingPath)).isFile()) {
            return null;
          }
          return Buffer.from(await fsImpl.readFile(existingPath)).equals(bytes) ? existingPath : null;
        } catch {
          return null;
        }
      }),
  );
  const reusedPath = matches.find((match) => match !== null);
  if (typeof reusedPath === 'string') {
    return { quarantinePath: reusedPath, reused: true, chmodFailed: false, pruneFailures: 0 };
  }
  const baseName = nextQuarantineCopyName(basename, digest);
  await fsImpl.mkdir(quarantineDir, { recursive: true, mode: 0o700 });
  const writtenName = await writeFirstFreeCopy(quarantineDir, baseName, bytes, fsImpl);
  const quarantinePath = path.join(quarantineDir, writtenName);
  let chmodFailed = false;
  try {
    await fsImpl.chmod(quarantineDir, 0o700);
  } catch {
    chmodFailed = true;
  }
  try {
    await fsImpl.chmod(quarantinePath, 0o600);
  } catch {
    chmodFailed = true;
  }
  const pruneFailures = await pruneQuarantineCopies(
    quarantineDir,
    basename,
    writtenName,
    fsImpl,
    options.protectNames ?? [],
  );
  return { quarantinePath, reused: false, chmodFailed, pruneFailures };
}

export async function quarantineUnreadable(
  filePath: string,
  detail: string,
  bytes: Buffer,
  fsImpl: QuarantineFs = fs,
): Promise<never> {
  let copy: QuarantineCopy;
  try {
    copy = await keepQuarantineCopy(filePath, bytes, {}, fsImpl);
  } catch (error: unknown) {
    throw new StateFileUnreadableError(filePath, null, detail, error);
  }
  if (copy.reused) {
    throw new StateFileUnreadableError(filePath, copy.quarantinePath, detail);
  }
  throw new StateFileUnreadableError(filePath, copy.quarantinePath, detail, undefined, {
    chmodFailed: copy.chmodFailed,
    pruneFailures: copy.pruneFailures,
  });
}

/**
 * Error thrown by a store opened read-only (telemetry plan §3.3) when its JSON state file cannot be
 * parsed or validated. Unlike `StateFileUnreadableError`, nothing was copied: a read-only reader never
 * writes, locks, creates or quarantines anything.
 */
export class StateFileUnreadableReadOnlyError extends Error {
  readonly filePath: string;
  readonly detail: string;

  constructor(filePath: string, detail: string) {
    super(
      `State file ${filePath} is unreadable (${detail}); this read-only read kept no copy and wrote nothing`,
    );
    this.name = 'StateFileUnreadableReadOnlyError';
    this.filePath = filePath;
    this.detail = detail;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Error thrown when a write reaches a store opened read-only. Nothing was locked, read or written. */
export class ReadOnlyStateStoreError extends Error {
  readonly storeName: string;

  constructor(storeName: string) {
    super(`${storeName} was opened read-only and refuses every write`);
    this.name = 'ReadOnlyStateStoreError';
    this.storeName = storeName;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The unreadable-file path of every store reader: a writable store quarantines the bytes exactly as
 * `quarantineUnreadable` does; a read-only store throws `StateFileUnreadableReadOnlyError` and touches
 * nothing on disk.
 */
export async function rejectUnreadableStateFile(
  filePath: string,
  detail: string,
  bytes: Buffer,
  readOnly: boolean,
  fsImpl: QuarantineFs = fs,
): Promise<never> {
  if (readOnly) {
    throw new StateFileUnreadableReadOnlyError(filePath, detail);
  }
  return quarantineUnreadable(filePath, detail, bytes, fsImpl);
}

/** Throws `ReadOnlyStateStoreError` when `readOnly`; every write method of a store calls it first. */
export function assertStoreWritable(readOnly: boolean, storeName: string): void {
  if (readOnly) {
    throw new ReadOnlyStateStoreError(storeName);
  }
}

// ---------------------------------------------------------------------------
// State-file inspection (E1b): the one parser every store reader and
// `fleet-v2 state check` share, so a check and a read can never disagree.
// ---------------------------------------------------------------------------

/** Outcome of parsing one JSON record-list state file's bytes. */
export type RecordListInspection<T> =
  | { readonly status: 'ok'; readonly records: readonly T[] }
  | { readonly status: 'unreadable'; readonly detail: string; readonly recordIndex: number | null };

/**
 * Pure: parse `bytes` as a JSON array and turn each element into a record
 * with `parseRecord`; `undefined` or a throw marks the element invalid. The
 * detail strings are exactly the ones the readers pass to
 * `quarantineUnreadable`.
 */
export function inspectRecordListBytes<T>(
  bytes: Buffer,
  parseRecord: (raw: unknown) => T | undefined,
): RecordListInspection<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'unreadable', detail: 'not valid JSON', recordIndex: null };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'unreadable', detail: 'expects a record list', recordIndex: null };
  }
  const records: T[] = [];
  for (const [index, raw] of parsed.entries()) {
    let record: T | undefined;
    try {
      record = parseRecord(raw);
    } catch {
      record = undefined;
    }
    if (record === undefined) {
      return {
        status: 'unreadable',
        detail: `record ${index} failed validation`,
        recordIndex: index,
      };
    }
    records.push(record);
  }
  return { status: 'ok', records };
}

export const UNKNOWN_SCHEMA_VERSION_REASON = 'unknown-schema-version' as const;

/**
 * Thrown when a state store holds a record whose `schemaVersion` is not
 * accepted by this reader (plan §4.5, D6). Never echoes the stored value and
 * never quarantines the file.
 */
export class StateFileUnknownVersionError extends Error {
  readonly filePath: string;
  readonly recordIndex: number;
  readonly reason = UNKNOWN_SCHEMA_VERSION_REASON;
  readonly detail: string;

  constructor(filePath: string, recordIndex: number) {
    const detail = `record ${recordIndex} has an unsupported schemaVersion (${UNKNOWN_SCHEMA_VERSION_REASON})`;
    super(
      `State file refused (${detail}); nothing was quarantined — upgrade fleet-v2 to a reader that accepts this schemaVersion`,
    );
    this.name = 'StateFileUnknownVersionError';
    this.filePath = filePath;
    this.recordIndex = recordIndex;
    this.detail = detail;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Migration rule (plan §4.5, D6):
 * - absent `schemaVersion` on disk reads as `1` forever (D6);
 * - `acceptedVersions` must include `writerVersion` (bump only together with a
 *   reader that accepts it);
 * - whenever `writerVersion > 1`, `acceptedVersions` must also include
 *   `writerVersion - 1` (a reader always accepts the previous version).
 */
export interface StoreSchemaVersionPolicy<V extends number = number> {
  readonly writerVersion: V;
  readonly acceptedVersions: readonly number[];
}

export function assertValidSchemaVersionPolicy<V extends number>(
  storeName: string,
  policy: StoreSchemaVersionPolicy<V>,
): StoreSchemaVersionPolicy<V> {
  if (!Number.isInteger(policy.writerVersion) || policy.writerVersion < 1) {
    throw new Error(`${storeName}: writerVersion must be a positive integer`);
  }
  if (!policy.acceptedVersions.includes(policy.writerVersion)) {
    throw new Error(
      `${storeName}: writer bumps schemaVersion only together with a reader that accepts it`,
    );
  }
  if (policy.writerVersion > 1 && !policy.acceptedVersions.includes(policy.writerVersion - 1)) {
    throw new Error(
      `${storeName}: reader must still accept previous schemaVersion ${policy.writerVersion - 1}`,
    );
  }
  return policy;
}

export type StoreRecordVersionCheck =
  | { readonly status: 'ok'; readonly schemaVersion: number }
  | { readonly status: 'unknown-version' }
  | { readonly status: 'invalid' };

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkAcceptedVersion(
  policy: StoreSchemaVersionPolicy,
  version: unknown,
): StoreRecordVersionCheck {
  if (typeof version === 'number' && Number.isInteger(version) && policy.acceptedVersions.includes(version)) {
    return { status: 'ok', schemaVersion: version };
  }
  return { status: 'unknown-version' };
}

/**
 * Pure: inspect `raw`'s own `schemaVersion` descriptor without invoking getters.
 * Absent `schemaVersion` reads as `1` (D6). Non-objects and accessor properties
 * are `'invalid'` (corrupt); any unaccepted present `schemaVersion` is `'unknown-version'`.
 */
export function readStoreRecordSchemaVersion(
  raw: unknown,
  policy: StoreSchemaVersionPolicy,
): StoreRecordVersionCheck {
  if (!isPlainRecordObject(raw)) {
    return { status: 'invalid' };
  }
  const descriptor = Object.getOwnPropertyDescriptor(raw, 'schemaVersion');
  if (descriptor === undefined) {
    return checkAcceptedVersion(policy, 1);
  }
  if (!('value' in descriptor) || !descriptor.enumerable) {
    return { status: 'invalid' };
  }
  return checkAcceptedVersion(policy, descriptor.value);
}

export type VersionedRecordParseResult<T> =
  | { readonly status: 'ok'; readonly record: T; readonly schemaVersion: number }
  | { readonly status: 'unknown-version' }
  | { readonly status: 'invalid' };

export type VersionedRecordListInspection<T> =
  | {
      readonly status: 'ok';
      readonly records: readonly T[];
      readonly schemaVersions: readonly number[];
    }
  | {
      readonly status: 'unknown-version';
      readonly detail: string;
      readonly recordIndex: number;
    }
  | {
      readonly status: 'unreadable';
      readonly detail: string;
      readonly recordIndex: number | null;
    };

function parseVersionedElement<T>(
  raw: unknown,
  parseRecord: (raw: unknown) => VersionedRecordParseResult<T>,
): VersionedRecordParseResult<T> {
  try {
    return parseRecord(raw);
  } catch {
    return { status: 'invalid' };
  }
}

/**
 * Pure: parse `bytes` as a JSON array and inspect each element's
 * `schemaVersion` (D6). The first `'unknown-version'` element refuses the
 * whole file immediately; the first invalid element is remembered and the
 * scan continues, so an unknown version later in the list still wins. When
 * `limits` is given, an oversized byte buffer or record list is refused as
 * unreadable before any parsing.
 */
export function inspectVersionedRecordListBytes<T>(
  bytes: Buffer,
  parseRecord: (raw: unknown) => VersionedRecordParseResult<T>,
  limits?: { readonly maxBytes?: number; readonly maxRecords?: number },
): VersionedRecordListInspection<T> {
  if (limits?.maxBytes !== undefined && bytes.byteLength > limits.maxBytes) {
    return { status: 'unreadable', detail: 'store exceeds maximum byte size', recordIndex: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'unreadable', detail: 'not valid JSON', recordIndex: null };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'unreadable', detail: 'expects a record list', recordIndex: null };
  }
  if (limits?.maxRecords !== undefined && parsed.length > limits.maxRecords) {
    return { status: 'unreadable', detail: 'store exceeds maximum record count', recordIndex: null };
  }
  const records: T[] = [];
  const versionSet = new Set<number>();
  let firstInvalidIndex: number | null = null;
  for (const [index, raw] of parsed.entries()) {
    const check = parseVersionedElement(raw, parseRecord);
    if (check.status === 'unknown-version') {
      return {
        status: 'unknown-version',
        detail: `record ${index} has an unsupported schemaVersion (${UNKNOWN_SCHEMA_VERSION_REASON})`,
        recordIndex: index,
      };
    }
    if (check.status === 'invalid') {
      if (firstInvalidIndex === null) {
        firstInvalidIndex = index;
      }
      continue;
    }
    records.push(check.record);
    versionSet.add(check.schemaVersion);
  }
  if (firstInvalidIndex !== null) {
    return {
      status: 'unreadable',
      detail: `record ${firstInvalidIndex} failed validation`,
      recordIndex: firstInvalidIndex,
    };
  }
  return {
    status: 'ok',
    records,
    schemaVersions: [...versionSet].sort((left, right) => left - right),
  };
}

/** A store file's inspection without its records. */
export type StateFileInspection =
  | {
      readonly status: 'ok';
      readonly recordCount: number;
      readonly schemaVersions?: readonly number[];
      /** A fixed note for a readable store that is not fully well-formed (a projection header). */
      readonly detail?: string;
    }
  | {
      readonly status: 'unknown-version';
      readonly detail: string;
      readonly recordIndex: number;
    }
  | {
      readonly status: 'unreadable';
      readonly detail: string;
      readonly recordIndex: number | null;
    };

/** A read-only look at one file on disk. */
export type StateFileReadResult =
  | StateFileInspection
  | { readonly status: 'missing' }
  | { readonly status: 'read-error'; readonly code: string };

export interface QuarantineCopyCheck {
  readonly name: string;
  readonly path: string;
  readonly sizeBytes: number | null;
  readonly result: StateFileReadResult;
}

export interface StateFileCheck {
  readonly basename: string;
  readonly filePath: string;
  readonly result: StateFileReadResult;
  readonly quarantineCopies: readonly QuarantineCopyCheck[];
}

export type QuarantineCopyRead =
  | { readonly status: 'read'; readonly name: string; readonly path: string; readonly bytes: Buffer }
  | { readonly status: 'refused'; readonly reason: string };

export interface RestoreStateFileRequest {
  readonly stateDir: string;
  readonly candidate: Buffer;
  /** sha256 hex of the current bytes the operator was shown; null when the file was missing. */
  readonly expectedCurrentSha256: string | null;
  /** The candidate's own quarantine name, so pruning keeps it. */
  readonly protectNames?: readonly string[];
  readonly lockTimeoutMs?: number;
}

export type RestoreStateFileOutcome =
  | { readonly status: 'restored'; readonly recordCount: number; readonly previousCopyPath: string | null }
  | { readonly status: 'refused'; readonly reason: string };

/** One JSON state store a context owns, as `fleet-v2 state` sees it. */
export interface StateFileDescriptor {
  readonly basename: string;
  /** Pure: the same parse and validation the store's reader applies. */
  inspect(bytes: Buffer): StateFileInspection;
  /** True only for a quarantine copy name of this store. */
  isQuarantineCopyName(name: string): boolean;
  /** Read-only: never writes, locks, creates or quarantines anything. */
  check(stateDir: string): Promise<StateFileCheck>;
  /** Read a quarantine copy of this store: a bare name inside <stateDir>/quarantine or a path directly in it (relative paths resolve against the current directory, like any shell path); never a symlink. */
  readQuarantineCopy(stateDir: string, from: string): Promise<QuarantineCopyRead>;
  /** Under the store's lock: re-validate, compare-and-swap on the current bytes, keep them as a quarantine copy, write the candidate's exact bytes atomically. */
  restore(request: RestoreStateFileRequest): Promise<RestoreStateFileOutcome>;
}

function errorCodeOf(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return 'unknown';
}

async function readAndInspect(
  filePath: string,
  inspect: (bytes: Buffer) => StateFileInspection,
): Promise<StateFileReadResult> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    return code === 'ENOENT' ? { status: 'missing' } : { status: 'read-error', code };
  }
  return inspect(bytes);
}

async function checkQuarantineCopy(
  quarantineDir: string,
  name: string,
  inspect: (bytes: Buffer) => StateFileInspection,
): Promise<QuarantineCopyCheck> {
  const copyPath = path.join(quarantineDir, name);
  try {
    const stat = await fs.lstat(copyPath);
    if (!stat.isFile()) {
      return {
        name,
        path: copyPath,
        sizeBytes: null,
        result: { status: 'read-error', code: 'not a regular file' },
      };
    }
    return { name, path: copyPath, sizeBytes: stat.size, result: await readAndInspect(copyPath, inspect) };
  } catch (error: unknown) {
    return { name, path: copyPath, sizeBytes: null, result: { status: 'read-error', code: errorCodeOf(error) } };
  }
}

async function readQuarantineCopyFor(
  basename: string,
  pattern: RegExp,
  stateDir: string,
  from: string,
): Promise<QuarantineCopyRead> {
  const quarantineDir = path.join(stateDir, 'quarantine');
  const candidatePath = path.basename(from) === from ? path.join(quarantineDir, from) : path.resolve(from);
  const name = path.basename(candidatePath);
  if (!pattern.test(name)) {
    return { status: 'refused', reason: `${name} is not a quarantine copy of ${basename}` };
  }
  let quarantineReal: string;
  try {
    quarantineReal = await fs.realpath(quarantineDir);
  } catch {
    return { status: 'refused', reason: `${quarantineDir} does not exist` };
  }
  let parentReal: string;
  try {
    parentReal = await fs.realpath(path.dirname(candidatePath));
  } catch {
    return { status: 'refused', reason: `${path.dirname(candidatePath)} does not exist` };
  }
  if (parentReal !== quarantineReal) {
    return { status: 'refused', reason: `--from must name a file directly inside ${quarantineDir}` };
  }
  const realPath = path.join(quarantineReal, name);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(realPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    if (code === 'ELOOP') {
      return { status: 'refused', reason: `${name} is a symbolic link` };
    }
    return { status: 'refused', reason: `${name} could not be opened (${code})` };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { status: 'refused', reason: `${name} is not a regular file` };
    }
    return { status: 'read', name, path: realPath, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

export async function restoreRecordListStore(
  basename: string,
  inspect: (bytes: Buffer) => StateFileInspection,
  request: RestoreStateFileRequest,
  /** Runs inside the store's lock, before anything is written; a string refuses the restore with that reason. */
  guardInsideLock?: () => Promise<string | null>,
): Promise<RestoreStateFileOutcome> {
  const filePath = path.join(request.stateDir, basename);
  return withFileLock<RestoreStateFileOutcome>(
    `${filePath}.lock`,
    async () => {
      const candidateInspection = inspect(request.candidate);
      if (candidateInspection.status !== 'ok') {
        return { status: 'refused', reason: `the candidate is unreadable (${candidateInspection.detail})` };
      }
      const recordCount = candidateInspection.recordCount;
      let current: Buffer | null;
      try {
        current = await fs.readFile(filePath);
      } catch (error: unknown) {
        const code = errorCodeOf(error);
        if (code === 'ENOENT') {
          current = null;
        } else {
          return { status: 'refused', reason: `the current file could not be read (${code})` };
        }
      }
      const currentSha = current === null ? null : createHash('sha256').update(current).digest('hex');
      if (currentSha !== request.expectedCurrentSha256) {
        return { status: 'refused', reason: 'the store changed since it was inspected; run state restore again' };
      }
      const currentInspection = current === null ? null : inspect(current);
      if (currentInspection?.status === 'ok') {
        return { status: 'refused', reason: `${basename} is readable; state restore replaces only a missing or unreadable store` };
      }
      if (currentInspection?.status === 'unknown-version') {
        return {
          status: 'refused',
          reason: `${basename} has an unsupported schemaVersion; state restore replaces only a missing or unreadable store`,
        };
      }
      const guardReason = guardInsideLock === undefined ? null : await guardInsideLock();
      if (guardReason !== null) {
        return { status: 'refused', reason: guardReason };
      }
      let previousCopyPath: string | null = null;
      if (current !== null) {
        try {
          const copy = await keepQuarantineCopy(filePath, current, { protectNames: request.protectNames ?? [] });
          previousCopyPath = copy.quarantinePath;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { status: 'refused', reason: `the current bytes could not be kept (${message}); nothing was written` };
        }
      }
      await writeBytesAtomically(filePath, request.candidate);
      return { status: 'restored', recordCount, previousCopyPath };
    },
    { timeoutMs: request.lockTimeoutMs ?? 10_000 },
  );
}

/** Build the descriptor of one record-list store from the parser its reader uses.
 * `validateList`, when given, runs once over the parsed records after every
 * record parsed; a returned string marks the whole file unreadable with that
 * detail, exactly as the store's own reader would refuse it. */
export function describeRecordListStore<T>(
  basename: string,
  parseRecord: (raw: unknown) => T | undefined,
  validateList?: (records: readonly T[]) => string | undefined,
): StateFileDescriptor {
  const pattern = quarantineCopyPattern(basename);
  const inspect = (bytes: Buffer): StateFileInspection => {
    const result = inspectRecordListBytes(bytes, parseRecord);
    if (result.status !== 'ok') {
      return result;
    }
    const listError = validateList === undefined ? undefined : validateList(result.records);
    return listError === undefined
      ? { status: 'ok', recordCount: result.records.length }
      : { status: 'unreadable', detail: listError, recordIndex: null };
  };
  return {
    basename,
    inspect,
    isQuarantineCopyName: (name: string): boolean => pattern.test(name),
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const filePath = path.join(stateDir, basename);
      const result = await readAndInspect(filePath, inspect);
      const quarantineDir = path.join(stateDir, 'quarantine');
      let names: string[];
      try {
        names = await fs.readdir(quarantineDir);
      } catch {
        names = [];
      }
      const quarantineCopies = await Promise.all(
        names
          .filter((entry) => pattern.test(entry))
          .sort((a, b) => a.localeCompare(b))
          .map((name) => checkQuarantineCopy(quarantineDir, name, inspect)),
      );
      return { basename, filePath, result, quarantineCopies };
    },
    readQuarantineCopy: (stateDir, from) => readQuarantineCopyFor(basename, pattern, stateDir, from),
    restore: (request) => restoreRecordListStore(basename, inspect, request),
  };
}

/**
 * Build the descriptor of one versioned record-list store: the `inspect`
 * runs the schema-version check first, so an unsupported `schemaVersion`
 * reports `'unknown-version'` (never quarantined) and a valid file reports
 * the observed `schemaVersions`.
 */
export function describeVersionedRecordListStore<T>(
  basename: string,
  parseRecord: (raw: unknown) => VersionedRecordParseResult<T>,
  validateList?: (records: readonly T[]) => string | undefined,
  limits?: { readonly maxBytes?: number; readonly maxRecords?: number },
): StateFileDescriptor {
  const pattern = quarantineCopyPattern(basename);
  const inspect = (bytes: Buffer): StateFileInspection => {
    const result = inspectVersionedRecordListBytes(bytes, parseRecord, limits);
    if (result.status !== 'ok') {
      return result;
    }
    const listError = validateList === undefined ? undefined : validateList(result.records);
    return listError === undefined
      ? { status: 'ok', recordCount: result.records.length, schemaVersions: result.schemaVersions }
      : { status: 'unreadable', detail: listError, recordIndex: null };
  };
  return {
    basename,
    inspect,
    isQuarantineCopyName: (name: string): boolean => pattern.test(name),
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const filePath = path.join(stateDir, basename);
      const result = await readAndInspect(filePath, inspect);
      const quarantineDir = path.join(stateDir, 'quarantine');
      let names: string[];
      try {
        names = await fs.readdir(quarantineDir);
      } catch {
        names = [];
      }
      const quarantineCopies = await Promise.all(
        names
          .filter((entry) => pattern.test(entry))
          .sort((a, b) => a.localeCompare(b))
          .map((name) => checkQuarantineCopy(quarantineDir, name, inspect)),
      );
      return { basename, filePath, result, quarantineCopies };
    },
    readQuarantineCopy: (stateDir, from) => readQuarantineCopyFor(basename, pattern, stateDir, from),
    restore: (request) => restoreRecordListStore(basename, inspect, request),
  };
}
