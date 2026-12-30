// Watches the store files whose saves emit change signals and turns foreign
// writes (a CLI run, another API process) into a resync on the shared change
// feed. The watcher's own process writes are recognized through the feed's
// last-local-write stamps and are never reported as foreign. A changed stamp
// that is not yet a known local write is held as a suspect and confirmed foreign
// one tick later, so an adapter's rename-to-emit gap never triggers a resync.
import { promises as fs, statSync } from "node:fs";
import type { ChangeFeed, FileStamp } from "./change-feed";

export interface StateWriteWatcherOptions {
  readonly feed: ChangeFeed;
  readonly files: readonly string[];
  readonly intervalMs?: number;
  readonly stat?: (file: string) => Promise<FileStamp | null>;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "ENOENT"
  );
}

function sameStamp(
  left: FileStamp | null | undefined,
  right: FileStamp | null | undefined,
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return left === right;
  }
  return (
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size &&
    left.ino === right.ino
  );
}

export class StateWriteWatcher {
  private readonly feed: ChangeFeed;
  private readonly files: readonly string[];
  private readonly intervalMs: number;
  private readonly statFn: ((file: string) => Promise<FileStamp | null>) | undefined;
  private readonly lastObserved = new Map<string, FileStamp | null>();
  private readonly suspects = new Map<string, FileStamp | null>();
  private timer: NodeJS.Timeout | null = null;
  private statFailuresCount = 0;
  private started = false;
  private startGeneration = 0;
  private baselinePromise: Promise<void> | null = null;

  constructor(options: StateWriteWatcherOptions) {
    this.feed = options.feed;
    this.files = options.files;
    this.intervalMs = options.intervalMs ?? 2000;
    this.statFn = options.stat;
  }

  get statFailures(): number {
    return this.statFailuresCount;
  }

  async tick(): Promise<void> {
    await this.awaitCurrentBaseline();
    const stamps = await Promise.all(
      this.files.map(async (file) => this.stat(file)),
    );
    let foreignChanged = false;
    for (let i = 0; i < this.files.length; i += 1) {
      const file = this.files[i]!;
      const stamp = stamps[i]!;
      const previous = this.lastObserved.get(file);
      this.lastObserved.set(file, stamp);
      if (previous === undefined) {
        // First observation sets the baseline; it is never foreign.
        continue;
      }
      if (this.suspects.has(file)) {
        // Seen last tick and not ours then; ours now only if its emit has since landed.
        const suspect = this.suspects.get(file) ?? null;
        this.suspects.delete(file);
        if (!this.feed.isRecentLocalWrite(file, suspect)) {
          foreignChanged = true;
        }
      }
      if (!sameStamp(previous, stamp) && !this.feed.isRecentLocalWrite(file, stamp)) {
        // Possibly our own write whose emit has not run yet: confirm on the next tick.
        this.suspects.set(file, stamp);
      }
    }
    if (foreignChanged) {
      this.feed.resync();
    }
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    if (this.statFn === undefined) {
      for (const file of this.files) {
        if (!this.lastObserved.has(file)) {
          this.lastObserved.set(file, this.statNow(file));
        }
      }
      this.scheduleInterval();
      return;
    }
    const generation = this.startGeneration;
    const missing = this.files.filter((file) => !this.lastObserved.has(file));
    if (missing.length === 0) {
      this.scheduleInterval();
      return;
    }
    const baseline = Promise.all(
      missing.map(async (file) => {
        const stamp = await this.stat(file);
        if (this.startGeneration === generation && !this.lastObserved.has(file)) {
          this.lastObserved.set(file, stamp);
        }
      }),
    )
      .then(() => {
        if (this.started && this.startGeneration === generation) {
          this.scheduleInterval();
        }
      })
      .finally(() => {
        if (this.baselinePromise === baseline) {
          this.baselinePromise = null;
        }
      });
    this.baselinePromise = baseline;
  }

  stop(): void {
    this.started = false;
    this.startGeneration += 1;
    this.baselinePromise = null;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Waits for the startup baseline that is current when the samples are taken.
   * A stop while waiting invalidates the pending baseline and a following start
   * installs a new one; the wait then continues on the new baseline, so the
   * samples are compared against that baseline instead of replacing it. A
   * sample taken under the replaced baseline would become the first
   * observation and a foreign write made in between would be swallowed.
   */
  private async awaitCurrentBaseline(): Promise<void> {
    for (;;) {
      const generation = this.startGeneration;
      const pending = this.baselinePromise;
      if (pending !== null) {
        await pending;
      }
      if (this.startGeneration === generation) {
        // The baseline that was awaited is still the current one.
        return;
      }
      if (this.baselinePromise === null) {
        // The watcher was stopped and no new baseline is pending.
        return;
      }
      // The watcher was stopped and started again: wait for the baseline of
      // the current start before sampling.
    }
  }

  private scheduleInterval(): void {
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // A failed tick never crashes the process; stat failures are counted.
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  private async stat(file: string): Promise<FileStamp | null> {
    try {
      if (this.statFn !== undefined) {
        return await this.statFn(file);
      }
      const stats = await fs.stat(file);
      return { mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino };
    } catch (error: unknown) {
      if (isEnoent(error)) {
        return null;
      }
      this.statFailuresCount += 1;
      return null;
    }
  }

  /** Synchronous stat for the start-up baseline; same null rules as stat(). */
  private statNow(file: string): FileStamp | null {
    try {
      const stats = statSync(file);
      return { mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino };
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        this.statFailuresCount += 1;
      }
      return null;
    }
  }
}
