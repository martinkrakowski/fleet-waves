/**
 * The periodic forge sync (work-board plan §3.4): one tick of the schedule
 * that reads the forge for every active project. The tick decides with the
 * pure `decidePeriodicForgeSync`: it runs the sync when the schedule is due
 * and the driver is not halted, and skips it otherwise.
 *
 * The tick reads its dependencies through narrow callbacks, so it says what it
 * needs (the halt state, the time of the last run, the journal) and leaves
 * where they come from to the caller. Nothing here throws: a halt state that
 * cannot be read is an unknown halt state, a journal that cannot be read
 * refuses the tick, and a forge that cannot be read is recorded as an
 * outcome.
 *
 * The instance remembers the time of its own last attempt, taken just before
 * the forge is read. It stands in for the journal when the journal entry
 * could not be written; without it every tick would read the forge again.
 *
 * One instance runs one tick at a time. A forge read may take longer than the
 * interval, and a second tick would then read the forge beside the first and
 * leave the older time as the last journal entry, so it is skipped.
 */

import {
  DEFAULT_FORGE_SYNC_MINUTES,
  decidePeriodicForgeSync,
  type PeriodicForgeSyncHaltState,
} from '../../domain/periodic-forge-sync.js';
import type {
  RecordForgeObservationPort,
  RecordForgeObservationResult,
} from '../ports/in/RecordForgeObservationPort.in-port.js';

/** What one sync attempt did, as the journal records it. */
export type RunPeriodicForgeSyncOutcome = 'recorded' | 'unavailable' | 'refused' | 'threw';

/** One journal entry: what the sync did, and how much it touched. */
export interface RunPeriodicForgeSyncJournalEntry {
  readonly atIso: string;
  readonly outcome: RunPeriodicForgeSyncOutcome;
  readonly repositoryCount: number;
  readonly problemCount: number;
}

export interface RunPeriodicForgeSyncDependencies {
  readonly forgeSync: Pick<RecordForgeObservationPort, 'recordForgeObservation'>;
  /** The driver's halt state; an unreadable marker is `unknown`. */
  readonly readHaltState: () => Promise<PeriodicForgeSyncHaltState>;
  /** When the sync last ran, as the journal holds it; null when it never ran. */
  readonly readLastRunAtIso: () => Promise<string | null>;
  readonly recordSyncJournal: (entry: RunPeriodicForgeSyncJournalEntry) => Promise<void>;
  readonly nowIso: () => string;
}

export interface RunPeriodicForgeSyncRequest {
  /** How many minutes between two syncs; absent means the default. */
  readonly intervalMinutes?: number;
}

export interface RunPeriodicForgeSyncResult {
  readonly outcome: 'ran' | 'skipped' | 'refused';
  /** Why the tick was skipped or refused; null when it ran. */
  readonly reason: string | null;
  readonly syncOutcome: RunPeriodicForgeSyncOutcome | null;
  readonly repositoryCount: number;
  readonly problemCount: number;
}

/** What one attempt to read the forge did. */
interface SyncReport {
  readonly syncOutcome: RunPeriodicForgeSyncOutcome;
  readonly repositoryCount: number;
  readonly problemCount: number;
}

/** The report of a sync whose read threw: nothing was read, one problem. */
const THREW_REPORT: SyncReport = { syncOutcome: 'threw', repositoryCount: 0, problemCount: 1 };

/** The report of a tick that was refused before the forge was read. */
function refused(reason: string): RunPeriodicForgeSyncResult {
  return { outcome: 'refused', reason, syncOutcome: null, repositoryCount: 0, problemCount: 0 };
}

/** The report of a tick that did not read the forge because it was not its turn. */
function skipped(reason: string): RunPeriodicForgeSyncResult {
  return { outcome: 'skipped', reason, syncOutcome: null, repositoryCount: 0, problemCount: 0 };
}

/** What the forge read: the repositories it touched and the problems it found. */
function readSyncReport(result: RecordForgeObservationResult): SyncReport {
  if (result.outcome === 'recorded') {
    return { syncOutcome: 'recorded', repositoryCount: result.repositories.length, problemCount: 0 };
  }
  if (result.outcome === 'unavailable') {
    const problemCount = result.repositories.reduce(
      (total, repository) => total + repository.problems.length,
      0,
    );
    return { syncOutcome: 'unavailable', repositoryCount: result.repositories.length, problemCount };
  }
  return { syncOutcome: 'refused', repositoryCount: 0, problemCount: 1 };
}

/**
 * The later of this instance's own last attempt and the journal's last run.
 * An unreadable journal time wins over a readable one, because the schedule
 * refuses a last run it cannot read.
 */
function laterRunAtIso(attemptAtIso: string | null, journalAtIso: string | null): string | null {
  if (journalAtIso === null) return attemptAtIso;
  if (attemptAtIso === null) return journalAtIso;
  const journalMs = Date.parse(journalAtIso);
  if (Number.isNaN(journalMs)) return journalAtIso;
  const attemptMs = Date.parse(attemptAtIso);
  if (Number.isNaN(attemptMs)) return attemptAtIso;
  return attemptMs >= journalMs ? attemptAtIso : journalAtIso;
}

export class RunPeriodicForgeSyncUseCase {
  /** The time of this instance's own last attempt; it stands in for the journal. */
  private lastAttemptAtIso: string | null = null;
  private running = false;

  constructor(private readonly deps: RunPeriodicForgeSyncDependencies) {}

  async execute(request: RunPeriodicForgeSyncRequest = {}): Promise<RunPeriodicForgeSyncResult> {
    if (this.running) return skipped('still-running');
    this.running = true;
    try {
      return await this.tick(request);
    } finally {
      this.running = false;
    }
  }

  private async tick(request: RunPeriodicForgeSyncRequest): Promise<RunPeriodicForgeSyncResult> {
    const haltState = await this.readHaltState();
    const journal = await this.readJournalLastRunAtIso();
    if (!journal.ok) return refused('journal-unreadable');
    const nowIso = this.readClock();

    const decision = decidePeriodicForgeSync({
      haltState,
      nowIso,
      lastRunAtIso: laterRunAtIso(this.lastAttemptAtIso, journal.lastRunAtIso),
      intervalMinutes: request.intervalMinutes ?? DEFAULT_FORGE_SYNC_MINUTES,
    });
    if (decision.action === 'skip') {
      return skipped(decision.reason);
    }

    // The attempt is remembered before the forge is read: a journal that could
    // not be written must not make every tick read the forge again.
    this.lastAttemptAtIso = nowIso;
    const report = await this.readForge();
    try {
      await this.deps.recordSyncJournal({
        atIso: nowIso,
        outcome: report.syncOutcome,
        repositoryCount: report.repositoryCount,
        problemCount: report.problemCount,
      });
    } catch {
      return {
        outcome: 'refused',
        reason: 'journal-write-failed',
        syncOutcome: report.syncOutcome,
        repositoryCount: report.repositoryCount,
        problemCount: report.problemCount,
      };
    }
    return {
      outcome: 'ran',
      reason: null,
      syncOutcome: report.syncOutcome,
      repositoryCount: report.repositoryCount,
      problemCount: report.problemCount,
    };
  }

  /** The tick's clock; an unreadable clock reads as no instant, and the schedule refuses it. */
  private readClock(): string {
    try {
      return this.deps.nowIso();
    } catch {
      return '';
    }
  }

  /** The driver's halt state; a marker that cannot be read fails closed. */
  private async readHaltState(): Promise<PeriodicForgeSyncHaltState> {
    try {
      return await this.deps.readHaltState();
    } catch {
      return 'unknown';
    }
  }

  /** The journal's last run; a journal that cannot be read refuses the tick. */
  private async readJournalLastRunAtIso(): Promise<
    { readonly ok: true; readonly lastRunAtIso: string | null } | { readonly ok: false }
  > {
    try {
      return { ok: true, lastRunAtIso: await this.deps.readLastRunAtIso() };
    } catch {
      return { ok: false };
    }
  }

  /** One read of the forge; a forge that throws is recorded, never raised. */
  private async readForge(): Promise<SyncReport> {
    try {
      return readSyncReport(await this.deps.forgeSync.recordForgeObservation({}));
    } catch {
      return THREW_REPORT;
    }
  }
}
