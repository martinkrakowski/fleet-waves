/**
 * ReconcileOrphanPullRequestsUseCase (H21): one bounded, never-throwing pass
 * that finds the open `fleet/<runId>` pull requests no live run conducts and
 * marks them. Reads the open pull requests, the run records and their keyed
 * journals; classifies by the pure `classifyOpenPullRequests`; raises an
 * attention item per orphan (the owner-visible record) and, when a mark port
 * is wired, comments and labels it. Closes nothing: closing a pull request
 * loses the branch's review context, so it stays a person's decision. Pull
 * requests on other branches are reported only.
 *
 * Bounds: at most `intervalMs` between passes (`force` overrides), one pass at
 * a time, at most `MAX_MARKS_PER_PASS` forge writes per pass, and every forge
 * call carries the remaining share of `deadlineMs`. A refused or unreadable
 * call is reported and the next pass converges; the pass never blocks the
 * conductor pass that calls it past its deadline.
 */

import type {
  OrphanPullRequestReportEntry,
  ReconcileOrphanPullRequestsPort,
  ReconcileOrphanPullRequestsRequest,
  ReconcileOrphanPullRequestsResult,
} from '../ports/in/ReconcileOrphanPullRequestsPort.in-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { OrphanPullRequestNoticePort } from '../ports/out/OrphanPullRequestNoticePort.out-port.js';
import type { PullRequestOrphanMarkPort } from '../ports/out/PullRequestOrphanMarkPort.out-port.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { classifyOpenPullRequests } from '../../domain/orphan-pull-requests.js';
import type { OrphanRunFact } from '../../domain/orphan-pull-requests.js';
import { journalsForRuns } from './run-journal-reads.js';

export const DEFAULT_ORPHAN_RECONCILE_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_ORPHAN_RECONCILE_DEADLINE_MS = 30_000;
export const MAX_MARKS_PER_PASS = 10;
/** A body that has not settled this long after its deadline (a hung write) no longer holds the guard. */
export const HARD_RELEASE_AFTER_DEADLINE_MS = 5 * 60_000;

export interface ReconcileOrphanPullRequestsDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly forgeRead: Pick<ForgeReadPort, 'listOpenPullRequestHeads'>;
  readonly notice?: OrphanPullRequestNoticePort;
  readonly mark?: PullRequestOrphanMarkPort;
  readonly nowMs: () => number;
  readonly intervalMs?: number;
  readonly deadlineMs?: number;
}

export class ReconcileOrphanPullRequestsUseCase implements ReconcileOrphanPullRequestsPort {
  private lastStartedMs: number | null = null;
  private inFlight = false;
  /** Which pass holds the guard; a late release by an abandoned pass never frees a newer pass's guard. */
  private generation = 0;

  constructor(private readonly deps: ReconcileOrphanPullRequestsDependencies) {}

  async reconcileOrphanPullRequests(
    request?: ReconcileOrphanPullRequestsRequest,
  ): Promise<ReconcileOrphanPullRequestsResult> {
    const list = this.deps.forgeRead.listOpenPullRequestHeads;
    if (list === undefined) {
      return { outcome: 'skipped', reason: 'not-wired' };
    }
    if (this.inFlight) {
      return { outcome: 'skipped', reason: 'in-flight' };
    }
    const startedMs = this.deps.nowMs();
    const intervalMs = this.deps.intervalMs ?? DEFAULT_ORPHAN_RECONCILE_INTERVAL_MS;
    if (request?.force !== true && this.lastStartedMs !== null && startedMs - this.lastStartedMs < intervalMs) {
      return { outcome: 'skipped', reason: 'not-due' };
    }
    this.inFlight = true;
    this.generation += 1;
    const mine = this.generation;
    const release = (): void => {
      if (this.generation === mine) {
        this.inFlight = false;
      }
    };
    this.lastStartedMs = startedMs;
    const deadlineMs = this.deps.deadlineMs ?? DEFAULT_ORPHAN_RECONCILE_DEADLINE_MS;
    // Every store and forge call inside the pass can hang, so the whole body races one deadline:
    // at the deadline the caller stops waiting and the body is cancelled: it starts no further
    // write (every write step checks `cancelled` immediately before it). The in-flight guard is
    // NOT released at the deadline but when the body actually settles, so a slow write still
    // pending can never overlap a later pass.
    // Reads (forge listing, run and journal stores) race the same cancellation, so a hung read
    // ends the body at the deadline. A write already started cannot be abandoned (it may still
    // commit), so the guard waits for it; only a write hung past HARD_RELEASE_AFTER_DEADLINE_MS
    // stops holding the guard, and the cancelled token still forbids every further write.
    let rejectCancel: (reason: Error) => void = () => undefined;
    const cancel = new Promise<never>((_, reject) => {
      rejectCancel = reject;
    });
    cancel.catch(() => undefined);
    const token = { cancelled: false, abortable: <T>(read: Promise<T>): Promise<T> => Promise.race([read, cancel]) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<ReconcileOrphanPullRequestsResult>((resolve) => {
      timer = setTimeout(() => {
        token.cancelled = true;
        rejectCancel(new Error('deadline'));
        resolve({ outcome: 'unavailable', reason: 'deadline' });
        hardTimer = setTimeout(release, HARD_RELEASE_AFTER_DEADLINE_MS);
      }, deadlineMs);
    });
    const body = this.pass(list, startedMs, deadlineMs, token).finally(() => {
      release();
      if (hardTimer !== undefined) {
        clearTimeout(hardTimer);
      }
    });
    try {
      return await Promise.race([body, deadline]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async pass(
    list: NonNullable<ForgeReadPort['listOpenPullRequestHeads']>,
    startedMs: number,
    deadlineMs: number,
    token: { cancelled: boolean; abortable: <T>(read: Promise<T>) => Promise<T> },
  ): Promise<ReconcileOrphanPullRequestsResult> {
    const remaining = (): number => Math.max(1, deadlineMs - (this.deps.nowMs() - startedMs));
    try {
      const records = await token.abortable(this.deps.runRepo.list());
      const journals = await token.abortable(
        journalsForRuns(
          this.deps.runJournal,
          records.map((record) => record.runId),
        ),
      );
      // Runs are read BEFORE the forge listing: a merge that lands between the two reads can
      // only make a run look older than its pull request (live), never a merged run with an
      // open pull request.
      const listed = await token.abortable(list.call(this.deps.forgeRead, { timeoutMs: remaining() }));
      if (listed.outcome !== 'listed') {
        return { outcome: 'unavailable', reason: listed.reason };
      }
      const runs: OrphanRunFact[] = records.map((record) => ({
        runId: record.runId,
        workOrderId: record.workOrderId,
        state: laneRunJournalState(journals.get(record.runId) ?? [], record.runId),
        prNumber: record.prNumber,
      }));
      const findings = classifyOpenPullRequests(listed.pullRequests, runs);
      const headOf = new Map(listed.pullRequests.map((pullRequest) => [pullRequest.number, pullRequest.headRef]));

      const orphans: OrphanPullRequestReportEntry[] = [];
      const notConducted: { number: number; headRef: string }[] = [];
      let live = 0;
      let marks = 0;
      const orphanNumbers = new Set<number>();
      for (const finding of findings) {
        if (token.cancelled) {
          return { outcome: 'unavailable', reason: 'deadline' };
        }
        if (finding.kind === 'live') {
          live += 1;
          continue;
        }
        if (finding.kind === 'not-conducted') {
          notConducted.push({ number: finding.number, headRef: finding.headRef });
          continue;
        }
        orphanNumbers.add(finding.number);
        let noticeOutcome: OrphanPullRequestReportEntry['notice'] = 'not-wired';
        if (this.deps.notice !== undefined) {
          if (token.cancelled) {
            return { outcome: 'unavailable', reason: 'deadline' };
          }
          const raised = await this.deps.notice.raiseOrphanPullRequestNotice({
            number: finding.number,
            cause: finding.cause,
            runId: finding.runId,
            workOrderId: finding.workOrderId,
          });
          noticeOutcome =
            raised.outcome === 'raised' || raised.outcome === 'refreshed' || raised.outcome === 'reopened'
              ? raised.outcome
              : 'refused';
        }
        if (token.cancelled) {
          return { outcome: 'unavailable', reason: 'deadline' };
        }
        let markOutcome: OrphanPullRequestReportEntry['mark'] = 'not-wired';
        if (this.deps.mark !== undefined) {
          if (finding.cause === 'run-unknown') {
            markOutcome = 'not-eligible';
          } else if (marks >= MAX_MARKS_PER_PASS || this.deps.nowMs() - startedMs >= deadlineMs) {
            markOutcome = 'capped';
          } else {
            const marked = await this.deps.mark.markOrphanPullRequest({
              number: finding.number,
              expectedHeadRef: headOf.get(finding.number) ?? '',
              cause: finding.cause,
              successorPrNumber: finding.successorPrNumber,
              timeoutMs: remaining(),
              deadlineAtMs: startedMs + deadlineMs,
            });
            if (token.cancelled) {
              return { outcome: 'unavailable', reason: 'deadline' };
            }
            markOutcome = marked.outcome;
            // Every attempt counts, refused or not: an attempt is up to four forge calls.
            marks += 1;
          }
        }
        orphans.push({
          number: finding.number,
          cause: finding.cause,
          runId: finding.runId,
          successorPrNumber: finding.successorPrNumber,
          notice: noticeOutcome,
          mark: markOutcome,
        });
      }

      // An item whose pull request is no longer an open orphan (merged, closed, relabelled
      // and handed over) is resolved; an unreadable item listing leaves every item open.
      let clearedNotices = 0;
      if (token.cancelled) {
        return { outcome: 'unavailable', reason: 'deadline' };
      }
      if (this.deps.notice !== undefined) {
        const open = await token.abortable(this.deps.notice.listOpenOrphanPullRequestNotices());
        if (open.outcome === 'found') {
          for (const number of open.numbers) {
            if (token.cancelled) {
              return { outcome: 'unavailable', reason: 'deadline' };
            }
            if (!orphanNumbers.has(number)) {
              if (token.cancelled) {
                return { outcome: 'unavailable', reason: 'deadline' };
              }
              const cleared = await this.deps.notice.clearOrphanPullRequestNotice(number);
              if (cleared.outcome === 'cleared') {
                clearedNotices += 1;
              }
            }
          }
        }
      }
      return {
        outcome: 'completed',
        openPullRequests: listed.pullRequests.length,
        live,
        orphans,
        notConducted,
        clearedNotices,
      };
    } catch {
      return { outcome: 'unavailable', reason: 'reconciliation-failed' };
    }
  }
}
