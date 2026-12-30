/**
 * AdvisoryStoreAdapter implements AdvisoryStorePort with one versioned JSON file at
 * `<stateDir>/sentinel/advisories.json`. The file is read through the bounded, no-follow store
 * reader, validated through ADV1's advisory-condition domain rules and written atomically with a
 * monotonic revision under `<stateDir>/sentinel/doctor.lock`.
 *
 * With no state directory the adapter is an in-memory store with the same validation and
 * compare-and-swap behaviour. `lockHeld` is for a caller that already owns the doctor's lock;
 * it never acquires the lock a second time. Reads never create a directory or a lock file, and
 * no refusal carries file bytes, a path or an input value.
 *
 * With `requireDirectory` a save refuses a missing state or sentinel directory and leaves the
 * disk as it found it: the lock helper creates the directory it locks in, so the directory is
 * checked before the lock is taken and an empty directory the helper created for a refused save
 * is removed again.
 */

import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { types } from 'node:util';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  applyAdvisoryVerdict,
  type AdvisoryCondition,
} from '../../domain/advisory-condition.js';
import { INVARIANT_IDS, isUnknownInvariantId } from '../../domain/invariant-checks.js';
import type {
  AdvisoryConditionRecord,
  AdvisoryExpectedRevision,
  AdvisoryStoreLoadResult,
  AdvisoryStorePort,
  AdvisoryStoreSaveResult,
  UnknownCheckAdvisoryRecord,
} from '../../application/ports/out/AdvisoryStorePort.out-port.js';
import {
  FileLockTimeoutError,
  readBoundedStoreBytes,
  withFileLock,
  writeBytesAtomically,
} from './file-store.js';

export const ADVISORY_STORE_SCHEMA_VERSION = 1;

const DEFAULT_MAX_BYTES = 1_048_576;
const DEFAULT_MAX_RECORDS = 512;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const MAX_RECORDS_LIMIT = 10_000;
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
interface DirectoryIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
}
const HOSTILE_SNAPSHOT_REASONS: readonly string[] = [
  'proxy',
  'accessor',
  'hostile',
  'detector-threw',
  'symbol-key',
  'not-enumerable',
  'cycle',
];

export interface AdvisoryStoreAdapterOptions {
  /** Omitted or blank selects the disposable in-memory store. */
  readonly stateDir?: string;
  /** The caller already owns `sentinel/doctor.lock`; do not acquire it again. */
  readonly lockHeld?: boolean;
  readonly lockTimeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRecords?: number;
  readonly readOnly?: boolean;
  /** Refuse an absent state or sentinel directory instead of treating it as an empty store. */
  readonly requireDirectory?: boolean;
  /** The runtime's Proxy detector; injected so domain validation never defaults to a lying detector. */
  readonly isProxy?: IsProxy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Two identities name the same directory only when the filesystem says so. */
function sameIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

function boundedPositive(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback;
}

/** Freeze a bounded, already-snapshotted plain value. */
function deepFreeze(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
}

/**
 * Validate one condition through ADV1's pure state-machine validator. Using the domain
 * transition with the record's own values keeps the store's field rules out of infrastructure:
 * the domain owns the record shape, its state tokens, its signature shape and its timestamps.
 */
function validCondition(value: unknown, isProxy: IsProxy): value is AdvisoryCondition {
  if (!isRecord(value)) return false;
  const checked = applyAdvisoryVerdict(
    {
      condition: value,
      projectId: value.projectId,
      invariantId: value.invariantId,
      verdict: 'unknown',
      materialSignature: value.materialSignature,
      nowIso: value.lastVerdictAtIso,
    },
    isProxy,
  );
  return checked.ok;
}

function isUnknownCheckRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && isUnknownInvariantId(value.invariantId);
}

/** A condition of an unknown check passes the same rules, on a copy that carries a known id. */
function validUnknownCheckCondition(value: Record<string, unknown>, isProxy: IsProxy): boolean {
  return validCondition({ ...value, invariantId: INVARIANT_IDS[0] }, isProxy);
}

function duplicateKey(records: readonly UnknownCheckAdvisoryRecord[]): boolean {
  const keys = new Set<string>();
  for (const record of records) {
    const key = `${record.projectId}\u0000${record.invariantId}`;
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

export class AdvisoryStoreAdapter implements AdvisoryStorePort {
  private readonly stateDir: string | undefined;
  private readonly lockHeld: boolean;
  private readonly lockTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRecords: number;
  private readonly readOnly: boolean;
  private readonly requireDirectory: boolean;
  private readonly isProxy: IsProxy;
  private memoryRecords: readonly AdvisoryConditionRecord[] = Object.freeze([]);
  private memoryRevision = 0;

  constructor(options: AdvisoryStoreAdapterOptions = {}) {
    this.stateDir = typeof options.stateDir === 'string' && options.stateDir.trim().length > 0 ? options.stateDir : undefined;
    this.lockHeld = options.lockHeld === true;
    this.lockTimeoutMs = boundedPositive(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    this.maxBytes = boundedPositive(options.maxBytes, DEFAULT_MAX_BYTES);
    this.maxRecords = boundedPositive(options.maxRecords, DEFAULT_MAX_RECORDS, MAX_RECORDS_LIMIT);
    this.readOnly = options.readOnly === true;
    this.requireDirectory = options.requireDirectory === true;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async load(): Promise<AdvisoryStoreLoadResult> {
    if (this.stateDir === undefined) {
      return { outcome: 'loaded', records: this.memoryRecords, revision: this.memoryRevision };
    }
    return this.loadFromDisk();
  }

  async save(
    records: readonly AdvisoryConditionRecord[],
    expectedRevision: AdvisoryExpectedRevision,
  ): Promise<AdvisoryStoreSaveResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reasonCode: 'read-only' };
    }
    // The guard is mandatory: a missing or malformed one (an untyped caller) is refused, never
    // treated as "write whatever is there".
    const expected = expectedRevision === 'absent' ? 0 : expectedRevision;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
      return { outcome: 'refused', reasonCode: 'invalid-expected-revision' };
    }
    // The records are snapshotted and validated before any lock is taken and before any byte
    // is written: a hostile or malformed batch never reaches the disk.
    const snapshot = this.snapshotRecords(records);
    if ('outcome' in snapshot) {
      return snapshot;
    }
    if (this.stateDir === undefined) {
      if (expected !== this.memoryRevision) {
        return { outcome: 'conflict' };
      }
      if (this.memoryRevision >= Number.MAX_SAFE_INTEGER) {
        return { outcome: 'refused', reasonCode: 'revision-exhausted' };
      }
      if (this.serialize(snapshot.records, this.memoryRevision + 1).length > this.maxBytes) {
        return { outcome: 'refused', reasonCode: 'file-too-large' };
      }
      this.memoryRecords = snapshot.records;
      this.memoryRevision += 1;
      return { outcome: 'saved', revision: this.memoryRevision };
    }

    let lockIdentity: DirectoryIdentity | null = null;
    const write = async (): Promise<AdvisoryStoreSaveResult> => {
      const dirError = await this.directoryRefusal();
      if (dirError === 'missing-directory') {
        return { outcome: 'refused', reasonCode: 'missing-directory' };
      }
      if (dirError === 'unsafe-directory' || !(await this.safeTarget(this.lockPath()))) {
        return { outcome: 'refused', reasonCode: 'unsafe-target' };
      }
      if (lockIdentity !== null && !(await this.unchangedDirectory(lockIdentity))) {
        return { outcome: 'refused', reasonCode: 'missing-directory' };
      }
      const current = await this.loadFromDisk();
      if (current.outcome === 'unreadable') {
        return { outcome: 'refused', reasonCode: current.reasonCode };
      }
      if (current.outcome === 'unknown-version') {
        return { outcome: 'refused', reasonCode: current.reasonCode };
      }
      if (expected !== current.revision) {
        return { outcome: 'conflict' };
      }
      if (current.revision >= Number.MAX_SAFE_INTEGER) {
        return { outcome: 'refused', reasonCode: 'revision-exhausted' };
      }
      // Records of unknown checks come from this read under the lock, so no caller can drop or change them.
      const all = [...snapshot.records, ...(current.unknownCheckRecords ?? [])];
      // What is written must be what load() accepts: refuse past either limit, leaving the old file.
      if (all.length > this.maxRecords) {
        return { outcome: 'refused', reasonCode: 'invalid-records' };
      }
      const bytes = this.serialize(all, current.revision + 1);
      if (bytes.length > this.maxBytes) {
        return { outcome: 'refused', reasonCode: 'file-too-large' };
      }
      try {
        await this.ensureDirectory();
      } catch {
        return { outcome: 'refused', reasonCode: 'write-failed' };
      }
      if ((await this.directoryState()) !== 'ok') {
        return { outcome: 'refused', reasonCode: 'unsafe-target' };
      }
      const target = this.targetPath();
      if (!(await this.safeTarget(target))) {
        return { outcome: 'refused', reasonCode: 'unsafe-target' };
      }
      try {
        await writeBytesAtomically(target, bytes);
      } catch {
        return { outcome: 'refused', reasonCode: 'write-failed' };
      }
      return { outcome: 'saved', revision: current.revision + 1 };
    };

    // Nothing below `stateDir` may be a link, for the lock either: check before the lock is
    // created or opened (the lock helper would otherwise follow a linked directory).
    const dirError = await this.directoryRefusal();
    if (dirError === 'missing-directory') {
      return { outcome: 'refused', reasonCode: 'missing-directory' };
    }
    if (dirError === 'unsafe-directory' || !(await this.safeTarget(this.lockPath()))) {
      return { outcome: 'refused', reasonCode: 'unsafe-target' };
    }
    if (this.requireDirectory) {
      lockIdentity = await this.sentinelIdentity();
      if (lockIdentity === null) {
        return { outcome: 'refused', reasonCode: await this.changedDirectoryReason() };
      }
    }
    try {
      // The lock helper creates the directory it locks in, so the sentinel directory is
      // checked once more here, as late as possible: a save that refuses a missing
      // directory must not leave behind the directory the helper would create for it.
      if (lockIdentity !== null && !(await this.unchangedDirectory(lockIdentity))) {
        return { outcome: 'refused', reasonCode: await this.changedDirectoryReason() };
      }
      if (this.lockHeld) {
        return await write();
      }
      const result = await withFileLock(this.lockPath(), write, { timeoutMs: this.lockTimeoutMs });
      if (this.requireDirectory && result.outcome === 'refused' && result.reasonCode === 'missing-directory') {
        // The helper created the directory it locks in after the check above found it
        // gone. The refusal removes the empty directory the helper left behind, so a
        // refused save still creates nothing.
        await this.removeRecreatedSentinelDirectory(lockIdentity);
      }
      return result;
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reasonCode: 'lock-timeout' };
      }
      return { outcome: 'refused', reasonCode: 'write-failed' };
    }
  }

  private async loadFromDisk(): Promise<AdvisoryStoreLoadResult> {
    let bytes: Buffer;
    const dirError = await this.directoryRefusal();
    if (dirError !== null) {
      return { outcome: 'unreadable', reasonCode: dirError };
    }
    try {
      const read = await readBoundedStoreBytes(this.targetPath(), this.maxBytes);
      if (read.status === 'missing') {
        if (this.requireDirectory) {
          const dirErrorAfterRead = await this.directoryRefusal();
          if (dirErrorAfterRead !== null) {
            return { outcome: 'unreadable', reasonCode: dirErrorAfterRead };
          }
        }
        return { outcome: 'loaded', records: Object.freeze([]) as readonly AdvisoryConditionRecord[], revision: 0 };
      }
      if (read.status === 'not-regular-file') {
        return { outcome: 'unreadable', reasonCode: 'not-regular-file' };
      }
      if (read.status === 'too-large') {
        return { outcome: 'unreadable', reasonCode: 'file-too-large' };
      }
      bytes = read.bytes;
    } catch {
      return { outcome: 'unreadable', reasonCode: 'read-failed' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      return { outcome: 'unreadable', reasonCode: 'malformed-json' };
    }
    if (!isRecord(parsed)) {
      return { outcome: 'unreadable', reasonCode: 'invalid-envelope' };
    }
    const keys = Object.keys(parsed);
    if (!['schemaVersion', 'revision', 'records'].every((key) => keys.includes(key))) {
      return { outcome: 'unreadable', reasonCode: 'invalid-envelope' };
    }
    if (typeof parsed.schemaVersion !== 'number') {
      return { outcome: 'unreadable', reasonCode: 'invalid-envelope' };
    }
    if (parsed.schemaVersion !== ADVISORY_STORE_SCHEMA_VERSION) {
      return { outcome: 'unknown-version', reasonCode: 'unknown-schema-version' };
    }
    if (keys.length !== 3) {
      return { outcome: 'unreadable', reasonCode: 'invalid-envelope' };
    }
    if (!Number.isSafeInteger(parsed.revision) || (parsed.revision as number) < 0) {
      return { outcome: 'unreadable', reasonCode: 'invalid-revision' };
    }
    if (!Array.isArray(parsed.records) || parsed.records.length > this.maxRecords) {
      return { outcome: 'unreadable', reasonCode: 'invalid-records' };
    }
    const records: AdvisoryConditionRecord[] = [];
    const unknown: UnknownCheckAdvisoryRecord[] = [];
    for (let index = 0; index < parsed.records.length; index += 1) {
      if (!Object.hasOwn(parsed.records, index)) {
        return { outcome: 'unreadable', reasonCode: 'invalid-records' };
      }
      const record = parsed.records[index];
      if (isUnknownCheckRecord(record) && validUnknownCheckCondition(record, this.isProxy)) {
        unknown.push(record as unknown as UnknownCheckAdvisoryRecord);
      } else if (validCondition(record, this.isProxy)) {
        records.push(record);
      } else {
        return { outcome: 'unreadable', reasonCode: 'invalid-records' };
      }
    }
    if (duplicateKey([...records, ...unknown])) {
      return { outcome: 'unreadable', reasonCode: 'duplicate-record' };
    }
    deepFreeze(records);
    deepFreeze(unknown);
    const revision = parsed.revision as number;
    return { outcome: 'loaded', records, ...(unknown.length === 0 ? {} : { unknownCheckRecords: unknown }), revision };
  }

  private snapshotRecords(records: readonly AdvisoryConditionRecord[]):
    | { readonly records: readonly AdvisoryConditionRecord[] }
    | { readonly outcome: 'refused'; readonly reasonCode: string } {
    // The batch is snapshotted BEFORE its shape or its length is inspected: `Array.isArray`
    // throws for a revoked Proxy and a Proxy array's `length` trap can throw, so a pre-snapshot
    // inspection of the caller's array would let the throw escape `save()` instead of
    // returning a typed refusal. The snapshot reads the length through its own data-property
    // descriptor and refuses a Proxy, an accessor or a sparse array without running a trap.
    const limits = {
      maxDepth: 4,
      maxKeys: 24,
      maxArrayLength: this.maxRecords,
      maxNodes: Math.min(100_000, Math.max(256, this.maxRecords * 24)),
      maxStringLength: 4096,
    } as const;
    const snapshot = snapshotPlainData(records, this.isProxy, limits);
    if (!snapshot.ok) {
      return {
        outcome: 'refused',
        reasonCode: HOSTILE_SNAPSHOT_REASONS.includes(snapshot.reason) ? 'hostile-input' : 'invalid-records',
      };
    }
    if (!Array.isArray(snapshot.value) || snapshot.value.length > this.maxRecords) {
      return { outcome: 'refused', reasonCode: 'invalid-records' };
    }
    const copied: AdvisoryConditionRecord[] = [];
    for (let index = 0; index < snapshot.value.length; index += 1) {
      if (!Object.hasOwn(snapshot.value, index)) {
        return { outcome: 'refused', reasonCode: 'hostile-input' };
      }
      const record = snapshot.value[index];
      if (!isRecord(record) || Object.keys(record).some((key) => POLLUTING_KEYS.includes(key))) {
        return { outcome: 'refused', reasonCode: 'hostile-input' };
      }
      if (!validCondition(record, this.isProxy)) {
        return { outcome: 'refused', reasonCode: 'invalid-records' };
      }
      copied.push(record);
    }
    if (duplicateKey(copied)) {
      return { outcome: 'refused', reasonCode: 'invalid-records' };
    }
    deepFreeze(copied);
    return { records: copied };
  }

  private serialize(records: readonly UnknownCheckAdvisoryRecord[], revision: number): Buffer {
    return Buffer.from(
      `${JSON.stringify({ schemaVersion: ADVISORY_STORE_SCHEMA_VERSION, revision, records }, null, 2)}\n`,
      'utf8',
    );
  }

  private targetPath(): string {
    return join(this.stateDir as string, 'sentinel', 'advisories.json');
  }

  private lockPath(): string {
    return join(this.stateDir as string, 'sentinel', 'doctor.lock');
  }

  private async ensureDirectory(): Promise<void> {
    const directory = join(this.stateDir as string, 'sentinel');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  /** Refuse an unsafe directory, or an absent one when the caller requires the directory to exist. */
  private async directoryRefusal(): Promise<'unsafe-directory' | 'missing-directory' | null> {
    const state = await this.directoryState();
    if (state === 'unsafe') return 'unsafe-directory';
    if (state === 'absent' && this.requireDirectory) return 'missing-directory';
    return null;
  }

  /** The reason a save is refused when the sentinel directory is not the one that was checked. */
  private async changedDirectoryReason(): Promise<'unsafe-target' | 'missing-directory'> {
    const changed = await this.directoryRefusal();
    return changed === 'unsafe-directory' ? 'unsafe-target' : 'missing-directory';
  }

  /** Identity of the current real `sentinel` directory, or null when it is absent or unsafe. */
  private async sentinelIdentity(): Promise<DirectoryIdentity | null> {
    try {
      const stat = await lstat(join(this.stateDir as string, 'sentinel'));
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
    } catch {
      return null;
    }
  }

  private async unchangedDirectory(expected: DirectoryIdentity): Promise<boolean> {
    const current = await this.sentinelIdentity();
    return current !== null && sameIdentity(current, expected);
  }

  /**
   * Remove an empty `sentinel` directory that the lock helper created after the directory was
   * found missing: the helper creates the directory it locks in, and a refusal must leave the
   * store as empty as it found it. The removal never recurses, so a directory that holds
   * anything, and the directory that was checked, are left to their owner.
   */
  private async removeRecreatedSentinelDirectory(expected: DirectoryIdentity | null): Promise<void> {
    if (expected === null) return;
    const current = await this.sentinelIdentity();
    if (current === null || sameIdentity(current, expected)) return;
    try {
      await rmdir(join(this.stateDir as string, 'sentinel'));
    } catch {
      // The directory holds something now, or it is gone: it stays as it is.
    }
  }

  /** The `sentinel` directory below the state directory: absent, a real directory, or unsafe (a link or not a directory). */
  private async directoryState(): Promise<'absent' | 'ok' | 'unsafe'> {
    try {
      const stat = await lstat(join(this.stateDir as string, 'sentinel'));
      return stat.isDirectory() && !stat.isSymbolicLink() ? 'ok' : 'unsafe';
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      return code === 'ENOENT' ? 'absent' : 'unsafe';
    }
  }

  /** False when the target exists as a symlink or any other non-regular file. */
  private async safeTarget(target: string): Promise<boolean> {
    try {
      const stat = await lstat(target);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      return code === 'ENOENT';
    }
  }
}
