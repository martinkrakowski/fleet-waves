/**
 * ConductorDriverLeaseRenewal: renews the driver lease on a timer while the steps of a pass run, so one
 * step longer than the lease window does not let the lease lapse under a live driver. Every renewal goes
 * through the pass's `ConductorDriverLeaseKeeper`, so it never overlaps the renewal before a step, never
 * takes a lapsed or foreign lease, and a loss it finds is the loss the next step's renewal returns.
 *
 * The timer is one-shot and armed again only after a renewal ended. It keeps no process alive: a driver
 * that dies renews nothing and its lease lapses within the window.
 */

import type { ConductorDriverLeaseKeeper } from './conductor-driver-lease-keeper.js';

/** How often the lease is renewed while steps run: a fifth of the lease window. */
export const DRIVER_LEASE_RENEWAL_INTERVAL_MS = 60_000;

/** How long a renewal that finds the confirmed expiry already past may take; others may take until that expiry. */
export const DRIVER_LEASE_LAPSED_ANSWER_MS = 30_000;

export interface ConductorLeaseTimers {
  readonly setTimer: (run: () => void, delayMs: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
}

const systemTimers: ConductorLeaseTimers = {
  setTimer: (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    timer.unref();
    return timer;
  },
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ConductorDriverLeaseRenewal {
  private readonly timers: ConductorLeaseTimers;
  private next: unknown = null;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly deps: {
      readonly keeper: ConductorDriverLeaseKeeper;
      readonly timers?: ConductorLeaseTimers;
      /** Told of the store work of each renewal, which may outlast the time a renewal is given. */
      readonly track: (work: Promise<unknown>) => void;
    },
  ) {
    this.timers = deps.timers ?? systemTimers;
  }

  /** Arm the first renewal; called once, after the pass took the lease. */
  start(): void {
    this.next = this.timers.setTimer(() => {
      this.running = this.renew();
    }, DRIVER_LEASE_RENEWAL_INTERVAL_MS);
  }

  /** Stop renewing and wait for a renewal in flight, at most until the lease expires. Idempotent, never rejects. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.timers.clearTimer(this.next);
    await this.running;
  }

  private async renew(): Promise<void> {
    await this.deps.keeper.renewDuringStep((work, untilExpiryMs) => this.answered(work, untilExpiryMs));
    if (!this.stopped && this.deps.keeper.lost() === null) {
      this.start();
    }
  }

  /** True once the work settled well, false when the time ran out first; rejects as the work does. */
  private async answered(work: Promise<void>, untilExpiryMs: number): Promise<boolean> {
    this.deps.track(work);
    let timer: unknown = null;
    const unanswered = new Promise<boolean>((resolve) => {
      const waitMs = untilExpiryMs > 0 ? untilExpiryMs : DRIVER_LEASE_LAPSED_ANSWER_MS;
      timer = this.timers.setTimer(() => resolve(false), waitMs);
    });
    try {
      return await Promise.race([work.then(() => true), unanswered]);
    } finally {
      this.timers.clearTimer(timer);
    }
  }
}
