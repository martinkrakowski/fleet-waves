// @generated adapter scaffold — refined for lane KA3a.
/**
 * KillallDrillRecordAdapter implements KillallDrillRecordPort over the killall
 * drill record of a state directory (KA3a, plan §6 "Live drill"): one record
 * in `<stateDir>/killall-drill.json`, optionally in memory only, written under
 * the shared exclusive lock with an atomic rename, the exact bytes quarantined
 * when the file is unreadable. It never shares another store's file. An
 * unreadable drill record is a value, never a default. The file joins
 * `fleet-v2 state check` and `state restore`.
 */

import { types } from 'node:util';
import { join } from 'node:path';

import {
  readKillallDrillRecord,
  type KillallDrillRecord,
} from '../../domain/killall-drill.js';
import type {
  KillallDrillRecordPort,
  KillallDrillRecordRead,
  KillallDrillRecordWriteResult,
} from '../../application/ports/out/KillallDrillRecordPort.out-port.js';
import { assertStoreWritable } from './file-store.js';
import {
  mutateSingleRecordOnDisk,
  readCurrentSingleRecord,
} from './SingleRecordStore.helper.js';

export interface KillallDrillRecordAdapterOptions {
  /** When set, the drill record persists here and reloads on first use. */
  readonly stateDir?: string;
  readonly fileName?: string;
  /** Read-only mode: an unreadable record reads as `unreadable` without quarantining or writing. */
  readonly readOnly?: boolean;
}

const DEFAULT_FILE_NAME = 'killall-drill.json';
/** The other work-execution stores own their own files; never those. */
const OTHER_STORE_FILE_NAMES = [
  'cutover.json',
  'cutover-journal.json',
  'relaunch-plans.json',
  'cutover-shadow-attestations.json',
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
  'run-journal.json',
  'lane-runs.json',
  'conductor-driver-lease.json',
  'conductor-halt.json',
  'lane-plans.json',
  'telemetry-dispositions.json',
  'conductor-passes.json',
  'merge-queue.json',
  'killall-halt.json',
  'killall-train-pause.json',
];
/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The reader's record parser, shared with `fleet-v2 state check`. Never throws:
 * any malformed entry is `undefined`, which makes the file unreadable so the
 * exact bytes are quarantined instead of silently dropped. Reads through
 * `readKillallDrillRecord` with the trusted `types.isProxy` detector, so no
 * getter or Proxy trap ever runs on stored bytes.
 */
export function parseKillallDrillStateRecord(raw: unknown): KillallDrillRecord | undefined {
  try {
    const result = readKillallDrillRecord(raw, types.isProxy);
    if (!result.ok) {
      return undefined;
    }
    return result.record;
  } catch {
    return undefined;
  }
}

/** The stored record's read result: present or missing. */
function readOfRecord(record: KillallDrillRecord | null): KillallDrillRecordRead {
  if (record === null) {
    return { status: 'missing' };
  }
  return { status: 'present', record };
}

export class KillallDrillRecordAdapter implements KillallDrillRecordPort {
  private inMemoryRecord: KillallDrillRecord | null = null;

  constructor(private readonly options: KillallDrillRecordAdapterOptions = {}) {
    const { fileName } = options;
    if (fileName !== undefined) {
      if (OTHER_STORE_FILE_NAMES.includes(fileName)) {
        throw new Error('KillallDrillRecordAdapter refuses a fileName that collides with another store');
      }
      if (!SAFE_FILE_NAME.test(fileName) || fileName === '.' || fileName === '..') {
        throw new Error('KillallDrillRecordAdapter refuses unsafe state file name');
      }
    }
  }

  async read(): Promise<KillallDrillRecordRead> {
    const target = this.statePath;
    if (target === null) {
      return readOfRecord(this.inMemoryRecord);
    }
    // The port contract: a read is missing/present/unreadable and never throws.
    // Any filesystem error the shared helper rethrows (it only maps its own two
    // unreadable-file errors) still reads as `unreadable` here.
    try {
      const outcome = await readCurrentSingleRecord(
        target,
        parseKillallDrillStateRecord,
        this.options?.readOnly === true,
      );
      if (outcome.unreadable) {
        return { status: 'unreadable' };
      }
      return readOfRecord(outcome.record);
    } catch {
      return { status: 'unreadable' };
    }
  }

  async write(record: KillallDrillRecord): Promise<KillallDrillRecordWriteResult> {
    assertStoreWritable(this.options?.readOnly === true, 'KillallDrillRecordAdapter');
    const parsed = parseKillallDrillStateRecord(record);
    if (parsed === undefined) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    const target = this.statePath;
    if (target === null) {
      this.inMemoryRecord = parsed;
      return { outcome: 'written' };
    }
    try {
      const result = await mutateSingleRecordOnDisk({
        target,
        parseRecord: parseKillallDrillStateRecord,
        isActivating: true,
        unreadableReason: 'write-failed',
        isUnchanged: (current) => recordsEqual(current, parsed),
        record: parsed,
        readOnly: this.options?.readOnly === true,
      });
      if (result.outcome === 'refused') {
        return { outcome: 'refused', reason: 'write-failed' };
      }
      return { outcome: 'written' };
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? DEFAULT_FILE_NAME;
    if (OTHER_STORE_FILE_NAMES.includes(name)) {
      throw new Error('KillallDrillRecordAdapter refuses a fileName that collides with another store');
    }
    if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
      throw new Error('KillallDrillRecordAdapter refuses unsafe state file name');
    }
    return join(stateDir, name);
  }
}

/** Field-by-field equality: a record is unchanged only when every field matches. */
function recordsEqual(left: KillallDrillRecord, right: KillallDrillRecord): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.passed === right.passed &&
    left.drilledAtIso === right.drilledAtIso &&
    left.stopPathVersion === right.stopPathVersion &&
    left.failedScenario === right.failedScenario &&
    left.reasonCode === right.reasonCode &&
    left.scenariosPassed.length === right.scenariosPassed.length &&
    left.scenariosPassed.every((scenario, index) => scenario === right.scenariosPassed[index])
  );
}
