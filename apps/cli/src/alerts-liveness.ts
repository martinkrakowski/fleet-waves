/**
 * Quiet liveness signal readers for owner alerts: the input-boundary half of
 * `OwnerAlertSignals` (`conductorLastFinishedPassAtIso`, `haltedOnPurpose`,
 * `trainLastTickAtIso`, `trainStoppedOnPurpose`, `releaseConsecutiveFailures`,
 * `agyLastActivityAtIso`, `agyExpectedOn`) plus `unreadableSources`.
 *
 * Nothing here reads the environment; every path, flag, directory and clock
 * arrives through `OwnerAlertLivenessOptions`. A source that cannot be read
 * truthfully is named in `unreadableSources` and its signal field is omitted:
 * never a guess, never quiet, and the reader never throws and never writes.
 */

import { open, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';

import {
  isStrictIsoInstant,
  type OwnerAlertSignals,
} from '@fleet/operator-coordination';
import {
  ConductorHaltAdapter,
  ConductorPassTraceAdapter,
  CutoverRecordRepositoryAdapter,
  mergeOwnerOf,
  ShellTrainStopAdapter,
  type ConductorHaltPort,
  type ConductorPassTracePort,
  type CutoverRecordReadResult,
  type CutoverRecordRepositoryPort,
  type ShellStopRead,
  type ShellTrainStopPort,
} from '@fleet/work-execution';

/** Only a future this far beyond the local clock is refused as a bad timestamp. */
const FUTURE_TOLERANCE_MS = 60_000;
const TRAIN_STATUS_MAX_BYTES = 64 * 1024;
const RELEASE_RESULT_MAX_BYTES = 1024;
/** The release job reports every check, two hours apart at most; an older report no longer tells how releases go. */
const RELEASE_RESULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** The exact key set of the release result file; anything else is refused. */
const RELEASE_RESULT_KEYS: readonly string[] = ['at', 'outcome', 'consecutiveFailures'];
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Paths, flags, directories and the clock; no environment variable is read. */
export interface OwnerAlertLivenessOptions {
  readonly stateDir: string;
  readonly nowIso: string;
  readonly trainStateDir?: string;
  readonly releaseResultFile?: string;
  readonly agyActivityPath?: string;
  /** Only `'1'` means agy is expected on; any other value or omission emits no agy signal. */
  readonly agyExpectedOn?: string;
  readonly passTrace?: Pick<ConductorPassTracePort, 'list'>;
  readonly halt?: Pick<ConductorHaltPort, 'read'>;
  readonly trainStop?: Pick<ShellTrainStopPort, 'read'>;
  readonly cutoverRecord?: Pick<CutoverRecordRepositoryPort, 'read'>;
}

type Unreadable = { readonly ok: false };
type ReadOk = { readonly ok: true; readonly value: unknown };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when any object in the parsed value carries a reserved key. */
function hasReservedKey(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== 'object' || current === null) continue;
    for (const key of Object.keys(current)) {
      if (RESERVED_KEYS.has(key)) return true;
      const child: unknown = Reflect.get(current, key);
      if (typeof child === 'object' && child !== null) stack.push(child);
    }
  }
  return false;
}

/**
 * Bounded, link-free read of a small JSON file: opened with
 * `O_NOFOLLOW | O_NONBLOCK`, regular files only, at most `maxBytes` bytes.
 * Missing, symlinked, non-regular, oversized and unparsable files all refuse.
 */
async function readBoundedJson(path: string, maxBytes: number): Promise<ReadOk | Unreadable> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { ok: false };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false };
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const { bytesRead } = await handle.read(buffer, total, maxBytes + 1 - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) return { ok: false };
    return { ok: true, value: JSON.parse(buffer.subarray(0, total).toString('utf8')) };
  } catch {
    return { ok: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** True only for a strict instant the local clock accepts as not in the future. */
function isUsableInstant(value: unknown, nowMs: number): value is string {
  return isStrictIsoInstant(value) && Date.parse(value) <= nowMs + FUTURE_TOLERANCE_MS;
}

/** Real pass trace of `<stateDir>/conductor-passes.json` with the shared defaults. */
function defaultPassTrace(stateDir: string): Pick<ConductorPassTracePort, 'list'> {
  return new ConductorPassTraceAdapter({ stateDir, readOnly: true });
}

/** Real halt marker of `<stateDir>/conductor-halt.json`; read-only never writes. */
function defaultHalt(stateDir: string): Pick<ConductorHaltPort, 'read'> {
  return new ConductorHaltAdapter({ stateDir, readOnly: true });
}

/** The last recorded conductor pass instant, or a named unreadable source. `none` is a readable trace without a pass. */
async function readConductorPassAt(
  passTrace: Pick<ConductorPassTracePort, 'list'>,
  nowMs: number,
): Promise<{ readonly atIso?: string; readonly none?: true; readonly unreadable: boolean }> {
  let listed;
  try {
    listed = await passTrace.list();
  } catch {
    return { unreadable: true };
  }
  if (listed.outcome !== 'listed') return { unreadable: true };
  if (listed.traces.length === 0) return { none: true, unreadable: true };
  const lastIso: unknown = listed.traces[listed.traces.length - 1]?.nowIso;
  if (!isUsableInstant(lastIso, nowMs)) return { unreadable: true };
  return { atIso: lastIso, unreadable: false };
}

/** The conductor halt marker state, or a named unreadable source. */
async function readHalt(halt: Pick<ConductorHaltPort, 'read'>): Promise<{ readonly halted?: boolean; readonly unreadable: boolean }> {
  let state;
  try {
    state = await halt.read();
  } catch {
    return { unreadable: true };
  }
  if (state.state === 'halted') return { halted: true, unreadable: false };
  if (state.state === 'clear') return { unreadable: false };
  return { unreadable: true };
}

/** The merge train's `status.json` tick, or a named unreadable source. */
async function readTrainTick(
  statusFile: string,
  nowMs: number,
): Promise<{ readonly atIso?: string; readonly unreadable: boolean }> {
  const file = await readBoundedJson(statusFile, TRAIN_STATUS_MAX_BYTES);
  if (!file.ok || !isPlainObject(file.value) || hasReservedKey(file.value)) return { unreadable: true };
  const at: unknown = file.value['at'];
  if (!isUsableInstant(at, nowMs)) return { unreadable: true };
  return { atIso: at, unreadable: false };
}

/**
 * Real stop mark of the train's folder; a read never writes. The adapter takes only an absolute path that is
 * no link, so the folder is resolved first: a setting that finds `status.json` finds the mark as well.
 */
async function defaultTrainStop(trainStateDir: string): Promise<Pick<ShellTrainStopPort, 'read'>> {
  const legacyStateDir = await realpath(trainStateDir).catch(() => trainStateDir);
  return new ShellTrainStopAdapter({ legacyStateDir });
}

/** How the train stands to its stop mark; a reader that throws is unreadable. */
async function readTrainStop(trainStop: Pick<ShellTrainStopPort, 'read'>): Promise<ShellStopRead> {
  try {
    return await trainStop.read();
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * The release result file's consecutive-failure count, or a named unreadable
 * source. Exact keys, an `outcome`/count pair that agrees, an integer count
 * in range, and a calendar-valid instant of the last six hours are all required.
 */
async function readReleaseFailures(
  releaseResultFile: string,
  nowMs: number,
): Promise<{ readonly failures?: number; readonly unreadable: boolean }> {
  const file = await readBoundedJson(releaseResultFile, RELEASE_RESULT_MAX_BYTES);
  if (!file.ok || !isPlainObject(file.value) || hasReservedKey(file.value)) return { unreadable: true };
  const keys = Object.keys(file.value);
  if (keys.length !== RELEASE_RESULT_KEYS.length || !RELEASE_RESULT_KEYS.every((key) => keys.includes(key))) {
    return { unreadable: true };
  }
  const at: unknown = file.value['at'];
  const outcome: unknown = file.value['outcome'];
  const failures: unknown = file.value['consecutiveFailures'];
  if (!isUsableInstant(at, nowMs) || nowMs - Date.parse(at) > RELEASE_RESULT_MAX_AGE_MS) return { unreadable: true };
  if (outcome !== 'ok' && outcome !== 'failed') return { unreadable: true };
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0 || failures > 1000) {
    return { unreadable: true };
  }
  if (outcome === 'ok' && failures !== 0) return { unreadable: true };
  if (outcome === 'failed' && failures < 1) return { unreadable: true };
  return { failures, unreadable: false };
}

/** The agy activity file's modification instant, or a named unreadable source. */
async function readAgyActivity(
  agyActivityPath: string,
  nowMs: number,
): Promise<{ readonly atIso?: string; readonly unreadable: boolean }> {
  if (agyActivityPath === '') return { unreadable: true };
  let stat;
  try {
    stat = await lstat(agyActivityPath);
  } catch {
    return { unreadable: true };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { unreadable: true };
  const mtimeMs: number = stat.mtimeMs;
  const modified = new Date(mtimeMs);
  // A time outside the calendar range has no ISO form and would throw below.
  if (Number.isNaN(modified.getTime()) || mtimeMs > nowMs + FUTURE_TOLERANCE_MS) return { unreadable: true };
  return { atIso: modified.toISOString(), unreadable: false };
}

/**
 * Read every configured liveness source and return the quiet-liveness fields.
 * Never throws; a refused source is named in `unreadableSources` and its
 * signal field is omitted.
 */
export async function readOwnerAlertLivenessSignals(
  options: OwnerAlertLivenessOptions,
): Promise<OwnerAlertSignals> {
  if (!isStrictIsoInstant(options.nowIso)) {
    return { unreadableSources: ['clock'] };
  }
  const nowMs = Date.parse(options.nowIso);
  const unreadableSources: string[] = [];
  /** Built mutably; every field is optional in `OwnerAlertSignals`. */
  const signals: {
    conductorLastFinishedPassAtIso?: string;
    haltedOnPurpose?: boolean;
    trainLastTickAtIso?: string;
    trainStoppedOnPurpose?: boolean;
    releaseConsecutiveFailures?: number;
    agyExpectedOn?: boolean;
    agyLastActivityAtIso?: string;
  } = {};

  const pass = await readConductorPassAt(options.passTrace ?? defaultPassTrace(options.stateDir), nowMs);
  if (pass.atIso !== undefined) signals.conductorLastFinishedPassAtIso = pass.atIso;
  const halt = await readHalt(options.halt ?? defaultHalt(options.stateDir));
  // A conductor halted on purpose before its first pass has nothing to report.
  if (pass.unreadable && !(pass.none === true && halt.halted === true)) unreadableSources.push('conductor-passes');
  if (halt.halted === true) signals.haltedOnPurpose = true;
  if (halt.unreadable) unreadableSources.push('conductor-halt');

  if (typeof options.trainStateDir === 'string' && options.trainStateDir !== '') {
    const stop = await readTrainStop(options.trainStop ?? (await defaultTrainStop(options.trainStateDir)));
    if (stop.status === 'stopped') {
      let recordRead: CutoverRecordReadResult;
      try {
        recordRead = await (
          options.cutoverRecord ?? new CutoverRecordRepositoryAdapter({ stateDir: options.stateDir, readOnly: true })
        ).read();
      } catch {
        recordRead = { status: 'unreadable' };
      }
      const owner = mergeOwnerOf(recordRead, stop);
      if (owner === 'platform') {
        signals.trainStoppedOnPurpose = true;
      } else {
        const markAtIso = stop.atIso;
        if (isUsableInstant(markAtIso, nowMs)) {
          let atIso: string = markAtIso;
          if (recordRead.status === 'ok' && isUsableInstant(recordRead.record.updatedAtIso, nowMs)) {
            const recordAtIso: string = recordRead.record.updatedAtIso;
            if (Date.parse(recordAtIso) > Date.parse(atIso)) {
              atIso = recordAtIso;
            }
          }
          signals.trainLastTickAtIso = atIso;
        } else {
          unreadableSources.push('train-stop');
        }
        if (recordRead.status === 'unreadable' || recordRead.status === 'unknown-version') {
          unreadableSources.push('cutover-record');
        }
      }
    } else {
      // A stop that is not answered yet is still watched: the train owes one more tick.
      const train = await readTrainTick(
        options.trainStateDir.endsWith('/') ? `${options.trainStateDir}status.json` : `${options.trainStateDir}/status.json`,
        nowMs,
      );
      if (train.atIso !== undefined) signals.trainLastTickAtIso = train.atIso;
      if (train.unreadable) unreadableSources.push('train-status');
      if (stop.status === 'unreadable') unreadableSources.push('train-stop');
    }
  }

  if (typeof options.releaseResultFile === 'string' && options.releaseResultFile !== '') {
    const release = await readReleaseFailures(options.releaseResultFile, nowMs);
    if (release.failures !== undefined) signals.releaseConsecutiveFailures = release.failures;
    if (release.unreadable) unreadableSources.push('release-result');
  }

  if (options.agyExpectedOn === '1') {
    signals.agyExpectedOn = true;
    if (typeof options.agyActivityPath === 'string' && options.agyActivityPath !== '') {
      const agy = await readAgyActivity(options.agyActivityPath, nowMs);
      if (agy.atIso !== undefined) signals.agyLastActivityAtIso = agy.atIso;
      if (agy.unreadable) unreadableSources.push('agy-activity');
    } else {
      unreadableSources.push('agy-activity');
    }
  }

  if (unreadableSources.length > 0) {
    return { ...signals, unreadableSources } as OwnerAlertSignals;
  }
  return signals as OwnerAlertSignals;
}
