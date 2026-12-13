/**
 * GCPARK1d: keep a schedule lease alive while a long release runs, instead of guessing how long it takes.
 *
 * The lease is claimed for a short period (`leaseMs`) and renewed for another `leaseMs` every `everyMs` while the
 * work runs. A renewal that answers false or throws means the lease is lost (another owner, an unreadable state, a
 * lapse): the heartbeat stops, marks itself lost and calls `onLost` once, which the caller uses to ask the work to
 * stop. The work itself keeps its own re-reads (head, status) as its safety; a lost lease only ends new work.
 */

/** The lease a release holds at any time, and how often it is renewed (a third of it, so two renewals can fail). */
export const RELEASE_LEASE_MS = 15 * 60_000;
export const RELEASE_HEARTBEAT_MS = 5 * 60_000;

export interface LeaseHeartbeat {
  /** Stop renewing (idempotent). The lease itself is released by the owner of the gate. */
  stop(): void;
  /** True once a renewal failed. */
  lost(): boolean;
}

export function startLeaseHeartbeat(input: {
  readonly renew: (leaseMs: number) => Promise<boolean>;
  readonly leaseMs: number;
  readonly everyMs: number;
  readonly onLost: () => void;
}): LeaseHeartbeat {
  let stopped = false;
  let isLost = false;
  let running = false;
  const timer = setInterval(() => {
    if (stopped || isLost || running) {
      return;
    }
    running = true;
    void input
      .renew(input.leaseMs)
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        running = false;
        if (!ok && !stopped && !isLost) {
          isLost = true;
          clearInterval(timer);
          input.onLost();
        }
      });
  }, input.everyMs);
  // A heartbeat never keeps the process alive on its own.
  timer.unref?.();
  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
    lost: () => isLost,
  };
}
