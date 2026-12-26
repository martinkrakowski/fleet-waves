/**
 * PromoteWaitingStartsUseCase: removes waiting start records whose run exists,
 * starts the waiting units that may start, and releases what dropped, or no
 * longer wanted, incomplete starts still hold.
 *
 * A start is marked as called on its record before the start port is called,
 * and a retry uses the record's own run and attempt ids, so a crash between any
 * two steps continues the same start and never makes a second one. The mark and
 * the start happen inside one hold of the start lock, after the work orders and
 * the runs are read and judged again there.
 *
 * A record whose start was called and has no run is never removed or settled
 * until `abandonStart` has answered `abandoned` or `refused run-exists`.
 * `abandonStart` does not exclude a start in flight, so it is called only under
 * the start lock; a busy or unavailable lock is reported on every pass, never
 * taken as free.
 */

import type { IsProxy } from '@fleet/shared';

import type { WorkOrderRecord } from '../../domain/execution-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { decideWaitingStart } from '../../domain/waiting-start.js';
import type { PrepareBriefPackageRequest } from '../ports/in/PrepareBriefPackagePort.in-port.js';
import type { StartLaneRunPort, StartLaneRunResult } from '../ports/in/StartLaneRunPort.in-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WaitingStartPassPort, WaitingStartPassReport } from '../ports/out/WaitingStartPassPort.out-port.js';
import type { WaitingStartRecord, WaitingStartStorePort } from '../ports/out/WaitingStartStorePort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WaitingStartOpenPrAnswer, WaitingStartOpenPrCheck } from './waiting-start-open-pr.js';

export interface PromoteWaitingStartsDependencies {
  /** Only `true` enables auto start; off, incomplete starts are dropped and released. */
  readonly enabled: boolean;
  readonly store: WaitingStartStorePort;
  readonly pass: WaitingStartPassPort;
  readonly runs: Pick<LaneRunRepositoryPort, 'list'>;
  readonly start: Pick<StartLaneRunPort, 'abandonStart' | 'startLaneRun'>;
  /**
   * The most starts in one pass that answer `started` or `incomplete`, counted apart for
   * records whose start was not called before and for retries.
   */
  readonly maxPerPass: number;
  readonly workOrders: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  readonly openPrOverlap: WaitingStartOpenPrCheck;
  readonly runPolicyRevision: string;
  readonly isProxy: IsProxy;
}

export type PromoteWaitingStartsResult = WaitingStartPassReport | { readonly outcome: 'busy' };

/** One code per work order; a later step's code replaces an earlier one. */
type Entries = Map<string, string>;

/** What a store write answered, as far as a report code needs it. */
interface Write {
  readonly outcome: string;
}

const WRITTEN: ReadonlySet<string> = new Set(['updated', 'unchanged', 'removed']);

/** `done` when the write landed, else `<action>-<the store's refusal>`. */
const codeOf = (write: Write, action: string, done: string): string =>
  WRITTEN.has(write.outcome) ? done : `${action}-${write.outcome}`;

const isUnsettledDrop = (record: WaitingStartRecord): boolean =>
  record.status === 'dropped' && record.settledAtIso === null;

type MayStart = () => Promise<boolean>;

type Orders = ReadonlyMap<string, readonly WorkOrderRecord[]>;

/** What the checks before the lock found: a brief to start, a code to record, or a drop already recorded. */
type Checked =
  | { readonly kind: 'start'; readonly brief: PrepareBriefPackageRequest }
  | { readonly kind: 'skip'; readonly code: string }
  | { readonly kind: 'dropped' };

/** One start under the lock. */
interface Attempted {
  readonly code: string;
  /** Whether it counts toward the pass limit. */
  readonly counted: boolean;
  /** False when the record is gone or dropped: the code goes to the report only. */
  readonly noted: boolean;
}

/** A note refused this way met a record that was dropped, replaced or removed: the code stands. */
const MOVED_ON: ReadonlySet<string> = new Set(['not-waiting', 'not-found', 'run-mismatch']);

const CODE = /^[a-z0-9-]{1,64}$/;

const skip = (code: string): Checked => ({ kind: 'skip', code });

const notStarted = (code: string): Attempted => ({ code, counted: false, noted: true });

/** A start answer's own word, when it has the shape of a code; never free text. */
const codeWord = (value: unknown): string => (typeof value === 'string' && CODE.test(value) ? value : 'start-failed');

const byRelease = (a: WaitingStartRecord, b: WaitingStartRecord): number =>
  Date.parse(a.releasedAtIso) - Date.parse(b.releasedAtIso) || (a.workOrderId < b.workOrderId ? -1 : 1);

/** True only when `mayStart` answers true. */
const allows = async (mayStart: MayStart): Promise<boolean> => (await mayStart()) === true;

/** The stored payload as the brief of this record's start, or null when it is not one. */
function briefOf(record: WaitingStartRecord, payload: unknown): PrepareBriefPackageRequest | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const { workOrderId, projectId } = payload as { workOrderId?: unknown; projectId?: unknown };
  const own = workOrderId === record.workOrderId && projectId === record.projectId;
  return own ? (payload as PrepareBriefPackageRequest) : null;
}

/** Whether the brief was released for the base commit its work order names. */
const isForBase = (brief: PrepareBriefPackageRequest, order: WorkOrderRecord): boolean =>
  brief.baseCommit === order.baseCommit;

/** What a start answer other than `started` records. */
function unstarted(result: StartLaneRunResult): Attempted {
  switch (result.outcome) {
    case 'refused':
      return notStarted(codeWord(result.reason));
    case 'no-capacity':
      return notStarted(codeWord(result.reason ?? 'no-capacity'));
    case 'incomplete':
      return { code: codeWord(`incomplete-${result.step}`), counted: true, noted: true };
    default:
      return notStarted('start-failed');
  }
}

export class PromoteWaitingStartsUseCase {
  private running = false;

  constructor(private readonly deps: PromoteWaitingStartsDependencies) {}

  /** `mayStart` decides starts only: cleanup also runs under a halt. */
  async execute(nowIso: string, mayStart: MayStart): Promise<PromoteWaitingStartsResult> {
    if (this.running) return { outcome: 'busy' };
    this.running = true;
    try {
      return await this.pass(nowIso, mayStart);
    } finally {
      this.running = false;
    }
  }

  private async pass(nowIso: string, mayStart: MayStart): Promise<WaitingStartPassReport> {
    const listed = await this.deps.store.list();
    if (listed.outcome !== 'ok') {
      return this.save({ atIso: nowIso, outcome: 'unreadable', reason: 'store-unreadable', entries: [] });
    }
    const entries: Entries = new Map();
    const runs = await this.cleanByRuns(listed.records, nowIso, entries);
    if (this.deps.enabled === true && runs !== null) {
      await this.startWaiting(listed.records, runs, nowIso, mayStart, entries);
    }
    const reason = await this.releaseDropped(nowIso, entries);
    const report: WaitingStartPassReport = {
      atIso: nowIso,
      outcome: 'ran',
      reason,
      entries: [...entries].map(([workOrderId, code]) => ({ workOrderId, code })),
    };
    // The second list may hold records, or fail, when the first one was empty.
    const quiet = listed.records.length === 0 && entries.size === 0 && reason === null;
    return quiet ? report : this.save(report);
  }

  private async save(report: WaitingStartPassReport): Promise<WaitingStartPassReport> {
    // A report that cannot be saved does not fail the pass.
    await this.deps.pass.saveReport(report).catch(() => undefined);
    return report;
  }

  /** The runs, or null when they cannot be listed. */
  private async listRuns(): Promise<readonly LaneRunRecord[] | null> {
    try {
      return await this.deps.runs.list();
    } catch {
      return null;
    }
  }

  /**
   * Removes records that have a run; while disabled, drops incomplete starts that have none.
   * Answers the runs, or null when they cannot be listed.
   */
  private async cleanByRuns(
    records: readonly WaitingStartRecord[],
    nowIso: string,
    entries: Entries,
  ): Promise<readonly LaneRunRecord[] | null> {
    const runs = await this.listRuns();
    if (runs === null) {
      await this.noteRunsUnreadable(records, nowIso, entries);
      return null;
    }
    const runIds = new Set(runs.map((run) => run.runId));
    for (const record of records) {
      if (runIds.has(record.runId)) {
        await this.remove(record, entries);
      } else if (this.deps.enabled !== true && record.status === 'waiting') {
        await this.disable(record, nowIso, entries);
      }
    }
    return runs;
  }

  /** Starts the waiting records that have no run, oldest release first. */
  private async startWaiting(
    records: readonly WaitingStartRecord[],
    runs: readonly LaneRunRecord[],
    nowIso: string,
    mayStart: MayStart,
    entries: Entries,
  ): Promise<void> {
    const runIds = new Set(runs.map((run) => run.runId));
    const waiting = records.filter((record) => record.status === 'waiting' && !runIds.has(record.runId)).sort(byRelease);
    const orders = await this.readOrders(waiting);
    if (orders === null) {
      for (const record of waiting) await this.note(record, 'work-orders-unreadable', nowIso, entries);
      return;
    }
    const withRuns = runs.map((run) => run.workOrderId);
    // New starts and retries have a limit each, so neither can use up the other's.
    const counted = { first: 0, retry: 0 };
    for (const record of waiting) {
      const checked = await this.check(record, orders.get(record.projectId)!, withRuns, nowIso, mayStart, entries);
      if (checked.kind === 'dropped') continue;
      if (checked.kind === 'skip') {
        await this.note(record, checked.code, nowIso, entries);
        continue;
      }
      const kind = record.startCalledAtIso === null ? 'first' : 'retry';
      // A limit that is not a number starts nothing.
      if (!(counted[kind] < this.deps.maxPerPass)) {
        await this.note(record, 'pass-limit', nowIso, entries);
        continue;
      }
      const attempted = await this.startLocked(record, checked.brief, nowIso, mayStart);
      if (attempted.counted) counted[kind] += 1;
      if (attempted.noted) {
        await this.note(record, attempted.code, nowIso, entries);
      } else {
        entries.set(record.workOrderId, attempted.code);
      }
    }
  }

  /** The work orders of each project that has a waiting record, or null when any cannot be read. */
  private async readOrders(waiting: readonly WaitingStartRecord[]): Promise<Orders | null> {
    const orders = new Map<string, readonly WorkOrderRecord[]>();
    try {
      for (const { projectId } of waiting) {
        if (orders.has(projectId)) continue;
        const listed = await this.deps.workOrders.listWorkOrdersByProject(projectId);
        if (!Array.isArray(listed)) return null;
        orders.set(projectId, listed);
      }
    } catch {
      return null;
    }
    return orders;
  }

  /** Every check before the lock; the first that fails wins. */
  private async check(
    record: WaitingStartRecord,
    orders: readonly WorkOrderRecord[],
    withRuns: readonly string[],
    nowIso: string,
    mayStart: MayStart,
    entries: Entries,
  ): Promise<Checked> {
    const { workOrderId } = record;
    if (record.holdCode !== null) return skip('held');
    if (!(await allows(mayStart).catch(() => false))) return skip('halted');
    const decision = decideWaitingStart(workOrderId, orders, withRuns, this.deps.isProxy);
    if (decision.kind === 'wait') return skip(decision.code);
    if (decision.kind === 'drop') {
      entries.set(workOrderId, await this.drop(record, decision.code, nowIso));
      return { kind: 'dropped' };
    }
    const read = await this.deps.store.readPayload(workOrderId);
    const brief = read.outcome === 'ok' ? briefOf(record, read.payload) : null;
    const order = orders.find((candidate) => candidate.id === workOrderId)!;
    if (brief === null || !isForBase(brief, order)) return skip('brief-changed');
    const overlap = await this.overlapOf(order);
    if (overlap === 'clear') return { kind: 'start', brief };
    return skip(overlap === 'overlap' ? 'open-pr-overlap' : 'overlap-unknown');
  }

  /** Records the drop of a record; answers its report code. */
  private async drop({ workOrderId, runId }: WaitingStartRecord, code: string, nowIso: string): Promise<string> {
    return codeOf(await this.deps.store.drop(workOrderId, runId, code, nowIso), 'drop', code);
  }

  /**
   * Under the start lock only: judges the work orders and runs as they are now, and records
   * a drop. Answers what stops the start, or null.
   */
  private async recheck(
    record: WaitingStartRecord,
    brief: PrepareBriefPackageRequest,
    nowIso: string,
  ): Promise<Attempted | null> {
    const runs = await this.listRuns();
    if (runs === null) return notStarted('runs-unreadable');
    // The run is the record of what happened: the next pass removes the record.
    if (runs.some((run) => run.runId === record.runId)) return notStarted('run-exists');
    const orders = (await this.readOrders([record]))?.get(record.projectId);
    if (orders === undefined) return notStarted('work-orders-unreadable');
    const withRuns = runs.map((run) => run.workOrderId);
    const decision = decideWaitingStart(record.workOrderId, orders, withRuns, this.deps.isProxy);
    if (decision.kind === 'wait') return notStarted(decision.code);
    if (decision.kind === 'drop') {
      return { code: await this.drop(record, decision.code, nowIso), counted: false, noted: false };
    }
    const order = orders.find((candidate) => candidate.id === record.workOrderId)!;
    return isForBase(brief, order) ? null : notStarted('brief-changed');
  }

  private async overlapOf(order: WorkOrderRecord): Promise<WaitingStartOpenPrAnswer> {
    try {
      return await this.deps.openPrOverlap(order);
    } catch {
      return 'unknown';
    }
  }

  private async startLocked(
    record: WaitingStartRecord,
    brief: PrepareBriefPackageRequest,
    nowIso: string,
    mayStart: MayStart,
  ): Promise<Attempted> {
    const locked = await this.deps.pass.withStartLock(() => this.start(record, brief, nowIso, mayStart));
    return locked.outcome === 'ran' ? locked.value : notStarted(locked.reason);
  }

  /** Under the start lock only. */
  private async start(
    record: WaitingStartRecord,
    brief: PrepareBriefPackageRequest,
    nowIso: string,
    mayStart: MayStart,
  ): Promise<Attempted> {
    const { workOrderId, runId } = record;
    const listed = await this.deps.store.list();
    if (listed.outcome !== 'ok') return notStarted('relist-failed');
    const current = listed.records.find((other) => other.workOrderId === workOrderId && other.runId === runId);
    if (current === undefined || current.status !== 'waiting' || current.holdCode !== null) {
      return notStarted('record-changed');
    }
    const stopped = await this.recheck(current, brief, nowIso);
    if (stopped !== null) return stopped;
    try {
      if (!(await allows(mayStart))) return notStarted('halted');
    } catch {
      return notStarted('halt-unreadable');
    }
    if (!(await this.markCalled(current, nowIso))) return notStarted('mark-refused');
    try {
      const result = await this.deps.start.startLaneRun({
        runId,
        attemptId: current.attemptId,
        tier: current.tier,
        runPolicyRevision: this.deps.runPolicyRevision,
        brief,
        nowIso,
      });
      if (result.outcome !== 'started') return unstarted(result);
    } catch {
      return notStarted('start-failed');
    }
    const removed = await this.deps.store.remove(workOrderId, runId);
    const droppedMeanwhile = removed.outcome === 'removed' && removed.status === 'dropped';
    const done = droppedMeanwhile ? 'started-after-drop' : 'started';
    return { code: codeOf(removed, 'remove', done), counted: true, noted: false };
  }

  /** Whether the record now durably says its start was called. */
  private async markCalled({ workOrderId, runId }: WaitingStartRecord, nowIso: string): Promise<boolean> {
    try {
      return WRITTEN.has((await this.deps.store.markStartCalled(workOrderId, runId, nowIso)).outcome);
    } catch {
      return false;
    }
  }

  private async note(
    { workOrderId, runId }: WaitingStartRecord,
    code: string,
    nowIso: string,
    entries: Entries,
  ): Promise<void> {
    const noted = await this.deps.store.note(workOrderId, runId, code, nowIso);
    entries.set(workOrderId, MOVED_ON.has(noted.outcome) ? code : codeOf(noted, 'note', code));
  }

  private async noteRunsUnreadable(
    records: readonly WaitingStartRecord[],
    nowIso: string,
    entries: Entries,
  ): Promise<void> {
    for (const { workOrderId, runId, status } of records) {
      if (status !== 'waiting') continue;
      const noted = await this.deps.store.note(workOrderId, runId, 'runs-unreadable', nowIso);
      entries.set(workOrderId, codeOf(noted, 'note', 'runs-unreadable'));
    }
  }

  private async remove({ workOrderId, runId }: WaitingStartRecord, entries: Entries): Promise<void> {
    const removed = await this.deps.store.remove(workOrderId, runId);
    entries.set(workOrderId, codeOf(removed, 'remove', 'removed'));
  }

  private async disable(record: WaitingStartRecord, nowIso: string, entries: Entries): Promise<void> {
    const { workOrderId, runId, startCalledAtIso } = record;
    if (startCalledAtIso === null) {
      entries.set(workOrderId, 'disabled');
      return;
    }
    const dropped = await this.deps.store.drop(workOrderId, runId, 'auto-start-off', nowIso);
    entries.set(workOrderId, codeOf(dropped, 'drop', 'auto-start-off'));
  }

  /** Abandons each unsettled drop of a fresh list; answers the report's reason. */
  private async releaseDropped(nowIso: string, entries: Entries): Promise<'relist-failed' | null> {
    const listed = await this.deps.store.list();
    if (listed.outcome !== 'ok') return 'relist-failed';
    for (const record of listed.records.filter(isUnsettledDrop)) {
      const locked = await this.deps.pass.withStartLock(() => this.abandon(record, nowIso, entries));
      if (locked.outcome !== 'ran') entries.set(record.workOrderId, locked.reason);
    }
    return null;
  }

  /** Under the start lock only. */
  private async abandon(record: WaitingStartRecord, nowIso: string, entries: Entries): Promise<void> {
    const { workOrderId, runId } = record;
    const listed = await this.deps.store.list();
    if (listed.outcome !== 'ok') {
      entries.set(workOrderId, 'relist-failed');
      return;
    }
    const current = listed.records.find((other) => other.workOrderId === workOrderId && other.runId === runId);
    if (current === undefined || !isUnsettledDrop(current)) {
      entries.set(workOrderId, 'record-changed');
      return;
    }
    let answer: Awaited<ReturnType<StartLaneRunPort['abandonStart']>>;
    try {
      answer = await this.deps.start.abandonStart({ runId, attemptId: current.attemptId, nowIso });
    } catch {
      entries.set(workOrderId, 'abandon-failed');
      return;
    }
    if (answer.outcome === 'abandoned' && answer.capacity === 'held') {
      // The slot was not released: the drop stays unsettled, so the next pass asks again.
      entries.set(workOrderId, 'abandon-capacity-held');
    } else if (answer.outcome === 'abandoned') {
      const settled = await this.deps.store.settle(workOrderId, runId, nowIso);
      entries.set(workOrderId, codeOf(settled, 'settle', 'settled'));
    } else if (answer.reason === 'run-exists') {
      // The run is the record of what happened.
      await this.remove(current, entries);
    } else {
      entries.set(workOrderId, `abandon-${answer.reason}`);
    }
  }
}
