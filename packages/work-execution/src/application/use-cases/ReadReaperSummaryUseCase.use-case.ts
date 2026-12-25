/**
 * ReadReaperSummaryUseCase: counts taken from the stored open reaper findings
 * and the run journal. The request is snapshotted before any field is read and
 * each store answer and item is screened with the injected Proxy detector, so
 * no getter or Proxy trap runs. Only a plain native promise is unwrapped,
 * through the intrinsic `then`. A store that fails, answers with something
 * malformed or oversized, or cannot list by prefix is reported unreadable with
 * a fixed code and never as zero counts.
 */

import { parseIsoInstantMs, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import { LANE_RUN_JOURNAL_ENTRY_KINDS, LANE_RUN_JOURNAL_OUTCOMES } from '../../domain/lane-run-journal.js';
import { parseLaneRunKey, REAPER_FINDING_KINDS } from '../../domain/lane-run-keys.js';
import { readBoundedDenseArray, readDataProperty, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { REAPER_FINDING_SCHEMA_VERSION } from '../../domain/reaper-findings.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { ReaperFindingRepositoryPort } from '../ports/out/ReaperFindingRepositoryPort.out-port.js';
import type {
  ReadReaperSummaryPort,
  ReadReaperSummaryRequest,
  ReadReaperSummaryResult,
  ReadReaperSummaryStoreReason,
} from '../ports/in/ReadReaperSummaryPort.in-port.js';

const MAX_FINDINGS = 1000;
const MAX_WINDOW_ENTRIES = 50_000;
const MAX_JOURNAL_ENTRIES = 1_000_000;
const REAPER_KEY_PREFIX = 'reaper/';
const WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ReadReaperSummaryDependencies {
  readonly findings: Pick<ReaperFindingRepositoryPort, 'listOpenFindings'>;
  readonly journal: Pick<LaneRunJournalPort, 'listForKeyPrefix'>;
  readonly isProxy: IsProxy;
}

type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ReadReaperSummaryStoreReason };

const UNREADABLE = { ok: false, reason: 'unreadable' } as const;
const MALFORMED = { ok: false, reason: 'malformed' } as const;
const OVERSIZED = { ok: false, reason: 'oversized' } as const;

function isNotProxy(value: unknown, isProxy: IsProxy): boolean {
  try {
    return isProxy(value) === false;
  } catch {
    return false;
  }
}

/** True when the intrinsic `then` can take the value without running any accessor. */
function isPlainPromise(value: unknown, isProxy: IsProxy): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const read = readDataProperty(value, 'constructor', isProxy);
  return read.ok && read.value === Promise;
}

/** Settles through the intrinsic `then`, so no `then` property is ever read. */
function settle(pending: Promise<unknown>): Promise<Read<unknown>> {
  return new Promise<Read<unknown>>((resolve) => {
    void Promise.prototype.then.call(
      pending,
      (value: unknown) => {
        resolve({ ok: true, value });
      },
      () => {
        resolve(UNREADABLE);
      },
    );
  }).catch(() => UNREADABLE);
}

/**
 * A refused store value may be a promise that later rejects, and an unhandled
 * rejection ends the process: attach a handler without awaiting. Arrays are
 * never promises and stay untouched, because they are still decoded.
 */
function ignoreRefusedRejection(value: unknown, isProxy: IsProxy): void {
  if (isNotProxy(value, isProxy)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return;
    }
    if (!Reflect.defineProperty(value, 'constructor', { value: Promise, configurable: true })) {
      return;
    }
  }
  void settle(value as Promise<unknown>);
}

/** Calls a store once and screens what it returns before anything reads it. */
async function readStore(call: () => unknown, isProxy: IsProxy): Promise<Read<unknown>> {
  let pending: unknown;
  try {
    pending = call();
  } catch {
    return UNREADABLE;
  }
  if (!isNotProxy(pending, isProxy)) {
    ignoreRefusedRejection(pending, isProxy);
    return MALFORMED;
  }
  if (isPlainPromise(pending, isProxy)) {
    return await settle(pending);
  }
  ignoreRefusedRejection(pending, isProxy);
  return { ok: true, value: pending };
}

/** A copy of a plain data record; null for anything else, a Proxy included. */
function plainRecord(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  if (!isNotProxy(value, isProxy)) {
    return null;
  }
  try {
    const record = snapshotPlainDataRecord(value);
    if (record === null || Object.hasOwn(record, 'constructor') || Object.hasOwn(record, 'prototype')) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

function isOversized(value: unknown, cap: number): boolean {
  try {
    return Array.isArray(value) && value.length > cap;
  } catch {
    return false;
  }
}

/** The records of a store answer that is a dense array of at most `cap` plain records. */
function records(answer: unknown, cap: number, isProxy: IsProxy): Read<readonly Record<string, unknown>[]> {
  if (!isNotProxy(answer, isProxy)) {
    return MALFORMED;
  }
  if (isOversized(answer, cap)) {
    return OVERSIZED;
  }
  const bounded = readBoundedDenseArray(answer, cap);
  if (bounded === null) {
    return MALFORMED;
  }
  const out: Record<string, unknown>[] = [];
  for (const item of bounded.array) {
    const record = plainRecord(item, isProxy);
    if (record === null) {
      return MALFORMED;
    }
    out.push(record);
  }
  return { ok: true, value: out };
}

type OpenCounts = Pick<Extract<ReadReaperSummaryResult, { store: 'readable' }>['summary'],
  'openMergedWorktreeCount' | 'openDiskPressureCount'>;

function countOpen(found: readonly Record<string, unknown>[], isProxy: IsProxy): Read<OpenCounts> {
  let openMergedWorktreeCount = 0;
  let openDiskPressureCount = 0;
  for (const record of found) {
    const finding = plainRecord(record['finding'], isProxy);
    const kind = finding?.['kind'];
    if (
      record['state'] !== 'open' ||
      finding?.['schemaVersion'] !== REAPER_FINDING_SCHEMA_VERSION ||
      !(REAPER_FINDING_KINDS as readonly unknown[]).includes(kind)
    ) {
      return MALFORMED;
    }
    openMergedWorktreeCount += kind === 'merged-worktree' ? 1 : 0;
    openDiskPressureCount += kind === 'disk-pressure' ? 1 : 0;
  }
  return { ok: true, value: { openMergedWorktreeCount, openDiskPressureCount } };
}

/** A journal entry inside the window, with its time already read. */
interface TimedRecord {
  readonly record: Record<string, unknown>;
  readonly recordedAtMs: number;
}

/** What a result entry says about the removal under its key. */
type Removal = 'removed' | 'unresolved' | 'none';

interface JournalEntry {
  readonly key: string;
  readonly findingKind: string;
  /** Null for an entry that is no result. */
  readonly removal: Removal | null;
}

/** `reconciled` without a reason is a removal that was found done afterwards. */
function removalOf(outcome: unknown, reasonCode: string | null): Removal {
  if (outcome === 'ambiguous') {
    return 'unresolved';
  }
  const found = outcome === 'reconciled' && reasonCode === null;
  return outcome === 'completed' || found ? 'removed' : 'none';
}

function decodeEntry(record: Record<string, unknown>): JournalEntry | null {
  const { kind, key, outcome, reasonCode } = record;
  const parsed = parseLaneRunKey(key);
  if (parsed?.kind !== 'reaper' || (reasonCode !== null && typeof reasonCode !== 'string')) {
    return null;
  }
  if (!(LANE_RUN_JOURNAL_ENTRY_KINDS as readonly unknown[]).includes(kind)) {
    return null;
  }
  if (kind === 'result' && !(LANE_RUN_JOURNAL_OUTCOMES as readonly unknown[]).includes(outcome)) {
    return null;
  }
  return {
    key: key as string,
    findingKind: parsed.findingKind,
    removal: kind === 'result' ? removalOf(outcome, reasonCode) : null,
  };
}

/**
 * The entries of a journal answer whose time lies inside the window. Every
 * entry is copied and its time read; nothing else of an older one is kept.
 */
function windowRecords(answer: unknown, nowMs: number, isProxy: IsProxy): Read<readonly TimedRecord[]> {
  if (!isNotProxy(answer, isProxy)) {
    return MALFORMED;
  }
  if (isOversized(answer, MAX_JOURNAL_ENTRIES)) {
    return OVERSIZED;
  }
  const bounded = readBoundedDenseArray(answer, MAX_JOURNAL_ENTRIES);
  if (bounded === null) {
    return MALFORMED;
  }
  const inside: TimedRecord[] = [];
  for (const item of bounded.array) {
    const record = plainRecord(item, isProxy);
    const recordedAtMs = record === null ? null : parseIsoInstantMs(record['recordedAtIso']);
    if (record === null || recordedAtMs === null) {
      return MALFORMED;
    }
    if (recordedAtMs < nowMs - WINDOW_MS || recordedAtMs > nowMs) {
      continue;
    }
    if (inside.length === MAX_WINDOW_ENTRIES) {
      return OVERSIZED;
    }
    inside.push({ record, recordedAtMs });
  }
  return { ok: true, value: inside };
}

type RemovedCounts = Extract<ReadReaperSummaryResult, { store: 'readable' }>['summary']['removed24h'];

/** Each merged-worktree key counts once, by its newest result; at the same time the later entry. */
function countRemovals(entries: readonly TimedRecord[]): Read<RemovedCounts> {
  const newest = new Map<string, { readonly removal: Removal; readonly recordedAtMs: number }>();
  for (const { record, recordedAtMs } of entries) {
    const entry = decodeEntry(record);
    if (entry === null) {
      return MALFORMED;
    }
    const { key, findingKind, removal } = entry;
    if (removal === null || findingKind !== 'merged-worktree') {
      continue;
    }
    const held = newest.get(key);
    if (held === undefined || recordedAtMs >= held.recordedAtMs) {
      newest.set(key, { removal, recordedAtMs });
    }
  }
  const results = [...newest.values()];
  return {
    ok: true,
    value: {
      count: results.filter((result) => result.removal === 'removed').length,
      unresolvedCount: results.filter((result) => result.removal === 'unresolved').length,
    },
  };
}

async function readOpenCounts(deps: ReadReaperSummaryDependencies): Promise<Read<OpenCounts>> {
  const answer = await readStore(() => deps.findings.listOpenFindings(), deps.isProxy);
  if (!answer.ok) {
    return answer;
  }
  const found = records(answer.value, MAX_FINDINGS, deps.isProxy);
  return found.ok ? countOpen(found.value, deps.isProxy) : found;
}

async function readRemovals(deps: ReadReaperSummaryDependencies, nowMs: number): Promise<Read<RemovedCounts>> {
  const { journal } = deps;
  if (typeof journal.listForKeyPrefix !== 'function') {
    return UNREADABLE;
  }
  const answer = await readStore(() => journal.listForKeyPrefix?.(REAPER_KEY_PREFIX), deps.isProxy);
  if (!answer.ok) {
    return answer;
  }
  const entries = windowRecords(answer.value, nowMs, deps.isProxy);
  return entries.ok ? countRemovals(entries.value) : entries;
}

function unreadable(reason: ReadReaperSummaryStoreReason): ReadReaperSummaryResult {
  return { outcome: 'read', store: 'unreadable', summary: null, reason };
}

type ParsedRequest =
  | { readonly ok: true; readonly nowMs: number }
  | { readonly ok: false; readonly reason: 'invalid-request' | 'invalid-time' };

function parseRequest(input: unknown, isProxy: IsProxy): ParsedRequest {
  const snapshot = snapshotPlainData(input, isProxy);
  const value = snapshot.ok ? snapshot.value : null;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (Object.keys(value).some((key) => key !== 'nowIso')) {
    return { ok: false, reason: 'invalid-request' };
  }
  const nowMs = parseIsoInstantMs((value as Record<string, unknown>)['nowIso']);
  return nowMs === null ? { ok: false, reason: 'invalid-time' } : { ok: true, nowMs };
}

export class ReadReaperSummaryUseCase implements ReadReaperSummaryPort {
  constructor(private readonly deps?: ReadReaperSummaryDependencies) {}

  async execute(input?: unknown): Promise<ReadReaperSummaryResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReadReaperSummaryUseCase');
    }
    const parsed = parseRequest(input, this.deps.isProxy);
    if (!parsed.ok) {
      return { outcome: 'rejected', reason: parsed.reason };
    }
    const open = await readOpenCounts(this.deps);
    if (!open.ok) {
      return unreadable(open.reason);
    }
    const removals = await readRemovals(this.deps, parsed.nowMs);
    if (!removals.ok) {
      return unreadable(removals.reason);
    }
    return {
      outcome: 'read',
      store: 'readable',
      summary: { ...open.value, removed24h: removals.value },
    };
  }

  async readReaperSummary(request: ReadReaperSummaryRequest): Promise<ReadReaperSummaryResult> {
    return await this.execute(request);
  }
}
