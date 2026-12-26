/**
 * PT1a (SN2/SN3): the runs the conductor holds for longer than the stall
 * threshold — parked runs via the SN1 park rules, non-parked runs a driver is
 * not adopting via `driver-not-adopting` — derived from the run records and
 * their keyed journals by the SN1 rule set (`detectStalls`), never by a
 * second threshold check. The conductor pass raises one attention item per
 * stalled run, keyed `stall:<runId>`, and `conductor status --stalled` lists
 * the same views. Pure: no I/O and no clock (`nowIso` comes in); ids, codes
 * and counts only, never a finding text or a path. Total: never throws.
 *
 * A Tier 2 pre-merge hold is a legitimate wait only up to
 * `premergeHoldMinutes`. The view reports a hold and nothing more: it never
 * answers, releases or shortens one. An unreadable journal or clock is listed
 * with the state `unknown`.
 *
 * `blockedReservationStallsOf` derives the held capacity reservations no run
 * lists past the same threshold. Its input is read once through
 * `snapshotPlainData`.
 */

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataRefusalReason } from '@fleet/shared';

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { isNonFinalLaneRunOutcome } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import { isCanonicalIso } from './lane-activity-records.js';
import { parkClassOf } from './park-class.js';
import type { LaneRunParkClass } from './park-class.js';
import { DEFAULT_STALL_THRESHOLDS, detectStalls, thresholdOf } from './stall-rules.js';
import type { StallFinding, StallRun } from './stall-rules.js';
import { LANE_RUN_STATES } from './value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** The attention kind every stall item carries. */
export const STALL_ATTENTION_KIND = 'conductor-stall';

/** The stable key of one run's stall item. */
export function stallAttentionKey(runId: string): string {
  return 'stall:' + runId;
}

/** One stalled run: ids, the park class and the park age in whole minutes. */
export interface StalledRunView {
  readonly runId: string;
  /** `stall:<runId>`. */
  readonly key: string;
  readonly workOrderId: string;
  readonly parkClass: LaneRunParkClass;
  readonly ageMinutes: number;
  readonly parkedAtIso: string;
}

/** One non-parked stalled run: ids, the journal state and the idle age in whole minutes. */
export interface IdleStallView {
  readonly runId: string;
  /** `stall:<runId>`. */
  readonly key: string;
  readonly workOrderId: string;
  /** `unknown` when the journal or the clock of a wait cannot be read. */
  readonly state: LaneRunStateValue | 'unknown';
  /** Null when the state is `unknown`: no age can be claimed. */
  readonly ageMinutes: number | null;
  readonly lastAdvancedAtIso: string;
}

/** When the run's current park began: the recorded time of its latest `parked` conduct entry, else null. */
export function parkedAtIsoOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let parkedAt: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state === 'parked') {
      parkedAt = entry.recordedAtIso;
    }
  }
  return parkedAt;
}

/** When the run last advanced: the recorded time of its latest journal entry of any kind, else null. */
export function lastAdvancedAtIsoOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let lastAdvanced: string | null = null;
  for (const entry of entries) {
    if (entry.runId === runId) {
      lastAdvanced = entry.recordedAtIso;
    }
  }
  return lastAdvanced;
}

/** A run journal longer than this reads as unreadable. */
export const STALL_ATTENTION_MAX_JOURNAL_ENTRIES = 2048;

export type IdleWaitReason =
  | 'watching-ci'
  | 'premerge-within-bound'
  | 'merge-enqueue'
  | 'premerge-past-bound'
  | 'premerge-bound-unproven'
  | 'unreadable-run'
  | 'malformed-run-id'
  | 'not-legitimate';

export interface IdleWait {
  readonly legitimate: boolean;
  readonly reason: IdleWaitReason;
}

/** The clock and the limit a pre-merge hold is measured against. */
export interface PremergeHoldBound {
  readonly nowIso: string;
  readonly premergeHoldMinutes?: number;
}

/** What one pass over a run's journal yields. */
interface RunJournalScan {
  readonly state: LaneRunStateValue;
  readonly parkedAtIso: string | null;
  readonly lastAdvancedAtIso: string | null;
  /** The step of the latest intent with no final result. */
  readonly pendingStep: string | null;
}

interface MutableScan {
  state: LaneRunStateValue;
  parkedAtIso: string | null;
  lastAdvancedAtIso: string | null;
  readonly intents: { readonly key: string; readonly step: string }[];
  readonly finalizedKeys: Set<string>;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Folds a conduct entry in; false when its state is not a lane run state. */
function scanConduct(scan: MutableScan, entry: Readonly<Record<string, unknown>>): boolean {
  const state = entry['state'];
  if (state === null || state === undefined) {
    return true;
  }
  if (!LANE_RUN_STATES.includes(state as LaneRunStateValue)) {
    return false;
  }
  scan.state = state as LaneRunStateValue;
  if (state === 'parked') {
    scan.parkedAtIso = textOrNull(entry['recordedAtIso']);
  }
  return true;
}

function scanIntent(scan: MutableScan, key: unknown): void {
  if (typeof key !== 'string') {
    return;
  }
  const parsed = parseLaneRunKey(key);
  if (parsed?.kind === 'premerge' || parsed?.kind === 'merge-enqueue') {
    scan.intents.push({ key, step: parsed.kind });
  } else if (parsed?.kind === 'step') {
    scan.intents.push({ key, step: parsed.step });
  }
}

/** Folds one entry in; false when it cannot be read. */
function scanEntry(scan: MutableScan, raw: unknown, runId: string): boolean {
  const entry = snapshotPlainDataRecord(raw);
  if (entry === null) {
    return false;
  }
  const { kind, key, outcome } = entry;
  if (kind === 'result' && typeof key === 'string' && !isNonFinalLaneRunOutcome(outcome)) {
    scan.finalizedKeys.add(key);
  }
  if (entry['runId'] !== runId) {
    return true;
  }
  scan.lastAdvancedAtIso = textOrNull(entry['recordedAtIso']);
  if (kind === 'intent') {
    scanIntent(scan, key);
  }
  return kind === 'conduct' ? scanConduct(scan, entry) : true;
}

/** The step of the latest collected intent whose key has no final result. */
function pendingStepOf(scan: MutableScan): string | null {
  for (let index = scan.intents.length - 1; index >= 0; index -= 1) {
    const intent = scan.intents[index];
    if (intent !== undefined && !scan.finalizedKeys.has(intent.key)) {
      return intent.step;
    }
  }
  return null;
}

/** One linear pass over the journal; null when it is not a readable list of entries. */
function scanRunJournal(entries: unknown, runId: string): RunJournalScan | null {
  try {
    const list = readBoundedDenseArray(entries, STALL_ATTENTION_MAX_JOURNAL_ENTRIES);
    if (list === null) {
      return null;
    }
    const scan: MutableScan = {
      state: 'ready',
      parkedAtIso: null,
      lastAdvancedAtIso: null,
      intents: [],
      finalizedKeys: new Set(),
    };
    for (const raw of list.array) {
      if (!scanEntry(scan, raw, runId)) {
        return null;
      }
    }
    const { state, parkedAtIso, lastAdvancedAtIso } = scan;
    return { state, parkedAtIso, lastAdvancedAtIso, pendingStep: pendingStepOf(scan) };
  } catch {
    return null;
  }
}

function premergeLimitOf(minutes: unknown): number {
  return thresholdOf(minutes, DEFAULT_STALL_THRESHOLDS.premergeHoldMinutes ?? 120);
}

function waitOf(reason: IdleWaitReason): IdleWait {
  const legitimate = reason === 'watching-ci' || reason === 'premerge-within-bound' || reason === 'merge-enqueue';
  return { legitimate, reason };
}

/** The age of a hold in milliseconds; null when either end of it is unreadable. */
function holdElapsedMs(lastAdvancedAtIso: string | null, nowIso: unknown): number | null {
  if (!isCanonicalIso(nowIso) || !isCanonicalIso(lastAdvancedAtIso)) {
    return null;
  }
  return Date.parse(nowIso) - Date.parse(lastAdvancedAtIso);
}

function premergeWaitOf(scan: RunJournalScan, bound: unknown): IdleWait {
  const read = snapshotPlainDataRecord(bound);
  const elapsedMs = read === null ? null : holdElapsedMs(scan.lastAdvancedAtIso, read['nowIso']);
  if (read === null || elapsedMs === null) {
    return waitOf('premerge-bound-unproven');
  }
  const limitMs = premergeLimitOf(read['premergeHoldMinutes']) * 60_000;
  return waitOf(elapsedMs <= limitMs ? 'premerge-within-bound' : 'premerge-past-bound');
}

function isPremergeHold(tier: unknown, scan: RunJournalScan): boolean {
  if (tier !== 2) {
    return false;
  }
  return scan.state === 'awaiting-premerge' || (scan.state === 'merging' && scan.pendingStep === 'premerge');
}

function judgeWait(tier: unknown, scan: RunJournalScan, bound: unknown): IdleWait {
  if (scan.state === 'watching-ci') {
    return waitOf('watching-ci');
  }
  if (scan.state === 'merging' && scan.pendingStep === 'merge-enqueue') {
    return waitOf('merge-enqueue');
  }
  return isPremergeHold(tier, scan) ? premergeWaitOf(scan, bound) : waitOf('not-legitimate');
}

/**
 * Whether a run's long idle wait is legitimate, and why: the conductor polling
 * the forge (`watching-ci`), a `merging` run sat in the merge train (an open
 * `merge-enqueue` intent), or a Tier 2 run holding for the pre-merge review
 * (`awaiting-premerge`, or `merging` with an open `premerge` intent) for no
 * longer than the bound. The first two have no time limit. Never reads the
 * clock. Never throws.
 */
export function idleWaitOf(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  bound?: PremergeHoldBound,
): IdleWait {
  try {
    const run = snapshotPlainDataRecord(record);
    if (run === null) {
      return waitOf('unreadable-run');
    }
    const runId = run['runId'];
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return waitOf('malformed-run-id');
    }
    const scan = scanRunJournal(entries, runId);
    return scan === null ? waitOf('unreadable-run') : judgeWait(run['tier'], scan, bound);
  } catch {
    return waitOf('unreadable-run');
  }
}

/** `idleWaitOf` as a yes or no. */
export function isLegitimateIdleWait(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  bound?: PremergeHoldBound,
): boolean {
  return idleWaitOf(record, entries, bound).legitimate;
}

/** The oldest-first order: an unknown age first, then larger age, then run id bytewise. */
function compareViews(a: StalledRunView | IdleStallView, b: StalledRunView | IdleStallView): number {
  const ageA = a.ageMinutes ?? Number.MAX_SAFE_INTEGER;
  const ageB = b.ageMinutes ?? Number.MAX_SAFE_INTEGER;
  if (ageA !== ageB) {
    return ageA > ageB ? -1 : 1;
  }
  if (a.runId === b.runId) {
    return 0;
  }
  return a.runId < b.runId ? -1 : 1;
}

/** The shape the stall attention adapter accepts for a work order id. */
const WORK_ORDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REDACTED_WORK_ORDER_ID = 'redacted';
const UNREAD_AT_ISO = '1970-01-01T00:00:00.000Z';

interface StalledRunsInput {
  readonly records: readonly LaneRunRecord[];
  readonly journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly stallAfterMinutes: number;
  readonly nowIso: string;
  readonly premergeHoldMinutes?: number;
}

/** The runs one listing has gathered: those for the SN1 rules, and the views decided here. */
interface Gathered {
  readonly byId: Map<string, LaneRunRecord>;
  readonly stateById: Map<string, LaneRunStateValue>;
  readonly runs: StallRun[];
  readonly views: IdleStallView[];
}

function safeWorkOrderId(value: unknown): string {
  const usable = typeof value === 'string' && WORK_ORDER_ID_PATTERN.test(value) && !containsSecretShape(value);
  return usable ? value : REDACTED_WORK_ORDER_ID;
}

/** What a view names its run by; the work order id is checked before it is used. */
interface RunIds {
  readonly runId: string;
  readonly workOrderId: unknown;
}

function directView(
  run: RunIds,
  state: IdleStallView['state'],
  ageMinutes: number | null,
  lastAdvancedAtIso: string,
): IdleStallView {
  const { runId } = run;
  const workOrderId = safeWorkOrderId(run.workOrderId);
  return { runId, key: stallAttentionKey(runId), workOrderId, state, ageMinutes, lastAdvancedAtIso };
}

/** A wait that cannot be judged: listed as unknown, with no age. */
function unknownView(run: RunIds, input: StalledRunsInput): IdleStallView {
  const atIso = isCanonicalIso(input.nowIso) ? input.nowIso : UNREAD_AT_ISO;
  return directView(run, 'unknown', null, atIso);
}

function gatherParked(gathered: Gathered, record: LaneRunRecord, scan: RunJournalScan): void {
  gathered.byId.set(record.runId, record);
  gathered.runs.push({
    id: record.runId,
    state: 'parked',
    ...(scan.parkedAtIso === null ? {} : { parkedAtIso: scan.parkedAtIso }),
    ...(record.prNumber === null ? {} : { prNumber: record.prNumber }),
    handOwned: false,
  });
}

function gatherIdle(gathered: Gathered, record: LaneRunRecord, scan: RunJournalScan, input: StalledRunsInput): void {
  const { nowIso, premergeHoldMinutes } = input;
  const wait = judgeWait(record.tier, scan, { nowIso, premergeHoldMinutes });
  const { state, lastAdvancedAtIso } = scan;
  if (wait.reason === 'premerge-bound-unproven') {
    gathered.views.push(unknownView(record, input));
    return;
  }
  if (wait.legitimate || !isCanonicalIso(lastAdvancedAtIso)) {
    return;
  }
  if (wait.reason === 'premerge-past-bound') {
    const minutes = Math.floor((Date.parse(nowIso) - Date.parse(lastAdvancedAtIso)) / 60_000);
    gathered.views.push(directView(record, state, minutes, lastAdvancedAtIso));
    return;
  }
  gathered.byId.set(record.runId, record);
  gathered.stateById.set(record.runId, state);
  gathered.runs.push({ id: record.runId, state, lastAdvancedAtIso, handOwned: false });
}

/** A run record and its park, copied once as plain data; null when either cannot be. */
function snapshotRun(record: unknown): LaneRunRecord | null {
  try {
    const run = snapshotPlainDataRecord(record);
    if (run === null) {
      return null;
    }
    if (run['parked'] !== null) {
      const parked = snapshotPlainDataRecord(run['parked']);
      if (parked === null) {
        return null;
      }
      run['parked'] = parked;
    }
    return run as unknown as LaneRunRecord;
  } catch {
    return null;
  }
}

/** One field of a record that could not be copied; undefined when reading it throws. */
function fieldOf(record: unknown, key: 'runId' | 'workOrderId'): unknown {
  try {
    return (record as Readonly<Record<string, unknown>>)[key];
  } catch {
    return undefined;
  }
}

/** Whether the run's latest conduct entry ends it, at any journal length; an unreadable journal does not. */
function hasEnded(entries: unknown, runId: string): boolean {
  try {
    const list = readBoundedDenseArray(entries, Number.MAX_SAFE_INTEGER);
    for (let index = (list?.length ?? 0) - 1; index >= 0; index -= 1) {
      const entry = snapshotPlainDataRecord(list?.array[index]);
      if (entry === null) {
        return false;
      }
      if (entry['runId'] === runId && entry['kind'] === 'conduct' && typeof entry['state'] === 'string') {
        return entry['state'] === 'merged' || entry['state'] === 'stopped';
      }
    }
    return false;
  } catch {
    return false;
  }
}

function gatherRecord(gathered: Gathered, record: unknown, input: StalledRunsInput): void {
  const run = snapshotRun(record);
  const runId = run === null ? fieldOf(record, 'runId') : run.runId;
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return;
  }
  const stored: unknown = input.journals.get(runId);
  const entries = stored === undefined ? [] : stored;
  if (hasEnded(entries, runId)) {
    return;
  }
  const scan = scanRunJournal(entries, runId);
  if (run === null || scan === null) {
    gathered.views.push(unknownView(run ?? { runId, workOrderId: fieldOf(record, 'workOrderId') }, input));
  } else if (run.parked !== null) {
    if (scan.state === 'parked') {
      gatherParked(gathered, run, scan);
    }
  } else if (scan.state !== 'parked') {
    gatherIdle(gathered, run, scan, input);
  }
}

function gatherRecords(input: StalledRunsInput): Gathered {
  const gathered: Gathered = { byId: new Map(), stateById: new Map(), runs: [], views: [] };
  for (const record of input.records) {
    try {
      gatherRecord(gathered, record, input);
    } catch {
      // One unreadable record never hides its siblings.
    }
  }
  return gathered;
}

/** One SN1 finding as a view; null when it is not a stalled run of this listing. */
function viewOfFinding(finding: StallFinding, gathered: Gathered): StalledRunView | IdleStallView | null {
  const stalledRule =
    finding.rule === 'unowned-park' || finding.rule === 'owned-park' || finding.rule === 'driver-not-adopting';
  const runId = stalledRule ? finding.subjectIds[0] : undefined;
  const record = runId === undefined ? undefined : gathered.byId.get(runId);
  const { minutes, lastAdvancedAtIso, parkedAtIso } = finding.evidence;
  if (runId === undefined || record === undefined || typeof minutes !== 'number') {
    return null;
  }
  const workOrderId = safeWorkOrderId(record.workOrderId);
  const base = { runId, key: stallAttentionKey(runId), workOrderId, ageMinutes: minutes };
  if (finding.rule === 'driver-not-adopting') {
    const state = gathered.stateById.get(runId) ?? 'unknown';
    return typeof lastAdvancedAtIso === 'string' ? { ...base, state, lastAdvancedAtIso } : null;
  }
  return typeof parkedAtIso === 'string'
    ? { ...base, parkClass: parkClassOf(record.parked), parkedAtIso }
    : null;
}

/**
 * The stalled runs at `nowIso`: every parked run the journal projects as
 * `parked` for more than `stallAfterMinutes`, as the SN1 `unowned-park` rule
 * (no PR) or its `owned-park` sibling (a PR is open) decides, plus every
 * non-parked, non-terminal run the `driver-not-adopting` rule finds past the
 * same operator threshold, unless it is a legitimate long wait (`idleWaitOf`).
 * A pre-merge hold past `premergeHoldMinutes` is listed whatever the operator
 * threshold. A parked run without a usable park time is left out (unknown stays
 * unknown; SN1 names the missing field), and a non-parked run with no usable
 * last-advanced time appears only when it holds for the pre-merge review. An
 * unreadable journal is listed as `unknown`. The number of records is not
 * capped: a run left out reads to the caller as no longer stalled.
 */
export function stalledRunsOf(input: StalledRunsInput): (StalledRunView | IdleStallView)[] {
  try {
    const gathered = gatherRecords(input);
    // `unadvancedMinutes` defaults to 15 (`DEFAULT_STALL_THRESHOLDS`, `stall-rules.ts` lines 96-98)
    // and `driver-not-adopting` compares against it (`stall-rules.ts` line 508). The conductor's
    // operator threshold is the `stallAfterMinutes` argument, already used for parks, and it is
    // `policy.daemon.stallAfterMinutes`. Leaving 15 would list a non-park run inside a window that
    // policy tells the parked view to ignore. The rule body and the default stay unchanged.
    const findings = detectStalls(
      { runs: gathered.runs, driverLease: { present: true } },
      { ...DEFAULT_STALL_THRESHOLDS, parkedMinutes: input.stallAfterMinutes, unadvancedMinutes: input.stallAfterMinutes },
      input.nowIso,
    );
    const views: (StalledRunView | IdleStallView)[] = [...gathered.views];
    for (const finding of findings) {
      const view = viewOfFinding(finding, gathered);
      if (view !== null) {
        views.push(view);
      }
    }
    return views.sort(compareViews);
  } catch {
    return [];
  }
}

/** The attention kind of a held reservation no run lists. */
export const RESERVATION_STALL_ATTENTION_KIND = 'reservation-stall';

export const RESERVATION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: 1000,
  maxNodes: 35_000,
  maxStringLength: 1024,
});

export const RUN_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 1000,
  maxNodes: 100_000,
  maxStringLength: 4096,
});

/** One held reservation past the threshold that no run lists. */
export interface BlockedReservationStall {
  readonly reservationId: string;
  readonly slotIndex: number;
  readonly attemptId: string;
  readonly blockedMinutes: number;
  readonly reservedAtIso: string;
  readonly workOrderId: string | null;
}

export type BlockedReservationStallsRefusalReason = 'invalid-clock' | 'invalid-input' | 'too-large' | 'hostile';

export type BlockedReservationStallsResult =
  | {
      readonly outcome: 'listed';
      readonly stalls: readonly BlockedReservationStall[];
      readonly unknownIds: readonly string[];
    }
  | { readonly outcome: 'refused'; readonly reason: BlockedReservationStallsRefusalReason };

export type NarrowRunsForReservationsResult =
  | {
      readonly outcome: 'narrowed';
      readonly reservations: readonly unknown[];
      readonly runs: readonly { readonly attemptIds: readonly string[] }[];
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-input' | 'too-large' | 'hostile' };

type InputRefusalReason = 'invalid-input' | 'too-large' | 'hostile';

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: InputRefusalReason };

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ATTEMPT_IDS_PER_RUN = 64;
const MAX_SLOT_INDEX = 100_000;
const MAX_THRESHOLD_MINUTES = 1440;

function mapSnapshotRefusal(reason: PlainDataRefusalReason): InputRefusalReason {
  switch (reason) {
    case 'not-plain':
    case 'unsupported-type':
    case 'non-finite-number':
    case 'negative-zero':
    case 'invalid-limits':
      return 'invalid-input';
    case 'too-many-items':
    case 'too-many-nodes':
    case 'too-many-keys':
    case 'too-deep':
    case 'too-long':
      return 'too-large';
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'sparse-array':
    case 'cycle':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
      return 'hostile';
  }
}

function snapshotList(value: unknown, isProxy: IsProxy, limits: PlainDataLimits): Checked<readonly unknown[]> {
  const snapshot = snapshotPlainData(value, isProxy, limits);
  if (!snapshot.ok) {
    return { ok: false, reason: mapSnapshotRefusal(snapshot.reason) };
  }
  return Array.isArray(snapshot.value)
    ? { ok: true, value: snapshot.value as readonly unknown[] }
    : { ok: false, reason: 'invalid-input' };
}

function isObjectEntry(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_PATTERN.test(value) && !RESERVED_KEYS.has(value);
}

function heldAttemptIdsOf(reservations: readonly unknown[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of reservations) {
    if (isObjectEntry(entry) && typeof entry['attemptId'] === 'string') {
      ids.add(entry['attemptId']);
    }
  }
  return ids;
}

function matchedAttemptIdsOf(runs: readonly unknown[], wanted: ReadonlySet<string>): ReadonlySet<string> {
  const matched = new Set<string>();
  for (const run of runs) {
    const attemptIds = isObjectEntry(run) ? run['attemptIds'] : undefined;
    if (!Array.isArray(attemptIds)) {
      continue;
    }
    for (const id of attemptIds as readonly unknown[]) {
      if (typeof id === 'string' && wanted.has(id)) {
        matched.add(id);
      }
    }
  }
  return matched;
}

/**
 * Cuts the stored runs down to the attempt ids a reservation names, so any
 * number of stored runs stays inside the snapshot bounds of
 * `blockedReservationStallsOf`. `reservations` is read once through
 * `snapshotPlainData`; `runs` is the run store's own list. Never throws.
 */
export function narrowRunsForReservations(
  reservations: unknown,
  runs: readonly Pick<LaneRunRecord, 'attemptIds'>[],
  isProxy: IsProxy = () => false,
): NarrowRunsForReservationsResult {
  try {
    const held = snapshotList(reservations, isProxy, RESERVATION_SNAPSHOT_LIMITS);
    if (!held.ok) {
      return { outcome: 'refused', reason: held.reason };
    }
    if (!Array.isArray(runs)) {
      return { outcome: 'refused', reason: 'invalid-input' };
    }
    const matched = matchedAttemptIdsOf(runs, heldAttemptIdsOf(held.value));
    return {
      outcome: 'narrowed',
      reservations: held.value,
      runs: [...matched].map((attemptId) => ({ attemptIds: [attemptId] })),
    };
  } catch {
    return { outcome: 'refused', reason: 'hostile' };
  }
}

function runAttemptIdsOf(runs: readonly unknown[]): Checked<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const run of runs) {
    const attemptIds = isObjectEntry(run) ? run['attemptIds'] : undefined;
    if (!Array.isArray(attemptIds)) {
      return { ok: false, reason: 'hostile' };
    }
    if (attemptIds.length > MAX_ATTEMPT_IDS_PER_RUN) {
      return { ok: false, reason: 'too-large' };
    }
    for (const id of attemptIds as readonly unknown[]) {
      if (typeof id === 'string') {
        ids.add(id);
      }
    }
  }
  return { ok: true, value: ids };
}

interface ReservationClock {
  readonly nowMs: number;
  readonly thresholdMs: number;
}

/** One reservation's verdict: a stall, unknown, or neither (null). */
function judgeReservation(
  reservationId: string,
  entry: Readonly<Record<string, unknown>>,
  runAttempts: ReadonlySet<string>,
  clock: ReservationClock,
): BlockedReservationStall | 'unknown' | null {
  const { held, releasedAtIso, slotIndex, attemptId, reservedAtIso, workOrderId } = entry;
  if (held === false) {
    return null;
  }
  if (held !== true || (releasedAtIso !== null && releasedAtIso !== undefined) || !isSlotIndex(slotIndex)) {
    return 'unknown';
  }
  if (!isSlug(attemptId) || !isCanonicalIso(reservedAtIso)) {
    return 'unknown';
  }
  const blockedMs = clock.nowMs - Date.parse(reservedAtIso);
  if (runAttempts.has(attemptId) || blockedMs <= clock.thresholdMs) {
    return null;
  }
  return {
    reservationId,
    slotIndex,
    attemptId,
    blockedMinutes: Math.floor(blockedMs / 60_000),
    reservedAtIso,
    workOrderId: isSlug(workOrderId) ? workOrderId : null,
  };
}

function isSlotIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SLOT_INDEX;
}

function isThresholdMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_THRESHOLD_MINUTES;
}

function compareIds(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** The reservations carrying a usable id, and the ids more than one of them carries. */
function reservationsById(reservations: readonly unknown[]): {
  readonly byId: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly duplicates: ReadonlySet<string>;
} {
  const byId = new Map<string, Readonly<Record<string, unknown>>>();
  const duplicates = new Set<string>();
  for (const entry of reservations) {
    if (!isObjectEntry(entry)) {
      continue;
    }
    const id = entry['id'];
    if (!isSlug(id)) {
      continue;
    }
    if (byId.has(id)) {
      duplicates.add(id);
    }
    byId.set(id, entry);
  }
  return { byId, duplicates };
}

function judgeReservations(
  reservations: readonly unknown[],
  runAttempts: ReadonlySet<string>,
  clock: ReservationClock,
): BlockedReservationStallsResult {
  const { byId, duplicates } = reservationsById(reservations);
  const stalls: BlockedReservationStall[] = [];
  const unknownIds: string[] = [...duplicates];
  for (const [id, entry] of byId) {
    if (duplicates.has(id)) {
      continue;
    }
    const verdict = judgeReservation(id, entry, runAttempts, clock);
    if (verdict === 'unknown') {
      unknownIds.push(id);
    } else if (verdict !== null) {
      stalls.push(verdict);
    }
  }
  stalls.sort((a, b) => b.blockedMinutes - a.blockedMinutes || compareIds(a.reservationId, b.reservationId));
  unknownIds.sort(compareIds);
  return { outcome: 'listed', stalls, unknownIds };
}

/**
 * The held reservations older than the stall threshold whose attempt no run
 * lists, oldest first. A record whose state cannot be decided is reported in
 * `unknownIds`, never as a stall. A threshold outside 1..1440 minutes reads as
 * the parked default. Never throws.
 */
export function blockedReservationStallsOf(
  reservations: unknown,
  runs: unknown,
  stallAfterMinutes: unknown,
  nowIso: unknown,
  isProxy: IsProxy = () => false,
): BlockedReservationStallsResult {
  try {
    if (!isCanonicalIso(nowIso)) {
      return { outcome: 'refused', reason: 'invalid-clock' };
    }
    const minutes = isThresholdMinutes(stallAfterMinutes) ? stallAfterMinutes : DEFAULT_STALL_THRESHOLDS.parkedMinutes;
    const held = snapshotList(reservations, isProxy, RESERVATION_SNAPSHOT_LIMITS);
    if (!held.ok) {
      return { outcome: 'refused', reason: held.reason };
    }
    const runList = snapshotList(runs, isProxy, RUN_SNAPSHOT_LIMITS);
    if (!runList.ok) {
      return { outcome: 'refused', reason: runList.reason };
    }
    const runAttempts = runAttemptIdsOf(runList.value);
    if (!runAttempts.ok) {
      return { outcome: 'refused', reason: runAttempts.reason };
    }
    return judgeReservations(held.value, runAttempts.value, {
      nowMs: Date.parse(nowIso),
      thresholdMs: minutes * 60_000,
    });
  } catch {
    return { outcome: 'refused', reason: 'hostile' };
  }
}
