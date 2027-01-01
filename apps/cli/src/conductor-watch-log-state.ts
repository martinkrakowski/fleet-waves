/**
 * What the watch-log side step remembers between passes. Each class is the only
 * owner of its state, and every answer that comes late goes through it: a late
 * answer may free its own place and record a fact about its own run, nothing else.
 */
/** The skipped steps in a row after which a run without a record is left out. */
const MAX_SKIPPED_STEPS = 3;
/**
 * The calls that may stay open after their deadline, for reads and for removals.
 * Each can hold a file system thread of the process, and there are four by default.
 */
export const MAX_OPEN_CALLS = 3;
/** The runs whose removal is remembered; one clean-up never looks at more runs. */
export const MAX_REMEMBERED_REMOVALS = 4_096;

/** The numbered steps, the skipped steps in a row and the reads that are still open. */
export class WatchLogSteps {
  private current = 0;
  private skippedInRow = 0;
  private readonly openReads = new Set<string>();
  /** Starts a step; the step before it, if it still reads, is over. */
  begin(): number {
    this.current += 1;
    return this.current;
  }
  /** Ends the current step: what it still waits for changes nothing any more. */
  end(): void {
    this.current += 1;
  }
  isCurrent(step: number): boolean {
    return step === this.current;
  }
  /** Whether a run without a record is left out, so that it cannot stop the others for ever. */
  get leavesOut(): boolean {
    return this.skippedInRow >= MAX_SKIPPED_STEPS;
  }
  /** Records a read list of the current step and says whether its runs are copied. */
  commit(unavailable: number): boolean {
    if (unavailable === 0) {
      this.skippedInRow = 0;
      return true;
    }
    if (this.leavesOut) return true;
    this.skippedInRow += 1;
    return false;
  }
  isReading(runId: string): boolean {
    return this.openReads.has(runId);
  }
  get readsFull(): boolean {
    return this.openReads.size >= MAX_OPEN_CALLS;
  }
  /** Runs one read and holds its place until it settles, however late that is. */
  async read<T>(runId: string, work: () => Promise<T>): Promise<T> {
    this.openReads.add(runId);
    try {
      return await work();
    } finally {
      this.openReads.delete(runId);
    }
  }
}

/** One started removal; it is out of date once its run may have a log again. */
interface RemovalTicket {
  readonly runId: string;
  outdated: boolean;
}

/** The removals that are open, and the order and result of the last ones. */
export class WatchLogRemovals {
  /** Run id to "proven clean", ordered by the last attempt, the oldest first. */
  private readonly tried = new Map<string, boolean>();
  private readonly open = new Map<string, RemovalTicket>();
  /** These runs may have a log again: no earlier removal proves them clean. Their turn stays. */
  reopen(runIds: readonly string[]): void {
    for (const runId of runIds) {
      if (this.tried.has(runId)) this.tried.set(runId, false);
      const ticket = this.open.get(runId);
      if (ticket !== undefined) ticket.outdated = true;
    }
  }
  /**
   * The runs to clean, in order: the new ones, then those never tried, then the
   * one whose last attempt is the longest ago. Every attempt moves its run to the
   * end, whatever comes of it, so no run can hold up the others.
   */
  due(removed: readonly string[], alreadyRemoved: readonly string[]): readonly string[] {
    const fresh = new Set(removed);
    const rest = new Set(alreadyRemoved.filter((runId) => !fresh.has(runId)));
    const untried = [...rest].filter((runId) => !this.tried.has(runId));
    const again = [...this.tried].filter(([runId, clean]) => !clean && rest.has(runId));
    return [...fresh, ...untried, ...again.map(([runId]) => runId)];
  }
  isOpen(runId: string): boolean {
    return this.open.has(runId);
  }
  get full(): boolean {
    return this.open.size >= MAX_OPEN_CALLS;
  }
  /** The number of runs remembered. */
  get remembered(): number {
    return this.tried.size;
  }
  /** Runs one removal and holds its place until it settles. Answers whether the log is gone. */
  async remove(runId: string, work: () => Promise<boolean>): Promise<boolean> {
    const ticket: RemovalTicket = { runId, outdated: false };
    this.open.set(runId, ticket);
    this.moveToEnd(runId);
    let gone = false;
    try {
      gone = await work();
      return gone;
    } finally {
      this.open.delete(runId);
      if (gone && !ticket.outdated && this.tried.has(runId)) this.tried.set(runId, true);
    }
  }
  private moveToEnd(runId: string): void {
    this.tried.delete(runId);
    if (this.tried.size >= MAX_REMEMBERED_REMOVALS) {
      const oldest = this.tried.keys().next().value;
      if (oldest !== undefined) this.tried.delete(oldest);
    }
    this.tried.set(runId, false);
  }
}
