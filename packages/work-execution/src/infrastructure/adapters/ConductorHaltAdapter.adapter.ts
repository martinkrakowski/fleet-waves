// @generated adapter scaffold — refined for lane K7-1.
/**
 * ConductorHaltAdapter implements ConductorHaltPort over the conductor's halt
 * marker of a state directory (plan §3.7, owner decision K7-D2): one record
 * in `<stateDir>/conductor-halt.json`, optionally in memory only, written
 * under the shared exclusive lock with an atomic rename, the exact bytes
 * quarantined when the file is unreadable. It never shares another store's
 * file.
 *
 * An unreadable marker is a halt; halting never fails on a bad file; lifting
 * does. Setting `halted: true` quarantines the unreadable bytes and replaces
 * the file; setting `halted: false` refuses until a readable marker exists.
 * The file joins `fleet-v2 state check` and `state restore`.
 *
 * The marker does not say who halted. What the credit floor knows is kept beside it in
 * `conductor-credit-hold.json`, so an older build reads the marker as before: the stamp of the halt the
 * floor set (a stamp names one change of the marker), and the last pass an unreadable balance blocked.
 * A `halted: true` from anyone else over a credit halt takes the stamp away: it is an ordinary halt then.
 * A halt of new model work only is recorded the same way in `conductor-halt-scope.json`; without that
 * record, or with one that names another halt or cannot be read, a halt stops everything.
 * A halt notice that was not stored is kept beside it in `conductor-credit-notice.json`, named by the
 * same stamp, until a later pass raises and clears it; an older build ignores that file. That file is
 * read bounded: a symlink, a file that is not a regular file and a file over 8192 bytes are refused
 * before they are read. A file that is there but cannot be read as one record is no notice of "nothing
 * pending": it is reported as unreadable, so a later pass still tells the owner that the conductor
 * stands still.
 */

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  CONDUCTOR_HALT_RECORD_VERSION,
  isZonedIsoDateTime,
  readConductorHaltRecord,
  type ConductorHaltRecord,
  type ConductorHaltState,
} from '../../domain/conductor-halt.js';
import {
  NEW_MODEL_WORK_SCOPE,
  conductorHaltScopeOf,
  parseConductorHaltScopeRecord,
  type ConductorHaltScope,
  type ConductorHaltScopeRecord,
} from '../../domain/new-model-work-hold.js';
import type {
  ConductorHaltCompareAndLiftPort,
  ConductorHaltLiftIfResult,
} from '../../application/ports/out/ConductorHaltCompareAndLiftPort.out-port.js';
import type {
  ConductorHaltPort,
  ConductorHaltSetResult,
} from '../../application/ports/out/ConductorHaltPort.out-port.js';
import {
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  assertStoreWritable,
  inspectRecordListBytes,
  readBoundedStoreBytes,
  rejectUnreadableStateFile,
  withFileLock,
  writeJsonAtomically,
} from './file-store.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';

export interface ConductorHaltAdapterOptions {
  /** When set, the halt marker persists here and reloads on first use. */
  readonly stateDir?: string;
  readonly fileName?: string;
  /** Read-only mode: an unreadable marker reads as `unreadable` without quarantining or writing. */
  readonly readOnly?: boolean;
}

const DEFAULT_FILE_NAME = 'conductor-halt.json';
const CREDIT_HOLD_FILE_NAME = 'conductor-credit-hold.json';
const CREDIT_NOTICE_FILE_NAME = 'conductor-credit-notice.json';
const HALT_SCOPE_FILE_NAME = 'conductor-halt-scope.json';
const CREDIT_NOTICE_MAX_BYTES = 8192;
const CREDIT_NOTICE_MAX_SUMMARY = 1024;
/** How long a noted block still counts when no pass renews or ends it (a stopped driver, a floor turned off). */
const CREDIT_BLOCK_FRESH_MS = 30 * 60_000;

export const CREDIT_HALT_NOTICE_KINDS = ['credit-floor-halted', 'credit-floor-config-invalid'] as const;
export type CreditHaltNoticeKind = (typeof CREDIT_HALT_NOTICE_KINDS)[number];

/** One credit halt notice that still has to be raised; a stamp names one change of the marker. */
export interface CreditNoticeRecord {
  readonly version: 1;
  readonly haltChangedAtIso: string;
  readonly kind: CreditHaltNoticeKind;
  readonly summary: string;
}

/**
 * What the stored notice file holds for the halt in force: nothing, one record, or a file that cannot be
 * read as one record. A file that cannot be read is not "no notice pending": the conductor stands still
 * either way, and the owner has to learn that.
 */
export type PendingCreditNotice =
  | { readonly status: 'none' }
  | { readonly status: 'pending'; readonly notice: CreditNoticeRecord }
  | { readonly status: 'unreadable' };

/** The stored file as it is read: the same three cases, with the record itself. */
type StoredCreditNotice =
  | { readonly status: 'none' }
  | { readonly status: 'stored'; readonly record: CreditNoticeRecord }
  | { readonly status: 'unreadable' };

function parseCreditNoticeRecord(raw: unknown): CreditNoticeRecord | undefined {
  try {
    const snapshot = snapshotPlainDataRecord(raw);
    if (snapshot === null || Object.keys(snapshot).length !== 4) return undefined;
    const { version, haltChangedAtIso, kind, summary } = snapshot;
    if (version !== 1 || !isZonedIsoDateTime(haltChangedAtIso)) return undefined;
    if (
      typeof kind !== 'string' || !(CREDIT_HALT_NOTICE_KINDS as readonly string[]).includes(kind) ||
      typeof summary !== 'string' || summary.length === 0 || summary.length > CREDIT_NOTICE_MAX_SUMMARY
    ) return undefined;
    return { version: 1, haltChangedAtIso, kind: kind as CreditHaltNoticeKind, summary };
  } catch {
    return undefined;
  }
}

/** Whether two zoned stamps name the same instant. */
function sameHaltStamp(left: string, right: string): boolean {
  const a = Date.parse(left);
  return Number.isFinite(a) && a === Date.parse(right);
}

/** What a halt records beside the marker; a plain halt or a lift is neither. */
interface HaltKind {
  readonly credit: boolean;
  readonly scope: ConductorHaltScope;
}

const PLAIN_HALT: HaltKind = { credit: false, scope: 'all' };

function isPlainHalt(kind: HaltKind): boolean {
  return !kind.credit && kind.scope === 'all';
}

/** What the credit floor recorded beside the marker. */
interface CreditHoldRecord {
  readonly version: 1;
  /** `changedAtIso` of the halt the floor set; null when none, or when another halt was asked for since. */
  readonly haltChangedAtIso: string | null;
  /** True from a blocked pass until the next usable reading. */
  readonly blocked: boolean;
  /** The last pass that an unreadable balance blocked. */
  readonly blockedAtIso: string | null;
}

const NO_CREDIT_HOLD: CreditHoldRecord = { version: 1, haltChangedAtIso: null, blocked: false, blockedAtIso: null };

function parseCreditHoldRecord(raw: unknown): CreditHoldRecord | undefined {
  const isTimeOrNull = (value: unknown): value is string | null => value === null || isZonedIsoDateTime(value);
  try {
    const { version, haltChangedAtIso, blocked, blockedAtIso } = snapshotPlainDataRecord(raw) ?? {};
    return version === 1 && isTimeOrNull(haltChangedAtIso) && typeof blocked === 'boolean' && isTimeOrNull(blockedAtIso)
      ? { version, haltChangedAtIso, blocked, blockedAtIso }
      : undefined;
  } catch {
    return undefined;
  }
}
/** The other work-execution stores own their own files; never those. */
const OTHER_STORE_FILE_NAMES = [
  'cutover-shadow-attestations.json',
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
  'run-journal.json',
  'lane-runs.json',
  'conductor-driver-lease.json',
  'killall-halt.json',
  'killall-train-pause.json',
];
/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The reader's record parser, shared with `fleet-v2 state check`. Never throws:
 * any malformed entry is `undefined`, which makes the file unreadable so the
 * exact bytes are quarantined instead of silently dropped.
 */
export function parseConductorHaltStateRecord(raw: unknown): ConductorHaltRecord | undefined {
  try {
    const result = readConductorHaltRecord(raw);
    if (!result.ok) {
      return undefined;
    }
    return result.record;
  } catch {
    return undefined;
  }
}

/** The current marker of a list: the last record; an empty list is none. */
function currentRecordOf(records: readonly ConductorHaltRecord[]): ConductorHaltRecord | null {
  if (records.length === 0) {
    return null;
  }
  return records[records.length - 1];
}

/** The stored record's state: a halted record is a halt, any other is clear. */
function stateOfRecord(record: ConductorHaltRecord | null): ConductorHaltState {
  if (record === null) {
    return { state: 'clear', record: null };
  }
  return record.halted ? { state: 'halted', record } : { state: 'clear', record };
}

export class ConductorHaltAdapter implements ConductorHaltPort, ConductorHaltCompareAndLiftPort {
  private inMemoryRecord: ConductorHaltRecord | null = null;
  private inMemoryCreditHold: CreditHoldRecord = NO_CREDIT_HOLD;
  private inMemoryCreditNotice: CreditNoticeRecord | null = null;
  private inMemoryHaltScope: ConductorHaltScopeRecord | null = null;

  constructor(private readonly options: ConductorHaltAdapterOptions = {}) {
    const { fileName } = options;
    if (fileName !== undefined) {
      if (OTHER_STORE_FILE_NAMES.includes(fileName)) {
        throw new Error('ConductorHaltAdapter refuses a fileName that collides with another store');
      }
      if (!SAFE_FILE_NAME.test(fileName) || fileName === '.' || fileName === '..') {
        throw new Error('ConductorHaltAdapter refuses unsafe state file name');
      }
    }
  }

  async read(): Promise<ConductorHaltState> {
    const target = this.statePath;
    if (target === null) {
      return stateOfRecord(this.inMemoryRecord);
    }
    try {
      return stateOfRecord(currentRecordOf(await this.readRecordsFromDisk(target)));
    } catch (error: unknown) {
      if (
        error instanceof StateFileUnreadableError ||
        error instanceof StateFileUnreadableReadOnlyError
      ) {
        return { state: 'unreadable' };
      }
      throw error;
    }
  }

  async set(request: { readonly halted: boolean; readonly nowIso: string }): Promise<ConductorHaltSetResult> {
    return this.change(request, PLAIN_HALT);
  }

  /** Halt for the credit floor; a halt already in force stays whose it is. */
  async haltForCredit(nowIso: string, scope: ConductorHaltScope = 'all'): Promise<ConductorHaltSetResult> {
    return this.change({ halted: true, nowIso }, { credit: true, scope });
  }

  /** Halt new model work only; a halt already in force keeps its scope and its owner. */
  async haltNewModelWork(nowIso: string): Promise<ConductorHaltSetResult> {
    return this.change({ halted: true, nowIso }, { credit: false, scope: NEW_MODEL_WORK_SCOPE });
  }

  private async change(
    request: { readonly halted: boolean; readonly nowIso: string },
    kind: HaltKind,
  ): Promise<ConductorHaltSetResult> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    // F96: snapshot and validate every field before any state is read or
    // written, so a malformed input never touches memory or disk and never
    // echoes a caller string.
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (
      snapshot === null ||
      Object.keys(snapshot).length !== 2 ||
      !Object.hasOwn(snapshot, 'halted') ||
      !Object.hasOwn(snapshot, 'nowIso') ||
      typeof snapshot.halted !== 'boolean' ||
      typeof snapshot.nowIso !== 'string' ||
      snapshot.nowIso.length > 64 ||
      !isZonedIsoDateTime(snapshot.nowIso)
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const valid = { halted: snapshot.halted, nowIso: snapshot.nowIso };
    const target = this.statePath;
    if (target === null) {
      return this.mutateInMemory(valid, kind);
    }
    return this.mutateOnDisk(target, valid, kind);
  }

  /** Memory mode: one field; nothing stored and `halted: false` still writes the record. */
  private async mutateInMemory(
    request: { readonly halted: boolean; readonly nowIso: string },
    kind: HaltKind,
  ): Promise<ConductorHaltSetResult> {
    const current = this.inMemoryRecord;
    if (current !== null && current.halted === request.halted) {
      if (isPlainHalt(kind)) {
        await this.recordKind(null, kind);
      }
      return { outcome: 'unchanged', record: current };
    }
    const record = recordFor(request, current);
    this.inMemoryRecord = record;
    await this.recordKind(record.changedAtIso, kind);
    return { outcome: 'changed', record };
  }

  /**
   * File mode: under the store's lock. An unreadable file is quarantined by
   * the read; halting over it writes a full halt, lifting refuses it. A halt of new
   * model work only refuses it too: the unreadable marker already halts everything.
   */
  private async mutateOnDisk(
    target: string,
    request: { readonly halted: boolean; readonly nowIso: string },
    kind: HaltKind,
  ): Promise<ConductorHaltSetResult> {
    return withFileLock(`${target}.lock`, async () => {
      let current: ConductorHaltRecord | null;
      let scope = kind.scope;
      try {
        current = currentRecordOf(await this.readRecordsFromDisk(target));
      } catch (error: unknown) {
        if (!(error instanceof StateFileUnreadableError)) {
          throw error;
        }
        if (!request.halted || (!kind.credit && scope !== 'all')) {
          return { outcome: 'refused', reason: 'marker-unreadable' };
        }
        current = null;
        scope = 'all';
      }
      if (current !== null && current.halted === request.halted) {
        if (isPlainHalt(kind)) {
          await this.recordKind(null, kind);
        }
        return { outcome: 'unchanged', record: current };
      }
      const record = recordFor(request, current);
      await writeJsonAtomically(target, [record]);
      // After the marker: a crash in between leaves an ordinary halt.
      await this.recordKind(record.changedAtIso, { credit: kind.credit, scope });
      return { outcome: 'changed', record };
    });
  }

  /** Record what this change of the marker is, under the marker's lock; null takes both records away from the halt in force. */
  private async recordKind(changedAtIso: string | null, kind: HaltKind): Promise<void> {
    // The scope first: when a full halt is asked for, nothing may fail before the narrow scope is gone.
    await this.stampHaltScope(kind.scope === 'all' ? null : changedAtIso);
    if (kind.credit || changedAtIso === null) {
      await this.stampCreditHalt(kind.credit ? changedAtIso : null);
    }
  }

  /** Record which halt holds new model work only, null for none; an unchanged answer is not written. */
  private async stampHaltScope(haltChangedAtIso: string | null): Promise<void> {
    const current = await this.readHaltScope();
    if ((current?.haltChangedAtIso ?? null) === haltChangedAtIso) {
      return;
    }
    const next: ConductorHaltScopeRecord | null =
      haltChangedAtIso === null ? null : { version: 1, haltChangedAtIso, scope: NEW_MODEL_WORK_SCOPE };
    const target = this.besideMarker(HALT_SCOPE_FILE_NAME);
    if (target === null) {
      this.inMemoryHaltScope = next;
    } else {
      await writeJsonAtomically(target, next === null ? [] : [next]);
    }
  }

  /** The stored scope record; an absent, unreadable or unknown one is null, which means a halt of everything. */
  private async readHaltScope(): Promise<ConductorHaltScopeRecord | null> {
    const target = this.besideMarker(HALT_SCOPE_FILE_NAME);
    if (target === null) {
      return this.inMemoryHaltScope;
    }
    try {
      const stored = inspectRecordListBytes(await fs.readFile(target), parseConductorHaltScopeRecord);
      return stored.status === 'ok' && stored.records.length === 1 ? stored.records[0] : null;
    } catch {
      return null;
    }
  }

  /** The scope of this halt: `all` unless the scope record names this very halt. */
  async haltScope(state: ConductorHaltState): Promise<ConductorHaltScope> {
    return state.state === 'halted' ? conductorHaltScopeOf(state, await this.readHaltScope()) : 'all';
  }

  /** Record which halt is the credit floor's, null for none. Under the marker's lock; an absent stamp is not written. */
  private async stampCreditHalt(haltChangedAtIso: string | null): Promise<void> {
    const hold = await this.readCreditHold();
    const current = hold === 'unreadable' ? NO_CREDIT_HOLD : hold;
    if (current.haltChangedAtIso !== haltChangedAtIso) {
      await this.writeCreditHold({ ...current, haltChangedAtIso });
    }
  }

  /** True while the marker holds the very halt the credit floor set; an unreadable record is no. */
  async isCreditHalt(state: ConductorHaltState): Promise<boolean> {
    if (state.state !== 'halted') {
      return false;
    }
    const hold = await this.readCreditHold();
    return hold !== 'unreadable' && hold.haltChangedAtIso === state.record.changedAtIso;
  }

  /** Note that this pass is blocked because the balance cannot be read, or that a usable reading ended the block. */
  async noteCreditBlock(blocked: boolean, nowIso: string): Promise<void> {
    const hold = await this.readCreditHold();
    if (blocked || hold === 'unreadable' || hold.blocked) {
      await this.updateCreditHold((current) => ({
        ...current,
        blocked,
        // An unreadable record may have held a block, so its time starts again now.
        blockedAtIso: blocked || hold === 'unreadable' ? new Date(nowIso).toISOString() : current.blockedAtIso,
      }));
    }
  }

  /** The last pass an unreadable balance blocked, null when none is recorded; throws when that cannot be read. */
  async lastCreditBlockIso(): Promise<string | null> {
    const hold = await this.readCreditHold();
    if (hold === 'unreadable') {
      throw new Error('the credit hold record cannot be read');
    }
    return hold.blockedAtIso;
  }

  /**
   * The state a new start reads: a current credit block counts as a halt. A block nobody renewed for 30
   * minutes, or an unreadable credit record, does not; such a start waits for its first pass instead.
   */
  async readForStart(nowIso: string): Promise<ConductorHaltState> {
    const state = await this.read();
    const hold = await this.readCreditHold();
    if (state.state !== 'clear' || hold === 'unreadable' || !hold.blocked || hold.blockedAtIso === null) {
      return state;
    }
    return Date.parse(nowIso) - Date.parse(hold.blockedAtIso) <= CREDIT_BLOCK_FRESH_MS
      ? {
          state: 'halted',
          record: { version: CONDUCTOR_HALT_RECORD_VERSION, halted: true, changedAtIso: hold.blockedAtIso },
        }
      : state;
  }

  private besideMarker(name: string): string | null {
    const target = this.statePath;
    return target === null ? null : join(dirname(target), name);
  }

  private async readCreditHold(): Promise<CreditHoldRecord | 'unreadable'> {
    const target = this.besideMarker(CREDIT_HOLD_FILE_NAME);
    if (target === null) {
      return this.inMemoryCreditHold;
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(target);
    } catch (error: unknown) {
      return (error as { code?: string }).code === 'ENOENT' ? NO_CREDIT_HOLD : 'unreadable';
    }
    const stored = inspectRecordListBytes(buffer, parseCreditHoldRecord);
    return stored.status === 'ok' && stored.records.length === 1 ? stored.records[0] : 'unreadable';
  }

  private async writeCreditHold(next: CreditHoldRecord): Promise<void> {
    const target = this.besideMarker(CREDIT_HOLD_FILE_NAME);
    if (target === null) {
      this.inMemoryCreditHold = next;
    } else {
      await writeJsonAtomically(target, [next]);
    }
  }

  /** Change the record under the marker's lock, which `set` holds too; an unreadable one is replaced. */
  private async updateCreditHold(change: (current: CreditHoldRecord) => CreditHoldRecord): Promise<void> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    const apply = async (): Promise<void> => {
      const hold = await this.readCreditHold();
      await this.writeCreditHold(change(hold === 'unreadable' ? NO_CREDIT_HOLD : hold));
    };
    const target = this.statePath;
    await (target === null ? apply() : withFileLock(`${target}.lock`, apply));
  }

  /** Store one pending notice under the marker's lock; answers the stamp of the credit halt in force, else null. */
  async noteCreditNotice(notice: { readonly kind: CreditHaltNoticeKind; readonly summary: string }): Promise<string | null> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    if (!(CREDIT_HALT_NOTICE_KINDS as readonly string[]).includes(notice.kind) ||
        notice.summary.length === 0 || notice.summary.length > CREDIT_NOTICE_MAX_SUMMARY) return null;
    const apply = async (): Promise<string | null> => {
      const target = this.statePath;
      const state = stateOfRecord(
        target === null ? this.inMemoryRecord : currentRecordOf(await this.readRecordsFromDisk(target)),
      );
      if (state.state !== 'halted' || !(await this.isCreditHalt(state))) return null;
      const record: CreditNoticeRecord = {
        version: 1, haltChangedAtIso: state.record.changedAtIso, kind: notice.kind, summary: notice.summary,
      };
      if (target === null) this.inMemoryCreditNotice = record;
      else await writeJsonAtomically(this.besideMarker(CREDIT_NOTICE_FILE_NAME)!, [record]);
      return record.haltChangedAtIso;
    };
    const target = this.statePath;
    return await (target === null ? apply() : withFileLock(`${target}.lock`, apply));
  }

  /**
   * The pending notice for this very credit halt: one record, none, or a stored file that cannot be read
   * as one record. Takes no lock and writes nothing.
   */
  async pendingCreditNotice(state: ConductorHaltState): Promise<PendingCreditNotice> {
    if (state.state !== 'halted' || !(await this.isCreditHalt(state))) return { status: 'none' };
    const stored = await this.readCreditNotice();
    if (stored.status === 'none') return { status: 'none' };
    if (stored.status === 'unreadable') return { status: 'unreadable' };
    return sameHaltStamp(stored.record.haltChangedAtIso, state.record.changedAtIso)
      ? { status: 'pending', notice: stored.record }
      : { status: 'none' };
  }

  /** Remove the pending notice only when it still names this stamp; a missing or unreadable file is fine. */
  async clearCreditNotice(haltChangedAtIso: string): Promise<void> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    const apply = async (): Promise<void> => {
      const stored = await this.readCreditNotice();
      if (stored.status !== 'stored' || !sameHaltStamp(stored.record.haltChangedAtIso, haltChangedAtIso)) return;
      const target = this.besideMarker(CREDIT_NOTICE_FILE_NAME);
      if (target === null) this.inMemoryCreditNotice = null;
      else await fs.unlink(target).catch((error: unknown) => {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      });
    };
    const target = this.statePath;
    await (target === null ? apply() : withFileLock(`${target}.lock`, apply));
  }

  /**
   * The one stored notice record. The read is bounded: a symlink, a file that is not a regular file and a
   * file over the cap are refused before they are read, and at most the cap is read. A missing file is
   * none; a file that is not exactly one valid record is unreadable, never "no notice pending".
   */
  private async readCreditNotice(): Promise<StoredCreditNotice> {
    const target = this.besideMarker(CREDIT_NOTICE_FILE_NAME);
    if (target === null) {
      return this.inMemoryCreditNotice === null
        ? { status: 'none' }
        : { status: 'stored', record: this.inMemoryCreditNotice };
    }
    let bytes: Buffer;
    try {
      const read = await readBoundedStoreBytes(target, CREDIT_NOTICE_MAX_BYTES);
      if (read.status === 'missing') return { status: 'none' };
      if (read.status !== 'ok') return { status: 'unreadable' };
      bytes = read.bytes;
    } catch {
      return { status: 'unreadable' };
    }
    const stored = inspectRecordListBytes(bytes, parseCreditNoticeRecord);
    if (stored.status !== 'ok') return { status: 'unreadable' };
    if (stored.records.length === 0) return { status: 'none' };
    if (stored.records.length > 1) return { status: 'unreadable' };
    return { status: 'stored', record: stored.records[0] };
  }

  /** Compare-and-lift: lifts the halt only while its stamp is the caller's; one critical section with `set`. */
  async liftIfChangedAt(request: {
    readonly expectedChangedAtIso: string;
    readonly nowIso: string;
  }): Promise<ConductorHaltLiftIfResult> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (
      snapshot === null ||
      Object.keys(snapshot).length !== 2 ||
      !Object.hasOwn(snapshot, 'expectedChangedAtIso') ||
      !Object.hasOwn(snapshot, 'nowIso') ||
      typeof snapshot.expectedChangedAtIso !== 'string' ||
      typeof snapshot.nowIso !== 'string' ||
      snapshot.expectedChangedAtIso.length > 64 ||
      snapshot.nowIso.length > 64 ||
      !isZonedIsoDateTime(snapshot.expectedChangedAtIso) ||
      !isZonedIsoDateTime(snapshot.nowIso)
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const expectedMs = Date.parse(snapshot.expectedChangedAtIso);
    const valid = { halted: false, nowIso: snapshot.nowIso };
    const target = this.statePath;
    if (target === null) {
      return this.compareAndLift(this.inMemoryRecord, expectedMs, valid, (record) => {
        this.inMemoryRecord = record;
      });
    }
    return withFileLock(`${target}.lock`, async () => {
      let current: ConductorHaltRecord | null;
      try {
        current = currentRecordOf(await this.readRecordsFromDisk(target));
      } catch (error: unknown) {
        if (error instanceof StateFileUnreadableError) {
          return { outcome: 'refused', reason: 'marker-unreadable' } as const;
        }
        throw error;
      }
      const decided = this.compareAndLift(current, expectedMs, valid, () => {});
      if (decided.outcome === 'lifted') {
        await writeJsonAtomically(target, [decided.record]);
      }
      return decided;
    });
  }

  /** Pure decision shared by both modes; `store` runs only for a lift (memory mode). */
  private compareAndLift(
    current: ConductorHaltRecord | null,
    expectedMs: number,
    request: { readonly halted: boolean; readonly nowIso: string },
    store: (record: ConductorHaltRecord) => void,
  ): ConductorHaltLiftIfResult {
    if (current === null || !current.halted) {
      return { outcome: 'already-clear' };
    }
    if (Date.parse(current.changedAtIso) !== expectedMs) {
      return { outcome: 'halt-not-ours', record: current };
    }
    const record = recordFor(request, current);
    store(record);
    return { outcome: 'lifted', record };
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? DEFAULT_FILE_NAME;
    if (OTHER_STORE_FILE_NAMES.includes(name)) {
      throw new Error('ConductorHaltAdapter refuses a fileName that collides with another store');
    }
    if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
      throw new Error('ConductorHaltAdapter refuses unsafe state file name');
    }
    return join(stateDir, name);
  }

  private async readRecordsFromDisk(target: string): Promise<readonly ConductorHaltRecord[]> {
    let buffer: Buffer;
    try {
      if (this.options?.readOnly === true) {
        // A symlink (dangling or not) or a non-regular file is unreadable, never absent.
        const info = await fs.lstat(target);
        if (!info.isFile()) throw new StateFileUnreadableReadOnlyError(target, 'not a regular file');
      }
      buffer = await fs.readFile(target);
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return [];
      }
      throw error;
    }
    const inspection = inspectRecordListBytes(buffer, parseConductorHaltStateRecord);
    if (inspection.status === 'unreadable') {
      return rejectUnreadableStateFile(target, inspection.detail, buffer, this.options?.readOnly === true);
    }
    return inspection.records;
  }
}

/**
 * The stored record normalises the request's zoned time with `toISOString`, and its stamp is strictly later
 * than the record it replaces (max of now and the previous stamp + 1 ms), so two writes never share a stamp
 * and a stamp identifies one change.
 */
function recordFor(
  request: { readonly halted: boolean; readonly nowIso: string },
  previous: ConductorHaltRecord | null,
): ConductorHaltRecord {
  const requested = Date.parse(request.nowIso);
  const floor = previous === null ? Number.NEGATIVE_INFINITY : Date.parse(previous.changedAtIso) + 1;
  return {
    version: CONDUCTOR_HALT_RECORD_VERSION,
    halted: request.halted,
    changedAtIso: new Date(Math.max(requested, floor)).toISOString(),
  };
}
