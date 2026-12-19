/**
 * FanOutPlanRepositoryAdapter implements FanOutPlanRepositoryPort over a
 * per-installation plan store (plan §3.4, FANOUT-13). With a `stateDir` every
 * plan is one JSON file `<stateDir>/fan-out-plans/<sha256(planId)>.json`
 * holding a single version-1 `FanOutPlanRecord`; without one the records live
 * in process memory only.
 *
 * Guarantees:
 *  - never throws on runtime input: every failure is a typed refusal with a
 *    fixed reason code; no input value, path or file content is echoed;
 *  - create-only: a repeat `savePlan` of an identical plan answers
 *    `already-saved`; a different plan under the same id is refused
 *    `plan-conflict` and the first record stands;
 *  - writes are atomic (unique temp file, fsync, rename, directory fsync); a
 *    torn or partial file reads as `unreadable`, never as absent, and is never
 *    overwritten by a save; a temp file left by a crash is removed by the next
 *    write under the lock;
 *  - an unreadable, oversized or unknown-version plan is `unreadable`, never
 *    `not-found`; the stored record count is capped;
 *  - the state directory is resolved once at construction; a symlinked
 *    `fan-out-plans` directory is refused and record files are opened with
 *    O_NOFOLLOW, so no link leads out of the state directory;
 *  - a stale store lock (crashed holder) fails closed as `store-busy`.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  promises as fs,
  realpathSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import {
  FAN_OUT_PLAN_MAX_BYTES,
  FAN_OUT_PLAN_MAX_COUNT,
} from '../../application/ports/out/FanOutPlanRepositoryPort.out-port.js';
import type {
  FanOutPlanRead,
  FanOutPlanRepositoryPort,
  FanOutPlanSaveDecision,
} from '../../application/ports/out/FanOutPlanRepositoryPort.out-port.js';
import { readFanOutPlanRecord } from '../../domain/fan-out-plan.js';
import type { FanOutPlanRecord } from '../../domain/fan-out-plan.js';
import { containsSecretShape } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

const PLANS_DIR = 'fan-out-plans';
const LOCK_FILE = '.store.lock';
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const PLAN_ID_MAX_BYTES = 128;
const WORK_ORDER_ID_MAX_BYTES = 256;
/** The names this adapter gives its temp files; nothing else in the directory is touched. */
const ORPHAN_TEMP_PATTERN = /^[0-9a-f]{64}\.\d+-[0-9a-f]{12}\.tmp$/;

export interface FanOutPlanRepositoryAdapterOptions {
  /** When set, plans persist under `<stateDir>/fan-out-plans`; otherwise in memory. */
  readonly stateDir?: string;
  /** The exclusive-store-lock wait cap in milliseconds (default 5000). */
  readonly lockTimeoutMs?: number;
  /** Proxy detector injected for tests; defaults to `util.types.isProxy`. */
  readonly isProxy?: IsProxy;
}

type Refusal =
  | 'invalid-plan'
  | 'plan-conflict'
  | 'store-full'
  | 'store-busy'
  | 'store-unavailable';

class StoreUnavailableError extends Error {}
class StoreBusyError extends Error {}

function refused(reason: Refusal): FanOutPlanSaveDecision {
  return { outcome: 'refused', reason };
}

/** A data property of `value` without running a getter or a Proxy trap. */
function own(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  try {
    const code = own(error, 'code');
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The canonical serialized form of a validated record; identical plans serialize identically. */
function serializeRecord(record: FanOutPlanRecord): string {
  return JSON.stringify(record);
}

/** True when an id cannot be looked up: not a string, empty, oversized or secret-shaped. */
function invalidLookupId(value: unknown, maxBytes: number): boolean {
  if (typeof value !== 'string') return true;
  if (value.trim().length === 0) return true;
  if (new TextEncoder().encode(value).byteLength > maxBytes) return true;
  return containsSecretShape(value);
}

/** Read and validate one incoming plan; `null` when it is not a version-1 plan. */
function decodePlan(plan: unknown, isProxy: IsProxy): FanOutPlanRecord | null {
  const read = readFanOutPlanRecord(plan, undefined, isProxy);
  return read.ok ? read.record : null;
}

/** A plan file read: the record, `not-found`, or a fixed refusal. */
type FileRead = FanOutPlanRecord | 'not-found' | { readonly ok: false; readonly reason: string };

/** A record file opened for reading, or how it refused to open. */
type OpenedPlanFile = { readonly file: fs.FileHandle } | 'absent' | { readonly reason: string };

export class FanOutPlanRepositoryAdapter implements FanOutPlanRepositoryPort {
  /** `memory` when no state directory was configured, `file` otherwise. */
  readonly mode: 'memory' | 'file';

  private readonly memory = new Map<string, FanOutPlanRecord>();
  private memoryTail: Promise<unknown> = Promise.resolve();
  /** The resolved `fan-out-plans` directory; `null` when memory-only or unusable. */
  private readonly plansDir: string | null;
  private readonly lockTimeoutMs: number;
  private readonly isProxy: IsProxy;

  constructor(options: FanOutPlanRepositoryAdapterOptions = {}) {
    const stateDir = own(options, 'stateDir');
    const lockMs = own(options, 'lockTimeoutMs');
    const injected = own(options, 'isProxy');
    this.isProxy = typeof injected === 'function' ? (injected as IsProxy) : types.isProxy;
    this.lockTimeoutMs =
      typeof lockMs === 'number' && Number.isFinite(lockMs) && lockMs > 0
        ? lockMs
        : DEFAULT_LOCK_TIMEOUT_MS;
    if (typeof stateDir !== 'string') {
      this.mode = 'memory';
      this.plansDir = null;
      return;
    }
    this.mode = 'file';
    this.plansDir = FanOutPlanRepositoryAdapter.resolvePlansDir(stateDir);
  }

  /**
   * Resolve the state directory once and prepare `fan-out-plans` under it.
   * `null` when the directory is unusable: blank, a non-directory, or a
   * symlinked `fan-out-plans` entry. Never writes outside the configured dir.
   */
  private static resolvePlansDir(stateDir: string): string | null {
    try {
      if (stateDir.trim().length === 0 || stateDir.includes('\0')) return null;
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const physical = realpathSync(stateDir);
      if (!statSync(physical).isDirectory()) return null;
      const plansPath = join(physical, PLANS_DIR);
      try {
        mkdirSync(plansPath, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') return null;
      }
      const entry = lstatSync(plansPath);
      if (!entry.isDirectory() || entry.isSymbolicLink()) return null;
      return plansPath;
    } catch {
      return null;
    }
  }

  async savePlan(plan: unknown): Promise<FanOutPlanSaveDecision> {
    try {
      const record = decodePlan(plan, this.isProxy);
      if (record === null) return refused('invalid-plan');
      const body = serializeRecord(record);
      if (Buffer.byteLength(body, 'utf8') > FAN_OUT_PLAN_MAX_BYTES) return refused('invalid-plan');
      const key = sha256Hex(record.planId);
      return await this.exclusive(async (dir) => {
        const current = await this.readOne(dir, key);
        if (current.status === 'unreadable') return refused('store-unavailable');
        if (current.status === 'ok') {
          return serializeRecord(current.record) === body
            ? { outcome: 'already-saved' as const }
            : refused('plan-conflict');
        }
        if ((await this.countPlans(dir)) >= FAN_OUT_PLAN_MAX_COUNT) return refused('store-full');
        await this.writeOne(dir, key, record, body);
        return { outcome: 'saved' as const };
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  async findPlanById(planId: unknown): Promise<FanOutPlanRead> {
    try {
      if (invalidLookupId(planId, PLAN_ID_MAX_BYTES)) {
        return { status: 'refused', reason: 'invalid-request' };
      }
      const key = sha256Hex(planId as string);
      if (this.mode === 'memory') {
        const record = this.memory.get(key);
        return record === undefined ? { status: 'not-found' } : { status: 'ok', record };
      }
      return await this.withPlansDir(async (dir) => this.readAsFind(await this.readRecordFile(join(dir, `${key}.json`))));
    } catch (error) {
      return this.readRefusalFor(error);
    }
  }

  async findPlanByWorkOrderId(workOrderId: unknown): Promise<FanOutPlanRead> {
    try {
      if (invalidLookupId(workOrderId, WORK_ORDER_ID_MAX_BYTES)) {
        return { status: 'refused', reason: 'invalid-request' };
      }
      if (this.mode === 'memory') return this.scanMemory(workOrderId as string);
      return await this.withPlansDir(async (dir) => this.scanFiles(dir, workOrderId as string));
    } catch (error) {
      return this.readRefusalFor(error);
    }
  }

  // ---------- exclusive section ----------

  private refusalFor(error: unknown): FanOutPlanSaveDecision {
    if (error instanceof StoreBusyError) return refused('store-busy');
    return refused('store-unavailable');
  }

  private readRefusalFor(_error: unknown): FanOutPlanRead {
    return { status: 'unreadable', reason: 'store-unavailable' };
  }

  /** Run `run` serialised: on the memory tail in memory mode, under the store lock on disk. */
  private async exclusive<T>(run: (dir: string | null) => Promise<T>): Promise<T> {
    if (this.mode === 'memory') {
      const result = this.memoryTail.then(() => run(null));
      this.memoryTail = result.catch(() => undefined);
      return result;
    }
    return this.withPlansDir(async (dir) =>
      this.withStoreLock(join(dir, LOCK_FILE), this.lockTimeoutMs, async () => {
        await this.removeOrphanTemps(dir);
        return run(dir);
      }),
    );
  }

  /** Open the `fan-out-plans` directory without following a link and run `use` against its path. */
  private async withPlansDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
    if (this.plansDir === null) throw new StoreUnavailableError();
    const stat = await fs.lstat(this.plansDir).catch(() => null);
    if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new StoreUnavailableError();
    }
    return use(this.plansDir);
  }

  /**
   * The exclusive store lock: an owner-only file created with O_EXCL and
   * O_NOFOLLOW whose content is never read, so a planted link or device is
   * never followed. A lock left by a crashed holder fails closed as
   * `store-busy`; the file is removed only while it is still the one this call
   * made.
   */
  private async withStoreLock<T>(lockPath: string, waitCapMs: number, work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + waitCapMs;
    let lockHandle: fs.FileHandle | null = null;
    while (lockHandle === null) {
      lockHandle = await FanOutPlanRepositoryAdapter.openLockFile(lockPath);
      if (lockHandle === null) {
        if (Date.now() >= deadline) throw new StoreBusyError();
        await new Promise((wake) => setTimeout(wake, 20));
      }
    }
    try {
      const held = await lockHandle.stat();
      try {
        return await work();
      } finally {
        await FanOutPlanRepositoryAdapter.releaseLockFile(lockPath, held);
      }
    } finally {
      await lockHandle.close().catch(() => undefined);
    }
  }

  /** Open the lock file exclusively; `null` on contention, a refusal on any other failure. */
  private static async openLockFile(lockPath: string): Promise<fs.FileHandle | null> {
    try {
      return await fs.open(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
    } catch (cause) {
      if (errorCode(cause) !== 'EEXIST') throw new StoreUnavailableError();
      return null;
    }
  }

  /** Remove the lock only while it still names the file this call acquired. */
  private static async releaseLockFile(lockPath: string, held: { ino: number; dev: number }): Promise<void> {
    const present = await fs.stat(lockPath).catch(() => null);
    if (present !== null && present.ino === held.ino && present.dev === held.dev) {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }

  // ---------- memory ----------

  private readMemory(key: string): FanOutPlanRecord | undefined {
    return this.memory.get(key);
  }

  private scanMemory(workOrderId: string): FanOutPlanRead {
    let match: FanOutPlanRecord | undefined;
    for (const record of this.memory.values()) {
      if (record.parts.some((part) => part.workOrderId === workOrderId)) {
        if (match !== undefined) return { status: 'unreadable', reason: 'ambiguous-work-order' };
        match = record;
      }
    }
    return match === undefined ? { status: 'not-found' } : { status: 'ok', record: match };
  }

  // ---------- files ----------

  private async readOne(dir: string | null, key: string): Promise<FanOutPlanRead> {
    if (dir === null) {
      const record = this.memory.get(key);
      return record === undefined ? { status: 'not-found' } : { status: 'ok', record };
    }
    return this.readAsFind(await this.readRecordFile(join(dir, `${key}.json`)));
  }

  private readAsFind(read: FileRead): FanOutPlanRead {
    if (read === 'not-found') return { status: 'not-found' };
    if ('ok' in read) return { status: 'unreadable', reason: read.reason };
    return { status: 'ok', record: read };
  }

  private async countPlans(dir: string | null): Promise<number> {
    if (dir === null) return this.memory.size;
    return (await fs.readdir(dir)).filter((name) => name.endsWith('.json')).length;
  }

  private async writeOne(dir: string | null, key: string, record: FanOutPlanRecord, body: string): Promise<void> {
    if (dir === null) {
      this.memory.set(key, record);
      return;
    }
    await this.writeFile(dir, key, body);
  }

  private async scanFiles(dir: string, workOrderId: string): Promise<FanOutPlanRead> {
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
    if (names.length > FAN_OUT_PLAN_MAX_COUNT) return { status: 'unreadable', reason: 'record-limit' };
    let match: FanOutPlanRecord | undefined;
    for (const name of names) {
      const read = await this.readRecordFile(join(dir, name));
      if (read === 'not-found') continue;
      if ('ok' in read) return { status: 'unreadable', reason: read.reason };
      if (read.parts.some((part) => part.workOrderId === workOrderId)) {
        if (match !== undefined) return { status: 'unreadable', reason: 'ambiguous-work-order' };
        match = read;
      }
    }
    return match === undefined ? { status: 'not-found' } : { status: 'ok', record: match };
  }

  /**
   * Open and decode one stored plan file: the record when well formed,
   * `not-found` when absent, a fixed refusal otherwise. Size-bounded by
   * `FAN_OUT_PLAN_MAX_BYTES`, opened without following a link.
   */
  private async readRecordFile(filePath: string): Promise<FileRead> {
    const opened = await FanOutPlanRepositoryAdapter.openPlanFile(filePath);
    if (opened === 'absent') return 'not-found';
    if ('reason' in opened) return { ok: false, reason: opened.reason };
    const file = opened.file;
    try {
      const details = await file.stat();
      if (!details.isFile()) return { ok: false, reason: 'not-a-regular-file' };
      if (details.size > FAN_OUT_PLAN_MAX_BYTES) return { ok: false, reason: 'record-too-large' };
      const chunk = Buffer.alloc(FAN_OUT_PLAN_MAX_BYTES + 1);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, 0);
      if (bytesRead > FAN_OUT_PLAN_MAX_BYTES) return { ok: false, reason: 'record-too-large' };
      const text = new TextDecoder('utf-8', { fatal: true }).decode(chunk.subarray(0, bytesRead));
      return FanOutPlanRepositoryAdapter.parsePlanFile(text);
    } catch {
      return { ok: false, reason: 'store-unavailable' };
    } finally {
      await file.close().catch(() => undefined);
    }
  }

  /** Open a plan file without following a link; a symlink or any other failure is a fixed refusal. */
  private static async openPlanFile(filePath: string): Promise<OpenedPlanFile> {
    let file: fs.FileHandle;
    try {
      file = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (cause) {
      switch (errorCode(cause)) {
        case 'ENOENT':
          return 'absent';
        case 'ELOOP':
          return { reason: 'symlink-refused' };
        default:
          return { reason: 'store-unavailable' };
      }
    }
    return { file };
  }

  /** Decode the bytes of one plan file; a domain refusal is reported, `not-valid-json` otherwise. */
  private static parsePlanFile(text: string): FileRead {
    try {
      const decoded = readFanOutPlanRecord(JSON.parse(text), undefined, types.isProxy);
      return decoded.ok ? decoded.record : { ok: false, reason: decoded.reason };
    } catch {
      return { ok: false, reason: 'not-valid-json' };
    }
  }

  /** Write `body` atomically: unique temp file, fsync, rename, then sync the directory entry. */
  private async writeFile(dir: string, key: string, body: string): Promise<void> {
    const destination = join(dir, `${key}.json`);
    const staging = join(dir, `${key}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    const file = await fs.open(staging, 'wx', 0o600);
    try {
      await file.writeFile(body, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await fs.rename(staging, destination);
    } catch (cause) {
      await fs.rm(staging, { force: true }).catch(() => undefined);
      throw cause;
    }
    await FanOutPlanRepositoryAdapter.syncDirectory(dir);
  }

  /** Make a rename durable by syncing the directory that holds it. */
  private static async syncDirectory(dir: string): Promise<void> {
    const directory = await fs.open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  /** Under the exclusive lock no writer is mid-write, so every temp file is an orphan of a crash. */
  private async removeOrphanTemps(dir: string): Promise<void> {
    try {
      for (const name of await fs.readdir(dir)) {
        if (ORPHAN_TEMP_PATTERN.test(name)) await fs.rm(join(dir, name), { force: true });
      }
    } catch {
      // best effort; an orphan never reads as a record
    }
  }
}