/**
 * Every `conductor run --live` pass outcome, ok or failed (F281c1): a bounded
 * ring at `<stateDir>/conductor-pass-outcomes.json`, oldest first, newest last,
 * capped at `CONDUCTOR_PASS_OUTCOMES_RING_LENGTH`. `append` answers a value and
 * never throws, so a failed record never reaches the conductor loop. `list`
 * never writes, locks, quarantines, copies, chmods or prunes.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import { EVIDENCE_AND_ACCEPTANCE_STATE_FILES } from '@fleet/evidence-and-acceptance';
import { BRIEF_KNOWLEDGE_STATE_FILES } from '@fleet/brief-knowledge';
import { OPERATOR_COORDINATION_STATE_FILES } from '@fleet/operator-coordination';
import {
  isCalendarDateTime,
  readBoundedDenseArray,
  snapshotPlainDataRecord,
  WORK_EXECUTION_STATE_FILES,
} from '@fleet/work-execution';

import { withFileLock, writeJsonAtomically } from './file-store.js';

export const CONDUCTOR_PASS_OUTCOMES_RING_LENGTH = 64;
export const MAX_PASS_OUTCOMES_BYTES = 65_536;

const DEFAULT_FILE_NAME = 'conductor-pass-outcomes.json';
const SCHEMA_VERSION = 1;
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const PASS_ID = /^[A-Za-z0-9-]{1,64}$/;
const REASON_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** Every store file name the four state-file registries own, path-shaped names included. */
const REGISTRY_STORE_FILE_NAMES = [
  ...WORK_EXECUTION_STATE_FILES,
  ...EVIDENCE_AND_ACCEPTANCE_STATE_FILES,
  ...BRIEF_KNOWLEDGE_STATE_FILES,
  ...OPERATOR_COORDINATION_STATE_FILES,
].map((descriptor) => descriptor.basename);
/**
 * Store files written at the state-directory root that no registry owns. A
 * `fileName` may never collide with one of these either; the registries cover
 * the rest, so the denylist is every existing store file name, not a subset.
 */
const UNREGISTERED_STORE_FILE_NAMES = [
  'accepted-receipts.json',
  'authorization-coordinates.json',
  'conductor-pass-metrics.prom',
  'credit-floor-unusable.json',
  'cutover-journal.json',
  'cutover-retirement-ledger.json',
  'relaunch-plans.json',
  'reaper-pass.json',
  'shadow-intake-journal.json',
  'shadow-park-journal.json',
  'worktree-gc-state.json',
];
const COLLIDING_FILE_NAMES = new Set<string>([...REGISTRY_STORE_FILE_NAMES, ...UNREGISTERED_STORE_FILE_NAMES]);

export type ConductorPassOutcome = 'ok' | 'failed';

export interface ConductorPassOutcomeInput {
  readonly passId: string;
  readonly atIso: string;
  readonly outcome: ConductorPassOutcome;
  readonly reasonCode: string;
}

export interface ConductorPassOutcomeRecord extends ConductorPassOutcomeInput {
  readonly schemaVersion: typeof SCHEMA_VERSION;
}

export interface ConductorPassOutcomeStoreOptions {
  readonly stateDir?: string;
  readonly fileName?: string;
  readonly readOnly?: boolean;
  readonly lockTimeoutMs?: number;
}

export type ConductorPassOutcomeAppendResult =
  | { readonly outcome: 'recorded'; readonly passId: string }
  | {
      readonly outcome: 'not-recorded';
      readonly reason: 'read-only' | 'invalid-outcome' | 'store-unreadable' | 'unknown-schema-version' | 'write-failed';
    };

export type ConductorPassOutcomeListResult =
  | { readonly outcome: 'listed'; readonly outcomes: ConductorPassOutcomeRecord[] }
  | { readonly outcome: 'unreadable'; readonly reason: 'store-unreadable' | 'unknown-schema-version' };

type RingRead =
  | { readonly ok: true; readonly records: ConductorPassOutcomeRecord[] }
  | { readonly ok: false; readonly reason: 'store-unreadable' | 'unknown-schema-version' };

type RecordRead =
  | { readonly ok: true; readonly record: ConductorPassOutcomeRecord }
  | { readonly ok: false; readonly reason: 'store-unreadable' | 'unknown-schema-version' };

/** Only a fixed reason token is ever recorded; anything else becomes `pass-refused`. */
export function sanitizeOutcomeReasonCode(raw: unknown): string {
  return typeof raw === 'string' && REASON_CODE.test(raw) ? raw : 'pass-refused';
}

function isZonedIso(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ZONED_ISO.test(value) &&
    isCalendarDateTime(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function validOutcomeFields(source: Record<string, unknown>): ConductorPassOutcomeInput | null {
  const { passId, atIso, outcome, reasonCode } = source;
  if (typeof passId !== 'string' || !PASS_ID.test(passId)) {
    return null;
  }
  if (!isZonedIso(atIso)) {
    return null;
  }
  if (outcome !== 'ok' && outcome !== 'failed') {
    return null;
  }
  if (typeof reasonCode !== 'string' || !REASON_CODE.test(reasonCode)) {
    return null;
  }
  return { passId, atIso, outcome, reasonCode };
}

/**
 * One stored record. A Proxy, a non-plain object, or any getter is refused
 * before a field is read, so no getter runs on untrusted input.
 */
function readPassOutcomeRecord(item: unknown): RecordRead {
  if (types.isProxy(item)) {
    return { ok: false, reason: 'store-unreadable' };
  }
  const snapshot = snapshotPlainDataRecord(item);
  if (snapshot === null) {
    return { ok: false, reason: 'store-unreadable' };
  }
  // A record carrying its own `constructor` or `prototype` key is not one this store wrote.
  if (Object.hasOwn(snapshot, 'constructor') || Object.hasOwn(snapshot, 'prototype')) {
    return { ok: false, reason: 'store-unreadable' };
  }
  if (snapshot.schemaVersion !== undefined && snapshot.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, reason: 'unknown-schema-version' };
  }
  const fields = validOutcomeFields(snapshot);
  if (snapshot.schemaVersion !== SCHEMA_VERSION || fields === null) {
    return { ok: false, reason: 'store-unreadable' };
  }
  return { ok: true, record: { schemaVersion: SCHEMA_VERSION, ...fields } };
}

/** The parsed ring file: every record readable, or why the ring must not be touched. */
export function readPassOutcomeRing(parsed: unknown): RingRead {
  if (types.isProxy(parsed)) {
    return { ok: false, reason: 'store-unreadable' };
  }
  const dense = readBoundedDenseArray(parsed, CONDUCTOR_PASS_OUTCOMES_RING_LENGTH);
  if (dense === null) {
    return { ok: false, reason: 'store-unreadable' };
  }
  const records: ConductorPassOutcomeRecord[] = [];
  for (const item of dense.array) {
    const read = readPassOutcomeRecord(item);
    if (!read.ok) {
      return read;
    }
    records.push(read.record);
  }
  return { ok: true, records };
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT';
}

/** ENOENT is an empty ring; an oversized, non-file or unreadable target is refused before any parse. */
async function readRing(target: string): Promise<RingRead> {
  let size: number;
  let isFile: boolean;
  try {
    const stat = await fs.stat(target);
    size = stat.size;
    isFile = stat.isFile();
  } catch (error: unknown) {
    return isNotFound(error) ? { ok: true, records: [] } : { ok: false, reason: 'store-unreadable' };
  }
  if (!isFile || size > MAX_PASS_OUTCOMES_BYTES) {
    return { ok: false, reason: 'store-unreadable' };
  }
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(target);
  } catch {
    return { ok: false, reason: 'store-unreadable' };
  }
  if (buffer.length > MAX_PASS_OUTCOMES_BYTES) {
    return { ok: false, reason: 'store-unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    return { ok: false, reason: 'store-unreadable' };
  }
  return readPassOutcomeRing(parsed);
}

export class ConductorPassOutcomeStore {
  private readonly inMemoryRing: ConductorPassOutcomeRecord[] = [];

  constructor(private readonly options: ConductorPassOutcomeStoreOptions = {}) {
    const { fileName } = options;
    if (
      fileName !== undefined &&
      (!SAFE_FILE_NAME.test(fileName) ||
        fileName === '.' ||
        fileName === '..' ||
        COLLIDING_FILE_NAMES.has(fileName))
    ) {
      throw new Error('ConductorPassOutcomeStore refuses an unsafe or colliding state file name');
    }
  }

  async list(): Promise<ConductorPassOutcomeListResult> {
    const target = this.statePath;
    if (target === null) {
      return { outcome: 'listed', outcomes: this.inMemoryRing.map((record) => ({ ...record })) };
    }
    const ring = await readRing(target);
    return ring.ok
      ? { outcome: 'listed', outcomes: ring.records }
      : { outcome: 'unreadable', reason: ring.reason };
  }

  async append(input: ConductorPassOutcomeInput): Promise<ConductorPassOutcomeAppendResult> {
    if (this.options.readOnly === true) {
      return { outcome: 'not-recorded', reason: 'read-only' };
    }
    // The input is untrusted: it is snapshotted through its own property
    // descriptors before any field is read, so no getter or Proxy trap ever
    // runs and no value can be supplied through one.
    if (types.isProxy(input)) {
      return { outcome: 'not-recorded', reason: 'invalid-outcome' };
    }
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(input);
    } catch {
      snapshot = null;
    }
    if (snapshot === null) {
      return { outcome: 'not-recorded', reason: 'invalid-outcome' };
    }
    const fields = validOutcomeFields(snapshot);
    if (fields === null) {
      return { outcome: 'not-recorded', reason: 'invalid-outcome' };
    }
    const record: ConductorPassOutcomeRecord = { schemaVersion: SCHEMA_VERSION, ...fields };
    const target = this.statePath;
    if (target === null) {
      this.inMemoryRing.push(record);
      this.inMemoryRing.splice(0, Math.max(0, this.inMemoryRing.length - CONDUCTOR_PASS_OUTCOMES_RING_LENGTH));
      return { outcome: 'recorded', passId: record.passId };
    }
    try {
      const locked = await withFileLock<ConductorPassOutcomeAppendResult>(
        `${target}.lock`,
        async () => {
          const ring = await readRing(target);
          if (!ring.ok) {
            return { outcome: 'not-recorded', reason: ring.reason };
          }
          await writeJsonAtomically(
            target,
            [...ring.records, record].slice(-CONDUCTOR_PASS_OUTCOMES_RING_LENGTH),
          );
          return { outcome: 'recorded', passId: record.passId };
        },
        { timeoutMs: this.options.lockTimeoutMs ?? 2000 },
      );
      return locked;
    } catch {
      return { outcome: 'not-recorded', reason: 'write-failed' };
    }
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    return join(stateDir, fileName ?? DEFAULT_FILE_NAME);
  }
}

/** The one place a store for the state directory is built. */
export function passOutcomeStoreOf(stateDir: string | undefined): ConductorPassOutcomeStore {
  return new ConductorPassOutcomeStore({ stateDir });
}
