/**
 * SeatHealthStoreAdapter implements SeatHealthStorePort in `seat-health.json` of
 * the state directory. Every writer takes the same file lock and names the
 * revision it loaded, so none overwrites another. The file is read bounded and
 * without following a link, and decoded once through the schema below; a file
 * that cannot be read, or has another version, is never replaced.
 *
 * A marker beside the file says that a save has stored it, so a store that later
 * goes missing is unreadable and never an empty one. The marker is written before
 * the file, so a crash can never leave a stored file without it.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

import { createCodec, decodeJsonDocument, parseIsoInstantMs } from '@fleet/shared';

import {
  SEAT_HEALTH_MAX_CLEARED,
  SEAT_HEALTH_MAX_DAILY_PROBE_COUNT,
  SEAT_HEALTH_MAX_MARKS,
  type SeatHealthClearedKey,
  type SeatHealthLoadResult,
  type SeatHealthMark,
  type SeatHealthSaveResult,
  type SeatHealthState,
  type SeatHealthStorePort,
} from '../../application/ports/out/SeatHealthStorePort.out-port.js';
import { PROVIDER_REFUSAL_CODES } from '../../domain/park-causes.js';
import { isSeatKey, SEAT_KEY_MAX_LENGTH } from '../../domain/seat-health.js';
import { readBoundedStoreBytes, withFileLock, writeBytesAtomically, type StateFileInspection } from './file-store.js';

const STORE_FILE = 'seat-health.json';
/** Beside the store file: it says that a save has stored the file. */
const SEEN_MARKER_FILE = `.${STORE_FILE}.seen`;
const STORE_VERSION = 1;
const MAX_STORE_BYTES = 64 * 1024;

const KEY = { kind: 'string', maxLength: SEAT_KEY_MAX_LENGTH } as const;
const INSTANT = { kind: 'string', maxLength: 64 } as const;
const DETECTOR = { isProxy: types.isProxy };

const STATE = createCodec(
  'work-execution.seat-health',
  {
    kind: 'object',
    exact: true,
    fields: {
      version: { kind: 'literal', value: STORE_VERSION },
      revision: { kind: 'integer', min: 0 },
      marks: {
        kind: 'array',
        maxItems: SEAT_HEALTH_MAX_MARKS,
        items: {
          kind: 'object',
          exact: true,
          fields: {
            key: KEY,
            markedAtIso: INSTANT,
            code: { kind: 'enum', values: PROVIDER_REFUSAL_CODES },
            lastProbeAtIso: { kind: 'nullable', of: INSTANT },
            dailyProbeCount: {
              optional: { kind: 'integer', min: 1, max: SEAT_HEALTH_MAX_DAILY_PROBE_COUNT },
            },
          },
        },
      },
      cleared: {
        kind: 'array',
        maxItems: SEAT_HEALTH_MAX_CLEARED,
        items: { kind: 'object', exact: true, fields: { key: KEY, clearedAtIso: INSTANT } },
      },
    },
  },
  DETECTOR,
);

/** Read only when the schema refuses a file: tells another version apart from a damaged file. */
const VERSION_ONLY = createCodec(
  'work-execution.seat-health-version',
  { kind: 'open-object', fields: { version: { kind: 'integer', min: 1 } } },
  DETECTOR,
);

const EMPTY: SeatHealthState = { version: STORE_VERSION, revision: 0, marks: [], cleared: [] };

const isInstant = (text: string): boolean => parseIsoInstantMs(text) !== null;

function hasDistinctSeatKeys(entries: readonly { readonly key: string }[]): boolean {
  return entries.every((entry) => isSeatKey(entry.key)) && new Set(entries.map((entry) => entry.key)).size === entries.length;
}

/** What the schema cannot say: real seat keys, one entry per key and list, readable times and a probed count. */
function isSound(state: SeatHealthState): boolean {
  return (
    hasDistinctSeatKeys(state.marks) &&
    hasDistinctSeatKeys(state.cleared) &&
    state.marks.every(
      (mark) =>
        isInstant(mark.markedAtIso) &&
        (mark.lastProbeAtIso === null || isInstant(mark.lastProbeAtIso)) &&
        (mark.dailyProbeCount === undefined || mark.lastProbeAtIso !== null),
    ) &&
    state.cleared.every((entry) => isInstant(entry.clearedAtIso))
  );
}

function decodeState(bytes: Buffer): SeatHealthLoadResult {
  const decoded = decodeJsonDocument(bytes, STATE, { maxBytes: MAX_STORE_BYTES });
  if (decoded.ok) {
    return isSound(decoded.value) ? { outcome: 'ok', state: decoded.value } : { outcome: 'unreadable' };
  }
  const probe = decodeJsonDocument(bytes, VERSION_ONLY, { maxBytes: MAX_STORE_BYTES });
  const isOtherVersion = probe.ok && probe.value.version !== STORE_VERSION;
  return { outcome: isOtherVersion ? 'unknown-version' : 'unreadable' };
}

/** The state-file look at the bytes of `seat-health.json`: the file holds one record. */
export function inspectSeatHealthStore(bytes: Buffer): StateFileInspection {
  const { outcome } = decodeState(bytes);
  switch (outcome) {
    case 'ok':
      return { status: 'ok', recordCount: 1 };
    case 'unknown-version':
      return { status: 'unknown-version', detail: 'unsupported seat-health version', recordIndex: 0 };
    default:
      return { status: 'unreadable', detail: 'not a valid seat-health record', recordIndex: null };
  }
}

/**
 * The last entry given for each key, oldest first, cut to the limit from the old end; `null` when an entry is not
 * valid. The last one wins, not the latest time, so a new clear always replaces an earlier one with a wrong time.
 */
function lastCleared(cleared: readonly SeatHealthClearedKey[]): SeatHealthClearedKey[] | null {
  const last = new Map<string, { readonly entry: SeatHealthClearedKey; readonly atMs: number }>();
  for (const entry of cleared) {
    const atMs = parseIsoInstantMs(entry.clearedAtIso);
    if (atMs === null || !isSeatKey(entry.key)) {
      return null;
    }
    last.set(entry.key, { entry, atMs });
  }
  return [...last.values()]
    .sort((left, right) => left.atMs - right.atMs)
    .slice(-SEAT_HEALTH_MAX_CLEARED)
    .map((held) => held.entry);
}

const BASE_MARK_FIELDS = ['code', 'key', 'lastProbeAtIso', 'markedAtIso'];
const MARK_FIELDS = [...BASE_MARK_FIELDS, 'dailyProbeCount'].sort((left, right) => left.localeCompare(right));

function hasExactFields(mark: SeatHealthMark, expected: readonly string[]): boolean {
  const fields = Object.keys(mark).sort((left, right) => left.localeCompare(right));
  return fields.length === expected.length && fields.every((field, index) => field === expected[index]);
}

function isProbeCount(count: number | undefined, lastProbeAtIso: string | null): boolean {
  if (count === undefined) {
    return true;
  }
  return (
    lastProbeAtIso !== null &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= SEAT_HEALTH_MAX_DAILY_PROBE_COUNT
  );
}

/** The storeable shape of one mark beyond what the codec enforces on a bounded list. */
function isStoreableMark(mark: SeatHealthMark): boolean {
  return (
    hasExactFields(mark, mark.dailyProbeCount === undefined ? BASE_MARK_FIELDS : MARK_FIELDS) &&
    isSeatKey(mark.key) &&
    isInstant(mark.markedAtIso) &&
    (mark.lastProbeAtIso === null || isInstant(mark.lastProbeAtIso)) &&
    isProbeCount(mark.dailyProbeCount, mark.lastProbeAtIso) &&
    (PROVIDER_REFUSAL_CODES as readonly string[]).includes(mark.code)
  );
}

/**
 * Every given mark must be storeable, then the newest `SEAT_HEALTH_MAX_MARKS` by `markedAtIso`
 * and input index survive in their original relative order; `null` when any mark is invalid.
 */
function boundedMarks(marks: readonly SeatHealthMark[]): SeatHealthMark[] | null {
  const ordered: { readonly mark: SeatHealthMark; readonly index: number; readonly atMs: number }[] = [];
  const seen = new Set<string>();
  for (const [index, mark] of marks.entries()) {
    const atMs = parseIsoInstantMs(mark.markedAtIso);
    if (atMs === null || seen.has(mark.key) || !isStoreableMark(mark)) {
      return null;
    }
    seen.add(mark.key);
    ordered.push({ mark, index, atMs });
  }
  if (ordered.length <= SEAT_HEALTH_MAX_MARKS) {
    return [...marks];
  }
  ordered.sort((left, right) => left.atMs - right.atMs || left.index - right.index);
  const kept = ordered.slice(-SEAT_HEALTH_MAX_MARKS);
  kept.sort((left, right) => left.index - right.index);
  return kept.map(({ mark }) => mark);
}

/** The exact bytes of the next state, or `null` when a later load would refuse them. */
function encodeNext(revision: number, next: Pick<SeatHealthState, 'marks' | 'cleared'>): Buffer | null {
  try {
    const marks = boundedMarks(next.marks);
    const cleared = lastCleared(next.cleared);
    if (marks === null || cleared === null) {
      return null;
    }
    const state: SeatHealthState = { version: STORE_VERSION, revision, marks, cleared };
    const bytes = Buffer.from(JSON.stringify(state), 'utf8');
    return decodeState(bytes).outcome === 'ok' ? bytes : null;
  } catch {
    return null;
  }
}

const refused = (reason: Extract<SeatHealthSaveResult, { outcome: 'refused' }>['reason']): SeatHealthSaveResult => ({
  outcome: 'refused',
  reason,
});

export interface SeatHealthStoreAdapterOptions {
  /** The state directory; must be non-blank. */
  readonly stateDir: string;
}

export class SeatHealthStoreAdapter implements SeatHealthStorePort {
  private readonly filePath: string;
  private readonly seenPath: string;

  constructor(options: SeatHealthStoreAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('SeatHealthStoreAdapter requires a non-blank stateDir string');
    }
    this.filePath = path.join(options.stateDir, STORE_FILE);
    this.seenPath = path.join(options.stateDir, SEEN_MARKER_FILE);
  }

  async load(): Promise<SeatHealthLoadResult> {
    try {
      const read = await readBoundedStoreBytes(this.filePath, MAX_STORE_BYTES);
      if (read.status === 'missing') {
        return (await this.hasBeenSaved()) ? { outcome: 'unreadable' } : { outcome: 'ok', state: EMPTY };
      }
      return read.status === 'ok' ? decodeState(read.bytes) : { outcome: 'unreadable' };
    } catch {
      return { outcome: 'unreadable' };
    }
  }

  /** True once a save has stored the file: a missing store after that disappeared, never an empty one. */
  private async hasBeenSaved(): Promise<boolean> {
    try {
      await fs.access(this.seenPath);
      return true;
    } catch (error: unknown) {
      return (error as { code?: string }).code !== 'ENOENT';
    }
  }

  /**
   * Records that a save may store the file. The marker is written before the file itself, so a
   * crash between the two leaves a marker without a store: a store that is missing then reads as
   * unreadable, never as an empty one. The store's own directory sync carries the marker with it.
   */
  private async markSeen(): Promise<void> {
    try {
      await fs.writeFile(this.seenPath, '', { flag: 'wx', mode: 0o600 });
    } catch (error: unknown) {
      if ((error as { code?: string }).code !== 'EEXIST') {
        throw error;
      }
    }
  }

  /** Takes the marker back when the store file is not there: no save ever stored one. */
  private async unmarkSeenWithoutStoreFile(): Promise<void> {
    try {
      await fs.access(this.filePath);
      return;
    } catch {
      // The store file is missing, so the write stored nothing.
    }
    await fs.rm(this.seenPath, { force: true }).catch(() => undefined);
  }

  async save(
    expectedRevision: number,
    next: Pick<SeatHealthState, 'marks' | 'cleared'>,
  ): Promise<SeatHealthSaveResult> {
    try {
      return await withFileLock(`${this.filePath}.lock`, () => this.saveLocked(expectedRevision, next));
    } catch {
      return refused('write-failed');
    }
  }

  private async saveLocked(
    expectedRevision: number,
    next: Pick<SeatHealthState, 'marks' | 'cleared'>,
  ): Promise<SeatHealthSaveResult> {
    const current = await this.load();
    if (current.outcome !== 'ok') {
      return refused('unreadable');
    }
    if (current.state.revision !== expectedRevision) {
      return refused('stale');
    }
    const bytes = encodeNext(expectedRevision + 1, next);
    if (bytes === null) {
      return refused('invalid');
    }
    // The marker comes first: a crash before it leaves no store file, and a crash after it leaves a
    // marker without a store, which reads as unreadable and never as an empty store.
    await this.markSeen();
    try {
      await writeBytesAtomically(this.filePath, bytes);
    } catch (error: unknown) {
      await this.unmarkSeenWithoutStoreFile();
      throw error;
    }
    return { outcome: 'saved' };
  }
}
