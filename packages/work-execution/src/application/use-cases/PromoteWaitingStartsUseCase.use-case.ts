/**
 * PromoteWaitingStartsUseCase, cleanup: removes waiting start records whose run
 * exists and releases what dropped, or no longer wanted, incomplete starts
 * still hold. It starts nothing.
 *
 * A record whose start was called and has no run is never removed or settled
 * until `abandonStart` has answered `abandoned` or `refused run-exists`.
 * `abandonStart` does not exclude a start in flight, so it is called only under
 * the start lock; a busy or unavailable lock is reported on every pass, never
 * taken as free.
 */

import type { StartLaneRunPort } from '../ports/in/StartLaneRunPort.in-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WaitingStartPassPort, WaitingStartPassReport } from '../ports/out/WaitingStartPassPort.out-port.js';
import type { WaitingStartRecord, WaitingStartStorePort } from '../ports/out/WaitingStartStorePort.out-port.js';

export interface PromoteWaitingStartsDependencies {
  /** Only `true` enables auto start; off, incomplete starts are dropped and released. */
  readonly enabled: boolean;
  readonly store: WaitingStartStorePort;
  readonly pass: WaitingStartPassPort;
  readonly runs: Pick<LaneRunRepositoryPort, 'list'>;
  readonly start: Pick<StartLaneRunPort, 'abandonStart'>;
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

export class PromoteWaitingStartsUseCase {
  private running = false;

  constructor(private readonly deps: PromoteWaitingStartsDependencies) {}

  /** `_mayStart` decides starts only, and nothing is started here: cleanup also runs under a halt. */
  async execute(nowIso: string, _mayStart: () => Promise<boolean>): Promise<PromoteWaitingStartsResult> {
    if (this.running) return { outcome: 'busy' };
    this.running = true;
    try {
      return await this.pass(nowIso);
    } finally {
      this.running = false;
    }
  }

  private async pass(nowIso: string): Promise<WaitingStartPassReport> {
    const listed = await this.deps.store.list();
    if (listed.outcome !== 'ok') {
      return this.save({ atIso: nowIso, outcome: 'unreadable', reason: 'store-unreadable', entries: [] });
    }
    const entries: Entries = new Map();
    await this.cleanByRuns(listed.records, nowIso, entries);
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

  /** The run ids, or null when the runs cannot be listed. */
  private async runIds(): Promise<ReadonlySet<string> | null> {
    try {
      return new Set((await this.deps.runs.list()).map((run) => run.runId));
    } catch {
      return null;
    }
  }

  /** Removes records that have a run; while disabled, drops incomplete starts that have none. */
  private async cleanByRuns(records: readonly WaitingStartRecord[], nowIso: string, entries: Entries): Promise<void> {
    const runIds = await this.runIds();
    if (runIds === null) {
      await this.noteRunsUnreadable(records, nowIso, entries);
      return;
    }
    for (const record of records) {
      if (runIds.has(record.runId)) {
        await this.remove(record, entries);
      } else if (this.deps.enabled !== true && record.status === 'waiting') {
        await this.disable(record, nowIso, entries);
      }
    }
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
