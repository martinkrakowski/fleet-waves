/**
 * WaitingStartStoreAdapter implements WaitingStartStorePort in the state
 * directory: the records in `waiting-starts.json` and one payload per record in
 * `waiting-starts/<workOrderId>.<payload sha256>.request.json`, so a payload
 * file never takes different bytes. Every write runs under one file lock and is
 * atomic; reads are bounded before parsing. A list that cannot be
 * read is `unreadable`: it is never quarantined, emptied or overwritten.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  WaitingStartListResult,
  WaitingStartPayloadResult,
  WaitingStartRecord,
  WaitingStartReleaseResult,
  WaitingStartRemoveResult,
  WaitingStartStorePort,
  WaitingStartUpdateResult,
} from '../../application/ports/out/WaitingStartStorePort.out-port.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  inspectRecordListBytes,
  readBoundedStoreBytes,
  withFileLock,
  writeBytesAtomically,
  writeJsonAtomically,
} from './file-store.js';

const LIST_FILE = 'waiting-starts.json';
const PAYLOAD_DIR = 'waiting-starts';
const MAX_RECORDS = 500;
const MAX_PAYLOAD_BYTES = 384 * 1024;
const MAX_TEXT_LENGTH = 256;
const MAX_PAYLOAD_READS = 3;
/** The names `payloadName` makes; nothing else in the payload folder is ever deleted. */
const PAYLOAD_NAME = /^[A-Za-z0-9._-]{1,128}\.[0-9a-f]{64}\.request\.json$/;

const WORK_ORDER_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ATTEMPT_ID = /^attempt-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

type FieldCheck = (value: unknown) => boolean;

const isText: FieldCheck = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT_LENGTH;
const isOptionalText: FieldCheck = (value) => value === null || isText(value);
const matches = (pattern: RegExp): FieldCheck => (value) => typeof value === 'string' && pattern.test(value);
const isWorkOrderId: FieldCheck = (value) => matches(WORK_ORDER_ID)(value) && value !== '.' && value !== '..';

/** The exact keys of a stored record, each with its check. */
const RECORD_FIELDS: Readonly<Record<keyof WaitingStartRecord, FieldCheck>> = {
  workOrderId: isWorkOrderId,
  projectId: isText,
  tier: (value) => value === 1 || value === 2,
  runId: matches(LANE_RUN_ID_PATTERN),
  attemptId: matches(ATTEMPT_ID),
  holdCode: isOptionalText,
  releasedAtIso: (value) => isText(value) && Number.isFinite(Date.parse(value as string)),
  payloadSha256: matches(SHA256_HEX),
  status: (value) => value === 'waiting' || value === 'dropped',
  lastCode: isOptionalText,
  lastCheckedAtIso: isOptionalText,
  startCalledAtIso: isOptionalText,
  settledAtIso: isOptionalText,
  noticedAtIso: isOptionalText,
};

/** A record read from untrusted data; `undefined` unless it has exactly the record keys, each valid. */
function parseRecord(raw: unknown): WaitingStartRecord | undefined {
  const snapshot = snapshotPlainDataRecord(raw);
  if (snapshot === null) return undefined;
  const fields = Object.entries(RECORD_FIELDS);
  if (Object.keys(snapshot).length !== fields.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, check] of fields) {
    if (!(key in snapshot) || !check(snapshot[key])) return undefined;
    out[key] = snapshot[key];
  }
  return out as unknown as WaitingStartRecord;
}

/** A record as a caller may release it: waiting, with no start, settlement or notice yet. */
function parseReleaseRecord(raw: unknown): WaitingStartRecord | undefined {
  const record = parseRecord(raw);
  const fresh =
    record?.status === 'waiting' &&
    record.startCalledAtIso === null &&
    record.settledAtIso === null &&
    record.noticedAtIso === null;
  return fresh ? record : undefined;
}

type ParsedPayload = { readonly ok: true; readonly payload: unknown } | { readonly ok: false };

/** JSON with no reserved key at any depth. */
function parsePayload(text: string): ParsedPayload {
  let reserved = false;
  try {
    const payload: unknown = JSON.parse(text, (key, value: unknown) => {
      reserved = reserved || RESERVED_KEYS.has(key);
      return value;
    });
    return reserved ? { ok: false } : { ok: true, payload };
  } catch {
    return { ok: false };
  }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

type Records = readonly WaitingStartRecord[];

/** Only called with a checked record, so both parts are safe in a file name. */
const payloadName = (record: WaitingStartRecord): string =>
  `${record.workOrderId}.${record.payloadSha256}.request.json`;

/** What one locked change answers, and what it writes: nothing unless `next` is set. */
interface Change<T> {
  readonly result: T;
  readonly next?: Records;
  readonly payload?: { readonly record: WaitingStartRecord; readonly bytes: Buffer };
}

/** The index of the settled dropped record released first, or -1. */
function oldestSettledDrop(records: Records): number {
  let found = -1;
  let oldest = Number.POSITIVE_INFINITY;
  for (const [index, record] of records.entries()) {
    if (record.status !== 'dropped' || record.settledAtIso === null) continue;
    const released = Date.parse(record.releasedAtIso);
    if (released < oldest) {
      oldest = released;
      found = index;
    }
  }
  return found;
}

function addRecord(records: Records, record: WaitingStartRecord, bytes: Buffer): Change<WaitingStartReleaseResult> {
  const write = {
    result: { outcome: 'released', record } as const,
    payload: { record, bytes },
  };
  if (records.length < MAX_RECORDS) return { ...write, next: [...records, record] };
  const pruned = oldestSettledDrop(records);
  if (pruned < 0) return { result: { outcome: 'store-full' } };
  return { ...write, next: [...records.filter((_, index) => index !== pruned), record] };
}

/** A release over a waiting record: the stored ids always stay. */
function waitingReleaseChange(
  records: Records,
  current: WaitingStartRecord,
  record: WaitingStartRecord,
): Change<WaitingStartReleaseResult> {
  const differs =
    current.projectId !== record.projectId ||
    current.payloadSha256 !== record.payloadSha256 ||
    current.tier !== record.tier;
  if (differs) {
    return { result: { outcome: 'conflict' } };
  }
  if (current.holdCode === record.holdCode) return { result: { outcome: 'unchanged', record: current } };
  if (record.holdCode !== null) return { result: { outcome: 'conflict' } };
  const cleared: WaitingStartRecord = { ...current, holdCode: null };
  return {
    result: { outcome: 'hold-cleared', record: cleared },
    next: records.map((candidate) => (candidate === current ? cleared : candidate)),
  };
}

function releaseChange(records: Records, record: WaitingStartRecord, bytes: Buffer): Change<WaitingStartReleaseResult> {
  const current = records.find((candidate) => candidate.workOrderId === record.workOrderId);
  if (current === undefined) return addRecord(records, record, bytes);
  if (current.status === 'waiting') return waitingReleaseChange(records, current, record);
  if (current.settledAtIso === null) return { result: { outcome: 'drop-pending' } };
  return {
    result: { outcome: 'replaced', record },
    next: records.map((candidate) => (candidate === current ? record : candidate)),
    payload: { record, bytes },
  };
}

/** What an update does to a record: the changed record, `null` for no change, or a refusal. */
type Update = (record: WaitingStartRecord) => WaitingStartRecord | null | 'not-waiting' | 'held' | 'not-dropped';

function updateChange(
  records: Records,
  workOrderId: string,
  runId: string,
  update: Update,
): Change<WaitingStartUpdateResult> {
  const current = records.find((candidate) => candidate.workOrderId === workOrderId);
  if (current === undefined) return { result: { outcome: 'not-found' } };
  if (current.runId !== runId) return { result: { outcome: 'run-mismatch' } };
  const changed = update(current);
  if (changed === null) return { result: { outcome: 'unchanged', record: current } };
  if (typeof changed === 'string') return { result: { outcome: changed } };
  return {
    result: { outcome: 'updated', record: changed },
    next: records.map((candidate) => (candidate === current ? changed : candidate)),
  };
}

export interface WaitingStartStoreAdapterOptions {
  /** The state directory; must be non-blank. */
  readonly stateDir: string;
}

export class WaitingStartStoreAdapter implements WaitingStartStorePort {
  private readonly listPath: string;
  private readonly payloadDir: string;

  constructor(options: WaitingStartStoreAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('WaitingStartStoreAdapter requires a non-blank stateDir string');
    }
    this.listPath = path.join(options.stateDir, LIST_FILE);
    this.payloadDir = path.join(options.stateDir, PAYLOAD_DIR);
  }

  async list(): Promise<WaitingStartListResult> {
    const records = await this.readRecords();
    return records === null ? { outcome: 'unreadable' } : { outcome: 'ok', records };
  }

  async release(input: WaitingStartRecord, payloadText: string): Promise<WaitingStartReleaseResult> {
    const record = parseReleaseRecord(input);
    if (record === undefined) return { outcome: 'invalid-record' };
    if (typeof payloadText !== 'string') return { outcome: 'invalid-payload' };
    if (Buffer.byteLength(payloadText, 'utf8') > MAX_PAYLOAD_BYTES) return { outcome: 'payload-too-large' };
    const bytes = Buffer.from(payloadText, 'utf8');
    if (sha256(bytes) !== record.payloadSha256) return { outcome: 'payload-mismatch' };
    if (!parsePayload(payloadText).ok) return { outcome: 'invalid-payload' };
    return this.change((records) => releaseChange(records, record, bytes));
  }

  async readPayload(workOrderId: string): Promise<WaitingStartPayloadResult> {
    // No lock: a release or removal may delete the file between the two reads, so a missing one is looked up again.
    let result = await this.readPayloadOnce(workOrderId);
    for (let reads = 1; reads < MAX_PAYLOAD_READS && result.outcome === 'payload-missing'; reads += 1) {
      result = await this.readPayloadOnce(workOrderId);
    }
    return result;
  }

  private async readPayloadOnce(workOrderId: string): Promise<WaitingStartPayloadResult> {
    const records = await this.readRecords();
    if (records === null) return { outcome: 'unreadable' };
    const record = records.find((candidate) => candidate.workOrderId === workOrderId);
    if (record === undefined) return { outcome: 'not-found' };
    try {
      const read = await readBoundedStoreBytes(this.payloadPath(record), MAX_PAYLOAD_BYTES);
      if (read.status === 'missing') return { outcome: 'payload-missing' };
      if (read.status === 'too-large') return { outcome: 'payload-too-large' };
      if (read.status !== 'ok') return { outcome: 'unreadable' };
      if (sha256(read.bytes) !== record.payloadSha256) return { outcome: 'payload-mismatch' };
      const parsed = parsePayload(read.bytes.toString('utf8'));
      return parsed.ok ? { outcome: 'ok', payload: parsed.payload } : { outcome: 'invalid-payload' };
    } catch {
      return { outcome: 'unavailable' };
    }
  }

  async note(workOrderId: string, runId: string, lastCode: string, atIso: string): Promise<WaitingStartUpdateResult> {
    if (!isText(lastCode) || !isText(atIso)) return { outcome: 'invalid-input' };
    return this.update(workOrderId, runId, (record) =>
      record.status === 'waiting' ? { ...record, lastCode, lastCheckedAtIso: atIso } : 'not-waiting',
    );
  }

  async markStartCalled(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult> {
    if (!isText(atIso)) return { outcome: 'invalid-input' };
    return this.update(workOrderId, runId, (record) => {
      if (record.status !== 'waiting') return 'not-waiting';
      if (record.holdCode !== null) return 'held';
      return record.startCalledAtIso === null ? { ...record, startCalledAtIso: atIso } : null;
    });
  }

  async drop(workOrderId: string, runId: string, code: string, atIso: string): Promise<WaitingStartUpdateResult> {
    if (!isText(code) || !isText(atIso)) return { outcome: 'invalid-input' };
    return this.update(workOrderId, runId, (record) => {
      if (record.status === 'dropped') return null;
      const settledAtIso = record.startCalledAtIso === null ? atIso : null;
      return { ...record, status: 'dropped', lastCode: code, settledAtIso };
    });
  }

  async settle(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult> {
    return this.stampDropped(workOrderId, runId, 'settledAtIso', atIso);
  }

  async markNoticed(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult> {
    return this.stampDropped(workOrderId, runId, 'noticedAtIso', atIso);
  }

  async remove(workOrderId: string, runId: string): Promise<WaitingStartRemoveResult> {
    return this.change<WaitingStartRemoveResult>((records) => {
      const current = records.find((record) => record.workOrderId === workOrderId);
      if (current === undefined) return { result: { outcome: 'not-found' } };
      if (current.runId !== runId) return { result: { outcome: 'run-mismatch' } };
      const next = records.filter((record) => record !== current);
      const result = { outcome: 'removed', status: current.status, reason: current.lastCode } as const;
      return { result, next };
    });
  }

  private async stampDropped(
    workOrderId: string,
    runId: string,
    field: 'settledAtIso' | 'noticedAtIso',
    atIso: string,
  ): Promise<WaitingStartUpdateResult> {
    if (!isText(atIso)) return { outcome: 'invalid-input' };
    return this.update(workOrderId, runId, (record) => {
      if (record.status !== 'dropped') return 'not-dropped';
      return record[field] === null ? { ...record, [field]: atIso } : null;
    });
  }

  private update(workOrderId: string, runId: string, update: Update): Promise<WaitingStartUpdateResult> {
    return this.change((records) => updateChange(records, workOrderId, runId, update));
  }

  private payloadPath(record: WaitingStartRecord): string {
    return path.join(this.payloadDir, payloadName(record));
  }

  /**
   * Deletes the payload files no record refers to. Best effort, never throwing:
   * the list is already committed, and what stays is retried at the next write.
   */
  private async sweepPayloads(records: Records): Promise<void> {
    const kept = new Set(records.map(payloadName));
    const entries = await fs.readdir(this.payloadDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !PAYLOAD_NAME.test(entry.name) || kept.has(entry.name)) continue;
      await fs.rm(path.join(this.payloadDir, entry.name), { force: true }).catch(() => undefined);
    }
  }

  /** The records of the list; `null` when it cannot be read. Never writes. */
  private async readRecords(): Promise<Records | null> {
    try {
      const read = await readBoundedStoreBytes(this.listPath);
      if (read.status === 'missing') return [];
      if (read.status !== 'ok') return null;
      const inspection = inspectRecordListBytes(read.bytes, parseRecord);
      if (inspection.status !== 'ok' || inspection.records.length > MAX_RECORDS) return null;
      const ids = new Set(inspection.records.map((record) => record.workOrderId));
      return ids.size === inspection.records.length ? inspection.records : null;
    } catch {
      return null;
    }
  }

  /**
   * One change under the lock. A new payload is written before the list names it,
   * and files the list no longer names are deleted only after it is written.
   */
  private async change<T>(
    apply: (records: Records) => Change<T>,
  ): Promise<T | { readonly outcome: 'unreadable' } | { readonly outcome: 'unavailable' }> {
    try {
      return await withFileLock(`${this.listPath}.lock`, async () => {
        const records = await this.readRecords();
        if (records === null) return { outcome: 'unreadable' } as const;
        const change = apply(records);
        if (change.payload !== undefined) {
          await writeBytesAtomically(this.payloadPath(change.payload.record), change.payload.bytes);
        }
        if (change.next !== undefined) {
          await writeJsonAtomically(this.listPath, change.next);
          await this.sweepPayloads(change.next);
        }
        return change.result;
      });
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}
