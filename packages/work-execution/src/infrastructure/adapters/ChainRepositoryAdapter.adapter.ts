/**
 * ChainRepositoryAdapter implements ChainRepositoryPort over a per-project
 * chain store (cutover plan CO7b). With a `stateDir` every chain is one JSON
 * file `<stateDir>/chains/<sha256(owner/repo/chain)>.json` holding a single
 * ChainRecord v1; without one the records live in process memory only.
 *
 * Guarantees, each covered by a test:
 *  - never throws on runtime input: every failure is a typed refusal with a
 *    fixed reason code; no input value, path or file content is echoed;
 *  - compare-and-set on the record revision, serialised by one exclusive
 *    store lock, so two writers never both win;
 *  - writes are atomic (unique temp file, fsync, rename, directory fsync); a
 *    torn or partial file reads as `unreadable`, never as a record, and is
 *    never overwritten by an intent; temp files a crash left behind are
 *    removed by the next write under the lock;
 *  - an unreadable, oversized, mismatched or unknown-version record is
 *    `unreadable`, never `not-found`; nothing is quarantined or deleted;
 *  - a chain is found under every spelling of its repository name (the
 *    renamed repository and its earlier name are one): the file that exists
 *    is the record, an update goes back to the file the record was read from,
 *    and two files for one chain are refused as `identity-mismatch`;
 *  - a record file that cannot be read is never skipped: it may hold the
 *    chain under a spelling no key names, so the chain is `unreadable` and
 *    never absent, and no second record is written for it;
 *  - a listed record sits in the file named by its own stored identity, so
 *    every listed chain can also be read;
 *  - the state directory is resolved once at construction; a symlinked
 *    `chains` directory is refused and record files are opened with
 *    O_NOFOLLOW, so no link leads out of the state directory;
 *  - reads are size-bounded and the record count is capped.
 * A stale store lock (crashed holder) fails closed as `store-busy`.
 * Accepted residual (owner-confirmed): the lock is released by name, so a
 * hostile same-user process that swaps `.store.lock` between the release check
 * and the unlink can let a third writer in. That process could rewrite the
 * records directly anyway; the store guards accidents and cooperating writers.
 * Follow-up: fd-based locking if Node gains it, or a native helper.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  promises as fs,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { repositorySpellings, sameRepositoryRef } from '@fleet/shared';

import type {
  ChainIntentCommand,
  ChainListCommand,
  ChainListResult,
  ChainOutcomeCommand,
  ChainReadCommand,
  ChainRecordDecision,
  ChainRecordRead,
  ChainRefreshIntentCommand,
  ChainRefreshOutcomeCommand,
  ChainRepositoryPort,
  ChainReviewPinCommand,
  ChainReviewPinDecision,
  ChainSweptCommand,
} from '../../application/ports/out/ChainRepositoryPort.out-port.js';
import {
  CHAIN_REFRESH_TERMINAL_OUTCOMES,
  applyChainOutcome,
  applyChainRefreshIntent,
  applyChainRefreshOutcome,
  applyChainReviewPin,
  applyChainSwept,
  isChainActionKey,
  isChainCommitSha,
  isChainReasonCode,
  isChainRefreshKey,
  parseChainName,
  parseChainRepository,
  readChainRecord,
  reviewPinOf,
  sweptAtIsoOf,
} from '../../domain/chain-records.js';
import type { ChainRecord, ChainRefreshTerminalOutcome, ChainRepositoryRef, ChainReviewPin } from '../../domain/chain-records.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';

export interface ChainRepositoryAdapterOptions {
  /** When set, records persist under `<stateDir>/chains`; otherwise in memory. */
  readonly stateDir?: string;
  /** Every write refuses with `read-only`; reads still work. */
  readonly readOnly?: boolean;
  /**
   * Off Linux there is no `/proc/self/fd` to pin the directory, so a persistent
   * store refuses to run unless this is set; the path is then re-verified before
   * and after each operation, which narrows but cannot close a swap race.
   */
  readonly allowUnanchoredPaths?: boolean;
  /** Test seam: the exclusive-lock wait cap in milliseconds (default 5000). */
  readonly lockTimeoutMs?: number;
}

/** A stored record is a few hundred bytes; anything past this is not one. */
export const CHAIN_RECORD_MAX_BYTES = 8192;
/** The most chain records one project store holds. */
export const CHAIN_RECORD_MAX_COUNT = 1000;

const CHAINS_DIR = 'chains';
const LOCK_FILE = '.store.lock';
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
/** The names this adapter gives its temp files; nothing else in the directory is touched. */
const ORPHAN_TEMP_PATTERN = /^[0-9a-f]{64}\.\d+-[0-9a-f]{12}\.tmp$/;
/** A record file is named by the hash of `owner/repo/chain`; no other name holds a record. */
const RECORD_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const DIR_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;

type Refusal =
  | 'invalid-deadline'
  | 'deadline-expired'
  | 'invalid-record'
  | 'invalid-request'
  | 'read-only'
  | 'store-unavailable'
  | 'store-busy'
  | 'record-unreadable'
  | 'chain-exists'
  | 'chain-not-found'
  | 'chain-unreadable'
  | 'chain-record-stale'
  | 'action-key-mismatch'
  | 'stale-revision'
  | 'record-limit'
  | 'write-failed'
  | 'internal-error';

function refused(reason: Refusal): ChainRecordDecision {
  return { outcome: 'refused', reason };
}

function unreadable(reason: string): ChainRecordRead {
  return { status: 'unreadable', reason };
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

interface ChainIdentity {
  readonly repository: ChainRepositoryRef;
  readonly chainName: string;
  readonly key: string;
}

/** The file name of one chain: a hash of `owner/repo/chain`. */
function chainKey(repository: ChainRepositoryRef, chainName: string): string {
  return createHash('sha256').update(`${repository.owner}/${repository.repo}/${chainName}`).digest('hex');
}

function identityOf(repositoryValue: unknown, chainNameValue: unknown): ChainIdentity | undefined {
  const repository = parseChainRepository(repositoryValue);
  const chainName = parseChainName(chainNameValue);
  if (repository === undefined || chainName === undefined) return undefined;
  return { repository, chainName, key: chainKey(repository, chainName) };
}

/**
 * The identities one chain may be stored under: the given name first, then the
 * other spellings of its slug (the renamed repository and its earlier name are
 * one). A look-alike slug stands alone, so it has one identity.
 */
function identitiesOf(id: ChainIdentity): readonly ChainIdentity[] {
  const identities: ChainIdentity[] = [];
  for (const spelling of repositorySpellings(`${id.repository.owner}/${id.repository.repo}`)) {
    const separator = spelling.indexOf('/');
    if (separator === -1) continue;
    const candidate = identityOf(
      { owner: spelling.slice(0, separator), repo: spelling.slice(separator + 1) },
      id.chainName,
    );
    if (candidate !== undefined) identities.push(candidate);
  }
  return identities.length === 0 ? [id] : identities;
}

/**
 * Whether a stored record sits under the key of its own identity: the file
 * name of a record is the hash of `owner/repo/chain`, so a record under any
 * other key is in the wrong place and its chain reads as `identity-mismatch`.
 */
function recordFitsKey(key: string, record: ChainRecord): boolean {
  return key === chainKey(record.repository, record.chainName);
}

/** The key a record file name carries. */
function keyOfFileName(name: string): string {
  return name.slice(0, -'.json'.length);
}

function freshDeadline(value: unknown): 'ok' | 'invalid-deadline' | 'deadline-expired' {
  if (typeof value !== 'string' || !isZonedIsoDateTime(value)) return 'invalid-deadline';
  return Date.parse(value) > Date.now() ? 'ok' : 'deadline-expired';
}

/** The list result one section answers: records, or a fixed refusal reason. */
type ListResult =
  | { readonly ok: true; readonly records: readonly ChainRecord[] }
  | { readonly ok: false; readonly reason: string };

/** Storage seen from inside the exclusive section. */
interface Section {
  read(id: ChainIdentity): Promise<ChainRecordRead>;
  /**
   * Records of the same chain beyond the candidate keys already read, such as
   * a stored record whose repository differs only in letter case. A record
   * file that cannot be read is a refusal, never an absent chain: the file
   * may hold the chain under a spelling no key names.
   */
  variants(id: ChainIdentity, knownKeys: ReadonlySet<string>): Promise<ListResult>;
  count(): Promise<number>;
  /** The record is written under its own stored repository, never under a name from the command. */
  write(record: ChainRecord): Promise<void>;
  list(repository: ChainRepositoryRef): Promise<ListResult>;
}

class StoreUnavailableError extends Error {}
class StoreBusyError extends Error {}

export class ChainRepositoryAdapter implements ChainRepositoryPort {
  private readonly memory = new Map<string, ChainRecord>();
  private memoryTail: Promise<unknown> = Promise.resolve();
  /** The physical state directory, resolved once; null when unusable. */
  private readonly root: { readonly path: string; readonly dev: number; readonly ino: number } | null;
  private readonly allowUnanchored: boolean;
  private readonly persistent: boolean;
  private readonly readOnly: boolean;
  private readonly lockTimeoutMs: number;

  constructor(options: ChainRepositoryAdapterOptions = {}) {
    const stateDir = own(options, 'stateDir');
    this.readOnly = own(options, 'readOnly') === true;
    const lockMs = own(options, 'lockTimeoutMs');
    this.lockTimeoutMs =
      typeof lockMs === 'number' && Number.isFinite(lockMs) && lockMs > 0 ? lockMs : DEFAULT_LOCK_TIMEOUT_MS;
    this.allowUnanchored = own(options, 'allowUnanchoredPaths') === true;
    this.persistent = stateDir !== undefined;
    this.root = typeof stateDir === 'string' ? ChainRepositoryAdapter.resolveRoot(stateDir, this.readOnly) : null;
  }

  /** Create the state directory and make every new directory entry durable, up to the first one that existed. */
  private static createDurably(stateDir: string): void {
    const created: string[] = [];
    for (let dir = resolve(stateDir); !existsSync(dir) && dirname(dir) !== dir; dir = dirname(dir)) {
      created.push(dir);
    }
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    for (const dir of created) {
      // syncing a new directory's parent makes the new entry durable; the directory's own content is empty
      const fd = openSync(dirname(dir), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }

  private static resolveRoot(
    stateDir: string,
    readOnly: boolean,
  ): { readonly path: string; readonly dev: number; readonly ino: number } | null {
    try {
      if (stateDir.trim().length === 0 || stateDir.includes('\0')) return null;
      if (!readOnly) ChainRepositoryAdapter.createDurably(stateDir);
      const physical = realpathSync(stateDir);
      const stat = statSync(physical);
      return stat.isDirectory() ? { path: physical, dev: stat.dev, ino: stat.ino } : null;
    } catch {
      return null;
    }
  }

  async recordChainIntent(command: ChainIntentCommand): Promise<ChainRecordDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const decoded = readChainRecord(own(command, 'record'));
      if (!decoded.ok) return refused('invalid-record');
      const record = decoded.record;
      if (record.state !== 'intent-recorded' || record.revision !== 1 || record.reason !== null) {
        return refused('invalid-record');
      }
      const id = identityOf(record.repository, record.chainName);
      if (id === undefined) return refused('invalid-record');
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('record-unreadable');
        if (current.status === 'ok') {
          return current.record.actionKey === record.actionKey
            ? ({ outcome: 'already-recorded' } as const)
            : refused('chain-exists');
        }
        if ((await section.count()) >= CHAIN_RECORD_MAX_COUNT) return refused('record-limit');
        await section.write(record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  async recordChainOutcome(command: ChainOutcomeCommand): Promise<ChainRecordDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      const actionKey = own(command, 'actionKey');
      const expectedRevision = own(command, 'expectedRevision');
      const state = own(command, 'state');
      const reason = own(command, 'reason');
      if (id === undefined || !isChainActionKey(actionKey)) return refused('invalid-request');
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return refused('invalid-request');
      }
      if (state !== 'started' && state !== 'refused') return refused('invalid-request');
      if (state === 'started' ? reason !== null : !isChainReasonCode(reason)) return refused('invalid-request');
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('record-unreadable');
        if (current.status === 'not-found') return refused('chain-not-found');
        if (current.record.actionKey !== actionKey) return refused('action-key-mismatch');
        if (current.record.revision !== expectedRevision || current.record.state !== 'intent-recorded') {
          return refused('stale-revision');
        }
        const next = applyChainOutcome(current.record, { state, reason: state === 'started' ? null : (reason as string) });
        const check = readChainRecord(next);
        if (!check.ok) return refused('invalid-record');
        await section.write(check.record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  /**
   * Pin the chain tip a combined review covers (lane CO9), by compare-and-set on
   * the revision. A record already carrying the same pin (same key and head)
   * answers `already-recorded`; a different pin, or a record past the expected
   * revision, answers `chain-record-stale` and nothing is written: a stored pin
   * is never overwritten with another.
   */
  async recordChainReviewPin(command: ChainReviewPinCommand): Promise<ChainReviewPinDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      const expectedRevision = own(command, 'expectedRevision');
      const pinValue = own(command, 'pin');
      const pin: ChainReviewPin = {
        headSha: own(pinValue, 'headSha') as string,
        requestId: own(pinValue, 'requestId') as string,
        key: own(pinValue, 'key') as string,
        pinnedAtIso: own(pinValue, 'pinnedAtIso') as string,
      };
      if (id === undefined) return refused('invalid-request');
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return refused('invalid-request');
      }
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('chain-unreadable');
        if (current.status === 'not-found') return refused('chain-not-found');
        const stored = reviewPinOf(current.record);
        if (stored !== null) {
          return stored.key === pin.key && stored.headSha === pin.headSha
            ? ({ outcome: 'already-recorded' } as const)
            : refused('chain-record-stale');
        }
        if (current.record.revision !== expectedRevision || current.record.state !== 'started') {
          return refused('chain-record-stale');
        }
        const next = applyChainReviewPin(current.record, pin, pin.pinnedAtIso);
        const check = readChainRecord(next);
        if (!check.ok || reviewPinOf(check.record) === null) return refused('invalid-request');
        await section.write(check.record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  async readChain(command: ChainReadCommand): Promise<ChainRecordRead> {
    try {
      if (freshDeadline(own(command, 'deadlineIso')) !== 'ok') return unreadable('invalid-deadline');
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      if (id === undefined) return unreadable('invalid-request');
      if (!this.persistent) return await this.findChain(this.memorySection(), id);
      const read = await this.withChainsDir(false, (dir) => this.findChain(this.fileSection(dir), id));
      return read === 'absent' ? { status: 'not-found' } : read;
    } catch {
      return unreadable('store-unavailable');
    }
  }

  /**
   * The chain record of one name, looked up under every spelling of the
   * repository: the file that exists is the record. Any unreadable lookup makes
   * the chain unreadable, and two files for one chain are an identity mismatch:
   * nothing is merged, renamed or written.
   */
  private async findChain(section: Section, id: ChainIdentity): Promise<ChainRecordRead> {
    let found: ChainRecord | undefined;
    const knownKeys = new Set<string>();
    for (const candidate of identitiesOf(id)) {
      knownKeys.add(candidate.key);
      const current = await section.read(candidate);
      if (current.status === 'unreadable') return current;
      if (current.status === 'ok') {
        if (found !== undefined) return unreadable('identity-mismatch');
        found = current.record;
      }
    }
    const variants = await section.variants(id, knownKeys);
    if (!variants.ok) return unreadable(variants.reason);
    for (const record of variants.records) {
      if (found !== undefined) return unreadable('identity-mismatch');
      found = record;
    }
    return found === undefined ? { status: 'not-found' } : { status: 'ok', record: found };
  }

  /** List the chain records of one repository under the exclusive store lock; bounded by count and size. */
  async listChains(command: ChainListCommand): Promise<ChainListResult> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return { status: 'unreadable', reason: deadline };
      const repository = parseChainRepository(own(command, 'repository'));
      if (repository === undefined) return { status: 'unreadable', reason: 'invalid-request' };
      if (this.readOnly) {
        // The read-only no-create list path: never `exclusive`, so no
        // `mkdir` of `chains`, no `.store.lock` create/unlink, and no
        // `removeOrphanTemps`. A missing `chains` directory — or a missing
        // state directory, which leaves `root` null — lists as empty rather
        // than creating anything.
        if (this.root === null) return { status: 'ok', records: [] };
        try {
          const listed = await this.withChainsDir(false, (dir) => this.fileSection(dir).list(repository));
          if (listed === 'absent') return { status: 'ok', records: [] };
          return listed.ok ? { status: 'ok', records: listed.records } : { status: 'unreadable', reason: listed.reason };
        } catch {
          return { status: 'unreadable', reason: 'store-unavailable' };
        }
      }
      const listed = await this.exclusive(own(command, 'deadlineIso') as string, (section) => section.list(repository));
      return listed.ok ? { status: 'ok', records: listed.records } : { status: 'unreadable', reason: listed.reason };
    } catch {
      return { status: 'unreadable', reason: 'store-unavailable' };
    }
  }

  /** Record the keyed chain-refresh intent by CAS on the revision; written once per key. */
  async recordChainRefreshIntent(command: ChainRefreshIntentCommand): Promise<ChainRecordDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      const key = own(command, 'key');
      const mainSha = own(command, 'mainSha');
      const expectedRevision = own(command, 'expectedRevision');
      const atIso = own(command, 'atIso');
      if (id === undefined || !isChainRefreshKey(key) || !isChainCommitSha(mainSha)) return refused('invalid-request');
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return refused('invalid-request');
      }
      if (!isZonedIsoDateTime(atIso)) return refused('invalid-request');
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('record-unreadable');
        if (current.status === 'not-found') return refused('chain-not-found');
        if (current.record.refresh?.key === key) return { outcome: 'already-recorded' } as const;
        if (current.record.revision !== expectedRevision) return refused('stale-revision');
        if (current.record.state !== 'started') return refused('invalid-record');
        const next = applyChainRefreshIntent(current.record, { key, mainSha, atIso });
        const check = readChainRecord(next);
        if (!check.ok) return refused('invalid-record');
        await section.write(check.record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  /** Record the chain-refresh outcome by CAS; sets, clears or keeps the conflict mark. */
  async recordChainRefreshOutcome(command: ChainRefreshOutcomeCommand): Promise<ChainRecordDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      const key = own(command, 'key');
      const outcome = own(command, 'outcome');
      const expectedRevision = own(command, 'expectedRevision');
      const atIso = own(command, 'atIso');
      if (id === undefined || !isChainRefreshKey(key)) return refused('invalid-request');
      if (!CHAIN_REFRESH_TERMINAL_OUTCOMES.includes(outcome as ChainRefreshTerminalOutcome)) return refused('invalid-request');
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return refused('invalid-request');
      }
      if (!isZonedIsoDateTime(atIso)) return refused('invalid-request');
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('record-unreadable');
        if (current.status === 'not-found') return refused('chain-not-found');
        if (current.record.refresh?.key !== key) return refused('action-key-mismatch');
        if (current.record.revision !== expectedRevision) return refused('stale-revision');
        const next = applyChainRefreshOutcome(current.record, outcome as ChainRefreshTerminalOutcome, atIso);
        const check = readChainRecord(next);
        if (!check.ok) return refused('invalid-record');
        await section.write(check.record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  /**
   * Record that the sweep handled a landed chain's branches (lane CO11) by CAS
   * on the revision: sets the record's `sweptAtIso`. A record already carrying
   * a sweep mark answers `already-recorded`; a non-`landed` record or a stale
   * revision refuses and nothing is written.
   */
  async recordChainSwept(command: ChainSweptCommand): Promise<ChainRecordDecision> {
    try {
      const deadline = freshDeadline(own(command, 'deadlineIso'));
      if (deadline !== 'ok') return refused(deadline);
      const id = identityOf(own(command, 'repository'), own(command, 'chainName'));
      const expectedRevision = own(command, 'expectedRevision');
      const sweptAtIso = own(command, 'sweptAtIso');
      if (id === undefined) return refused('invalid-request');
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return refused('invalid-request');
      }
      if (!isZonedIsoDateTime(sweptAtIso)) return refused('invalid-request');
      if (this.readOnly) return refused('read-only');
      return await this.exclusive(own(command, 'deadlineIso') as string, async (section) => {
        const current = await this.findChain(section, id);
        if (current.status === 'unreadable') return refused('record-unreadable');
        if (current.status === 'not-found') return refused('chain-not-found');
        if (sweptAtIsoOf(current.record) !== null) return { outcome: 'already-recorded' } as const;
        if (current.record.revision !== expectedRevision) return refused('stale-revision');
        if (current.record.state !== 'landed') return refused('invalid-record');
        const next = applyChainSwept(current.record, sweptAtIso as string);
        const check = readChainRecord(next);
        if (!check.ok || sweptAtIsoOf(check.record) === null) return refused('invalid-record');
        await section.write(check.record);
        return { outcome: 'recorded' } as const;
      });
    } catch (error) {
      return this.refusalFor(error);
    }
  }

  // ---------- exclusive section ----------

  private refusalFor(error: unknown): ChainRecordDecision {
    if (error instanceof StoreUnavailableError) return refused('store-unavailable');
    if (error instanceof StoreBusyError) return refused('store-busy');
    return refused('internal-error');
  }

  private async exclusive<T>(
    deadlineIso: string,
    run: (section: Section) => Promise<T>,
  ): Promise<T> {
    if (!this.persistent) {
      const result = this.memoryTail.then(() => run(this.memorySection()));
      this.memoryTail = result.catch(() => undefined);
      return result;
    }
    const remaining = Math.max(1, Date.parse(deadlineIso) - Date.now());
    const timeoutMs = Math.min(this.lockTimeoutMs, remaining);
    const decided = await this.withChainsDir(true, async (dir) => {
      return this.withStoreLock(join(dir, LOCK_FILE), timeoutMs, async () => {
        if (freshDeadline(deadlineIso) !== 'ok') throw new StoreUnavailableError();
        await this.removeOrphanTemps(dir);
        return run(this.fileSection(dir));
      });
    });
    if (decided === 'absent') throw new StoreUnavailableError();
    return decided;
  }

  /**
   * The exclusive store lock: a file created with O_EXCL and O_NOFOLLOW whose
   * content is never read, so a planted link or device is never followed. A
   * lock left by a crashed holder fails closed as store-busy until removed by
   * the operator. Released only when the path still is the file this call made.
   */
  private async withStoreLock<T>(lockPath: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    let handle: fs.FileHandle | undefined;
    for (;;) {
      try {
        handle = await fs.open(
          lockPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
          0o600,
        );
        break;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw new StoreUnavailableError();
        if (Date.now() - started >= timeoutMs) throw new StoreBusyError();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      const mine = await handle.stat();
      try {
        return await run();
      } finally {
        const now = await fs.lstat(lockPath).catch(() => null);
        if (now !== null && now.isFile() && now.ino === mine.ino && now.dev === mine.dev) {
          await fs.unlink(lockPath).catch(() => undefined);
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  // ---------- memory ----------

  private memorySection(): Section {
    return {
      read: async (id) => this.readMemory(id),
      variants: async (id, knownKeys) => {
        const records: ChainRecord[] = [];
        for (const [key, record] of this.memory) {
          if (knownKeys.has(key)) continue;
          if (record.chainName === id.chainName && sameRepositoryRef(record.repository, id.repository)) {
            if (!recordFitsKey(key, record)) return { ok: false, reason: 'identity-mismatch' };
            records.push(record);
          }
        }
        return { ok: true, records };
      },
      count: async () => this.memory.size,
      write: async (record) => {
        this.memory.set(chainKey(record.repository, record.chainName), record);
      },
      list: async (repository) => {
        const records: ChainRecord[] = [];
        for (const [key, record] of this.memory) {
          if (sameRepositoryRef(record.repository, repository)) {
            // a listed record sits under its own identity, so a read of that
            // chain finds the same record and not another one
            if (!recordFitsKey(key, record)) return { ok: false, reason: 'identity-mismatch' };
            records.push(record);
          }
        }
        return records.length > CHAIN_RECORD_MAX_COUNT ? { ok: false, reason: 'record-limit' } : { ok: true, records };
      },
    };
  }

  private readMemory(id: ChainIdentity): ChainRecordRead {
    const record = this.memory.get(id.key);
    return record === undefined ? { status: 'not-found' } : { status: 'ok', record };
  }

  // ---------- files ----------

  /**
   * Open the state root (checked against the device and inode pinned at
   * construction) and the `chains` directory under it, neither through a link,
   * and run `use` against a path anchored to the open handle. On Linux the
   * anchor is `/proc/self/fd/<n>`, so swapping either directory for a link or
   * another directory after the check cannot redirect any later operation. Off
   * Linux the store refuses to run unless `allowUnanchoredPaths` is set.
   * 'absent' when `chains` does not exist and `create` is false. Unusable
   * stores throw StoreUnavailableError.
   */
  private async withChainsDir<T>(create: boolean, use: (dir: string) => Promise<T>): Promise<T | 'absent'> {
    if (this.root === null) throw new StoreUnavailableError();
    const anchored = process.platform === 'linux';
    if (!anchored && !this.allowUnanchored) throw new StoreUnavailableError();
    const rootHandle = await this.openPinnedRoot(this.root);
    let chainsHandle: fs.FileHandle | 'absent' | undefined;
    try {
      const named = join(anchored ? `/proc/self/fd/${rootHandle.fd}` : this.root.path, CHAINS_DIR);
      chainsHandle = await ChainRepositoryAdapter.openChains(named, create, rootHandle);
      if (chainsHandle === 'absent') return 'absent';
      if (anchored) return await use(`/proc/self/fd/${chainsHandle.fd}`);
      const pinned = chainsHandle;
      const verify = async (): Promise<void> => {
        const [now, held] = await Promise.all([fs.lstat(named), pinned.stat()]);
        if (now.isSymbolicLink() || now.ino !== held.ino || now.dev !== held.dev) throw new StoreUnavailableError();
      };
      await verify();
      const result = await use(named);
      await verify();
      return result;
    } finally {
      if (chainsHandle !== undefined && chainsHandle !== 'absent') await chainsHandle.close().catch(() => undefined);
      await rootHandle.close().catch(() => undefined);
    }
  }

  /** Open the state root without following a link and check it is the directory pinned at construction. */
  private async openPinnedRoot(root: { readonly path: string; readonly dev: number; readonly ino: number }): Promise<fs.FileHandle> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(root.path, DIR_FLAGS);
    } catch {
      throw new StoreUnavailableError();
    }
    const stat = await handle.stat().catch(() => null);
    if (stat === null || !stat.isDirectory() || stat.dev !== root.dev || stat.ino !== root.ino) {
      await handle.close().catch(() => undefined);
      throw new StoreUnavailableError();
    }
    return handle;
  }

  /** Open (creating when asked) the `chains` directory without following a link. */
  private static async openChains(named: string, create: boolean, rootHandle: fs.FileHandle): Promise<fs.FileHandle | 'absent'> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(named, DIR_FLAGS);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw new StoreUnavailableError();
      if (!create) return 'absent';
      try {
        await fs.mkdir(named, { mode: 0o700 });
      } catch (mkdirError) {
        if (errorCode(mkdirError) !== 'EEXIST') throw new StoreUnavailableError();
      }
      // the new `chains` entry must itself be durable before any record lands in it
      await rootHandle.sync().catch(() => {
        throw new StoreUnavailableError();
      });
      try {
        handle = await fs.open(named, DIR_FLAGS);
      } catch {
        throw new StoreUnavailableError();
      }
    }
    if (!(await handle.stat().catch(() => null))?.isDirectory()) {
      await handle.close().catch(() => undefined);
      throw new StoreUnavailableError();
    }
    return handle;
  }

  private fileSection(dir: string): Section {
    return {
      read: (id) => this.readFile(dir, id),
      variants: (id, knownKeys) => this.variantRecords(dir, id, knownKeys),
      count: async () => (await fs.readdir(dir)).filter((name) => name.endsWith('.json')).length,
      write: (record) => this.writeFile(dir, chainKey(record.repository, record.chainName), record),
      list: async (repository) => {
        const listed = await this.recordFileNames(dir);
        if (!listed.ok) return listed;
        const records: ChainRecord[] = [];
        for (const name of listed.names) {
          const read = await this.readRecordFile(join(dir, name));
          if (read === 'not-found') {
            continue;
          }
          if ('ok' in read) {
            return { ok: false, reason: read.reason };
          }
          if (sameRepositoryRef(read.repository, repository)) {
            // a listed record sits in the file named by its own identity, or a
            // read of that chain answers `identity-mismatch` and the listing
            // would name a chain nobody can read
            if (!recordFitsKey(keyOfFileName(name), read)) {
              return { ok: false, reason: 'identity-mismatch' };
            }
            records.push(read);
            if (records.length > CHAIN_RECORD_MAX_COUNT) {
              return { ok: false, reason: 'record-limit' };
            }
          }
        }
        return { ok: true, records };
      },
    };
  }

  /**
   * The `.json` entries of the chains directory, bounded by entries scanned
   * and record files opened; past either cap the scan is refused, never
   * truncated.
   */
  private async recordFileNames(
    dir: string,
  ): Promise<{ readonly ok: true; readonly names: readonly string[] } | { readonly ok: false; readonly reason: string }> {
    const names: string[] = [];
    let entries = 0;
    try {
      const handle = await fs.opendir(dir);
      try {
        for await (const entry of handle) {
          entries += 1;
          if (entries > CHAIN_RECORD_MAX_COUNT * 2) {
            return { ok: false, reason: 'record-limit' };
          }
          if (entry.name.endsWith('.json')) {
            names.push(entry.name);
            if (names.length > CHAIN_RECORD_MAX_COUNT) {
              return { ok: false, reason: 'record-limit' };
            }
          }
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return { ok: false, reason: 'store-unavailable' };
    }
    return { ok: true, names };
  }

  /**
   * Records of this chain in files whose key is not one of the candidate keys
   * already read, such as a stored record whose repository differs only in
   * letter case. A matching record must sit in the file named by its own
   * stored repository and chain; a misplaced one is an identity mismatch.
   *
   * A record file that cannot be read is never skipped: it may hold this
   * chain under a spelling no key names, so the chain is unreadable and
   * never absent, and no second record is written for it.
   */
  private async variantRecords(
    dir: string,
    id: ChainIdentity,
    knownKeys: ReadonlySet<string>,
  ): Promise<ListResult> {
    const listed = await this.recordFileNames(dir);
    if (!listed.ok) return listed;
    const records: ChainRecord[] = [];
    for (const name of listed.names) {
      // only a file named like a record file can hold a record of this store
      if (!RECORD_FILE_PATTERN.test(name)) continue;
      const key = keyOfFileName(name);
      if (knownKeys.has(key)) continue;
      const read = await this.readRecordFile(join(dir, name));
      if (read === 'not-found') continue;
      if ('ok' in read) return { ok: false, reason: read.reason };
      if (read.chainName !== id.chainName || !sameRepositoryRef(read.repository, id.repository)) continue;
      if (!recordFitsKey(key, read)) return { ok: false, reason: 'identity-mismatch' };
      records.push(read);
      if (records.length > CHAIN_RECORD_MAX_COUNT) return { ok: false, reason: 'record-limit' };
    }
    return { ok: true, records };
  }

  /**
   * The record of the file named by one identity. The identity check is exact
   * against the spelling being looked up: a file whose record names another
   * spelling is in the wrong place and stays `identity-mismatch`.
   */
  private async readFile(dir: string, id: ChainIdentity): Promise<ChainRecordRead> {
    const read = await this.readRecordFile(join(dir, `${id.key}.json`));
    if (read === 'not-found') {
      return { status: 'not-found' };
    }
    if ('ok' in read) {
      return unreadable(read.reason);
    }
    if (
      read.repository.owner !== id.repository.owner ||
      read.repository.repo !== id.repository.repo ||
      read.chainName !== id.chainName
    ) {
      return unreadable('identity-mismatch');
    }
    return { status: 'ok', record: read };
  }

  /**
   * Open and decode one stored record file without any identity expectation:
   * `ChainRecord` when well formed, `'not-found'` when absent, a fixed refusal
   * otherwise. Size-bounded by `CHAIN_RECORD_MAX_BYTES`.
   */
  private async readRecordFile(
    target: string,
  ): Promise<ChainRecord | 'not-found' | { readonly ok: false; readonly reason: string }> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return 'not-found';
      if (code === 'ELOOP') return { ok: false, reason: 'symlink-refused' };
      return { ok: false, reason: 'store-unavailable' };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { ok: false, reason: 'not-a-regular-file' };
      if (stat.size > CHAIN_RECORD_MAX_BYTES) return { ok: false, reason: 'record-too-large' };
      const buffer = Buffer.alloc(CHAIN_RECORD_MAX_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > CHAIN_RECORD_MAX_BYTES) return { ok: false, reason: 'record-too-large' };
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
      } catch {
        return { ok: false, reason: 'not-valid-json' };
      }
      const decoded = readChainRecord(parsed);
      if (!decoded.ok) return { ok: false, reason: decoded.reason };
      return decoded.record;
    } catch {
      return { ok: false, reason: 'store-unavailable' };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async writeFile(dir: string, key: string, record: ChainRecord): Promise<void> {
    const body = `${JSON.stringify(record, null, 2)}\n`;
    if (Buffer.byteLength(body, 'utf8') > CHAIN_RECORD_MAX_BYTES) throw new Error('record-too-large');
    const target = join(dir, `${key}.json`);
    const temp = join(dir, `${key}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    try {
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(body, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    // The rename is durable only once the directory entry is synced; a failure here is a failed write.
    const dirHandle = await fs.open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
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
