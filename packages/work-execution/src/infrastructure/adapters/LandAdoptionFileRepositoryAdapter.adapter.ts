/**
 * LandAdoptionFileRepositoryAdapter implements LandAdoptionRepositoryPort with
 * one file per pull request: `<stateDir>/land-adoptions/<repositoryDigest>-<pullRequest>.json`
 * (memory only when no state directory is given). The file name is built only
 * from a validated 64-hex digest and a positive safe integer. A read goes
 * through `readBoundedStoreBytes` and never writes, locks or quarantines; a
 * symlink, a non-regular file or one over the cap is unreadable, never absent.
 * A write serialises first, refuses an oversize record before touching disk,
 * and runs under that file's own lock with an atomic rename. An unreadable or
 * unknown-version file is never overwritten.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  LandAdoptionKey,
  LandAdoptionPutResult,
  LandAdoptionReadResult,
  LandAdoptionRepositoryPort,
  LandAdoptionUpdateResult,
  LandAdoptionWriteRefusalReason,
} from '../../application/ports/out/LandAdoptionRepositoryPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import {
  LAND_ADOPTION_SCHEMA_VERSION,
  readLandAdoption,
  type LandAdoptionRecord,
} from '../../domain/land-adoption.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  assertStoreWritable,
  FileLockTimeoutError,
  readBoundedStoreBytes,
  withFileLock,
  writeBytesAtomically,
  type SingleRecordInspection,
} from './file-store.js';

export const LAND_ADOPTION_DIR = 'land-adoptions';
export const LAND_ADOPTION_MAX_BYTES = 1_048_576;
const LOCK_MAX_WAIT_MS = 10_000;
const HEX_DIGEST = /^[0-9a-f]{64}$/;

export type LandAdoptionIsProxy = (value: unknown) => boolean;

export interface LandAdoptionFileRepositoryAdapterOptions {
  /** Directory for file-backed persistence; in-memory only when omitted or blank. */
  readonly stateDir?: string;
  /** Required, never defaulted: infrastructure callers pass `types.isProxy`. */
  readonly isProxy: LandAdoptionIsProxy;
  readonly readOnly?: boolean;
  readonly nowIso?: () => string;
}

/** The file name of one record, or null when the key is not a digest and a positive safe integer. */
export function landAdoptionFileName(key: unknown): string | null {
  const snapshot = snapshotPlainDataRecord(key);
  if (snapshot === null) return null;
  const { repositoryDigest, pullRequest } = snapshot;
  if (
    typeof repositoryDigest !== 'string' || !HEX_DIGEST.test(repositoryDigest) ||
    typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest < 1
  ) {
    return null;
  }
  return `${repositoryDigest}-${pullRequest}.json`;
}

/** The shared reader as a single-record inspection, for `fleet-v2 state check`. */
export function inspectSingleLandAdoption(
  raw: unknown,
  isProxy: LandAdoptionIsProxy,
): SingleRecordInspection<LandAdoptionRecord> {
  const read = readLandAdoption(raw, isProxy);
  if (read.ok) return { status: 'ok', record: read.record };
  return isUnknownVersion(raw)
    ? { status: 'unknown-version', detail: 'LandAdoption schemaVersion is not supported' }
    : { status: 'unreadable', detail: 'LandAdoption is not a valid record' };
}

function isUnknownVersion(raw: unknown): boolean {
  const snapshot = snapshotPlainDataRecord(raw);
  return snapshot !== null && typeof snapshot.schemaVersion === 'number' && snapshot.schemaVersion !== LAND_ADOPTION_SCHEMA_VERSION;
}

type Deadline = { readonly kind: 'none' } | { readonly kind: 'invalid' } | { readonly kind: 'at'; readonly ms: number };

function readDeadline(value: unknown): Deadline {
  if (value === undefined) return { kind: 'none' };
  return isZonedIsoDateTime(value) ? { kind: 'at', ms: Date.parse(value) } : { kind: 'invalid' };
}

const PUT_KEYS = ['record', 'deadlineIso'];
const UPDATE_KEYS = ['key', 'expected', 'next', 'deadlineIso'];
const EXPECTED_KEYS = ['status', 'mode', 'reviewedHeadOid'];

function refused(reason: LandAdoptionWriteRefusalReason): { readonly outcome: 'refused'; readonly reason: LandAdoptionWriteRefusalReason } {
  return { outcome: 'refused', reason };
}

function serialise(record: LandAdoptionRecord): Buffer {
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export class LandAdoptionFileRepositoryAdapter implements LandAdoptionRepositoryPort {
  private readonly memory = new Map<string, LandAdoptionRecord>();
  private readonly dir: string | null;
  private readonly now: () => string;

  constructor(private readonly options: LandAdoptionFileRepositoryAdapterOptions) {
    const { stateDir } = options;
    this.dir = stateDir === undefined || stateDir.trim().length === 0 ? null : path.join(stateDir, LAND_ADOPTION_DIR);
    this.now = options.nowIso ?? ((): string => new Date().toISOString());
  }

  async read(key: LandAdoptionKey, options?: { readonly deadlineIso?: string }): Promise<LandAdoptionReadResult> {
    try {
      const name = this.options.isProxy(key) ? null : landAdoptionFileName(key);
      const deadline = readDeadline(options?.deadlineIso);
      if (name === null || deadline.kind === 'invalid' || (deadline.kind === 'at' && this.deadlineReached(deadline.ms))) {
        return { status: 'unreadable' };
      }
      return await this.load(name);
    } catch {
      return { status: 'unreadable' };
    }
  }

  async put(request: {
    readonly record: LandAdoptionRecord;
    readonly deadlineIso?: string;
  }): Promise<LandAdoptionPutResult> {
    try {
      return await this.putUnchecked(request);
    } catch (error) {
      return refused(error instanceof FileLockTimeoutError ? 'lock-timeout' : 'unreadable');
    }
  }

  async update(request: Parameters<LandAdoptionRepositoryPort['update']>[0]): Promise<LandAdoptionUpdateResult> {
    try {
      return await this.updateUnchecked(request);
    } catch (error) {
      return refused(error instanceof FileLockTimeoutError ? 'lock-timeout' : 'unreadable');
    }
  }

  private writable(): boolean {
    try {
      assertStoreWritable(this.options.readOnly === true, 'LandAdoptionFileRepositoryAdapter');
      return true;
    } catch {
      return false;
    }
  }

  private async putUnchecked(raw: unknown): Promise<LandAdoptionPutResult> {
    if (!this.writable()) return refused('read-only');
    const snapshot = this.options.isProxy(raw) ? null : snapshotPlainDataRecord(raw);
    if (snapshot === null || Object.keys(snapshot).some((key) => !PUT_KEYS.includes(key))) return refused('invalid-request');
    const deadline = readDeadline(snapshot.deadlineIso);
    if (deadline.kind === 'invalid') return refused('invalid-request');
    const validated = readLandAdoption(snapshot.record, this.options.isProxy);
    if (!validated.ok) return refused('invalid-record');
    const record = validated.record;
    if (record.mode === 'live') return refused('live-not-permitted');
    const name = landAdoptionFileName(record);
    if (name === null) return refused('invalid-record');
    const bytes = serialise(record);
    if (bytes.length > LAND_ADOPTION_MAX_BYTES) return refused('record-too-large');
    if (deadline.kind === 'at' && this.deadlineReached(deadline.ms)) return refused('deadline-exceeded');
    const dir = this.dir;
    if (dir === null) {
      const existing = this.memory.get(name);
      if (existing !== undefined) return { outcome: 'exists', record: existing };
      this.memory.set(name, record);
      return { outcome: 'saved', record };
    }
    if (!(await this.ensureDirectory(dir))) return refused('unreadable');
    const target = path.join(dir, name);
    return withFileLock(`${target}.lock`, async (): Promise<LandAdoptionPutResult> => {
      if ((await directoryState(dir)) !== 'directory') return refused('unreadable');
      const current = await this.load(name);
      if (current.status === 'ok') return { outcome: 'exists', record: current.record };
      if (current.status !== 'missing') return refused(current.status);
      if (deadline.kind === 'at' && this.deadlineReached(deadline.ms)) return refused('deadline-exceeded');
      await writeBytesAtomically(target, bytes);
      return { outcome: 'saved', record };
    }, { timeoutMs: this.lockTimeout(deadline) });
  }

  private async updateUnchecked(raw: unknown): Promise<LandAdoptionUpdateResult> {
    if (!this.writable()) return refused('read-only');
    const snapshot = this.options.isProxy(raw) ? null : snapshotPlainDataRecord(raw);
    if (snapshot === null || Object.keys(snapshot).some((key) => !UPDATE_KEYS.includes(key))) return refused('invalid-request');
    const deadline = readDeadline(snapshot.deadlineIso);
    const name = this.options.isProxy(snapshot.key) ? null : landAdoptionFileName(snapshot.key);
    const expected = this.options.isProxy(snapshot.expected) ? null : snapshotPlainDataRecord(snapshot.expected);
    if (deadline.kind === 'invalid' || name === null || expected === null ||
      Object.keys(expected).some((key) => !EXPECTED_KEYS.includes(key)) ||
      (expected.mode !== null && expected.mode !== 'shadow' && expected.mode !== 'live') ||
      (expected.status !== 'adopted' && expected.status !== 'review-stale') ||
      typeof expected.reviewedHeadOid !== 'string') {
      return refused('invalid-request');
    }
    const validated = readLandAdoption(snapshot.next, this.options.isProxy);
    if (!validated.ok) return refused('invalid-record');
    const next = validated.record;
    if (next.mode === 'live') return refused('live-not-permitted');
    if (landAdoptionFileName(next) !== name) return refused('invalid-request');
    const bytes = serialise(next);
    if (bytes.length > LAND_ADOPTION_MAX_BYTES) return refused('record-too-large');
    if (deadline.kind === 'at' && this.deadlineReached(deadline.ms)) return refused('deadline-exceeded');

    const decide = (current: LandAdoptionReadResult): LandAdoptionUpdateResult | null => {
      if (current.status === 'missing') return { outcome: 'missing' };
      if (current.status !== 'ok') return refused(current.status);
      const stored = current.record;
      if (stored.status !== expected.status || (stored.mode ?? null) !== expected.mode ||
        stored.reviewedHeadOid !== expected.reviewedHeadOid) {
        return { outcome: 'conflict' };
      }
      return immutableFieldsMatch(stored, next) ? null : refused('invalid-record');
    };
    const dir = this.dir;
    if (dir === null) {
      const stop = decide(this.memoryState(name));
      if (stop !== null) return stop;
      this.memory.set(name, next);
      return { outcome: 'saved', record: next };
    }
    if (!(await this.ensureDirectory(dir))) return refused('unreadable');
    const target = path.join(dir, name);
    return withFileLock(`${target}.lock`, async (): Promise<LandAdoptionUpdateResult> => {
      if ((await directoryState(dir)) !== 'directory') return refused('unreadable');
      const stop = decide(await this.load(name));
      if (stop !== null) return stop;
      if (deadline.kind === 'at' && this.deadlineReached(deadline.ms)) return refused('deadline-exceeded');
      await writeBytesAtomically(target, bytes);
      return { outcome: 'saved', record: next };
    }, { timeoutMs: this.lockTimeout(deadline) });
  }

  /** The store directory exists as a real directory (never a symlink): created when absent, then re-checked. */
  private async ensureDirectory(dir: string): Promise<boolean> {
    const first = await directoryState(dir);
    if (first === 'directory') return true;
    if (first !== 'absent') return false;
    try {
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await fs.mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    return (await directoryState(dir)) === 'directory';
  }

  private lockTimeout(deadline: Deadline): number {
    if (deadline.kind !== 'at') return LOCK_MAX_WAIT_MS;
    return Math.max(1, Math.min(LOCK_MAX_WAIT_MS, deadline.ms - Date.parse(this.now())));
  }

  private memoryState(name: string): LandAdoptionReadResult {
    const record = this.memory.get(name);
    return record === undefined ? { status: 'missing' } : { status: 'ok', record };
  }

  private deadlineReached(deadlineMs: number): boolean {
    return Date.parse(this.now()) >= deadlineMs;
  }

  private async load(name: string): Promise<LandAdoptionReadResult> {
    const dir = this.dir;
    if (dir === null) return this.memoryState(name);
    const state = await directoryState(dir);
    if (state === 'absent') return { status: 'missing' };
    if (state !== 'directory') return { status: 'unreadable' };
    let bounded;
    try {
      bounded = await readBoundedStoreBytes(path.join(dir, name), LAND_ADOPTION_MAX_BYTES);
    } catch {
      return { status: 'unreadable' };
    }
    if (bounded.status === 'missing') return { status: 'missing' };
    if (bounded.status !== 'ok') return { status: 'unreadable' };
    let raw: unknown;
    try {
      raw = JSON.parse(bounded.bytes.toString('utf8'));
    } catch {
      return { status: 'unreadable' };
    }
    const read = readLandAdoption(raw, this.options.isProxy);
    if (read.ok) {
      return landAdoptionFileName(read.record) === name ? { status: 'ok', record: read.record } : { status: 'unreadable' };
    }
    return isUnknownVersion(raw) ? { status: 'unknown-version' } : { status: 'unreadable' };
  }
}

/** lstat (never following a link) the store directory: a symlink or non-directory is not a store. */
async function directoryState(dir: string): Promise<'directory' | 'absent' | 'invalid'> {
  try {
    return (await fs.lstat(dir)).isDirectory() ? 'directory' : 'invalid';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid';
  }
}

/** Identity and receipt fields never change on update; only status, reReviewKind and mode do. */
function immutableFieldsMatch(a: LandAdoptionRecord, b: LandAdoptionRecord): boolean {
  return (
    a.repositoryDigest === b.repositoryDigest && a.pullRequest === b.pullRequest && a.baseBranch === b.baseBranch &&
    a.tier === b.tier && a.reviewedHeadOid === b.reviewedHeadOid && a.receiptDigest === b.receiptDigest &&
    a.receiptKind === b.receiptKind && a.receiptModelFamily === b.receiptModelFamily && a.adopter === b.adopter &&
    a.adoptedAtIso === b.adoptedAtIso && a.reviewedPaths.length === b.reviewedPaths.length &&
    a.reviewedPaths.every((p, i) => p === b.reviewedPaths[i]) && JSON.stringify(a.ownerOk) === JSON.stringify(b.ownerOk)
  );
}
