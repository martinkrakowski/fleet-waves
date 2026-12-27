/**
 * ConductorDriverLeaseKeeper: the one place that takes and renews the state
 * directory's driver lease during a pass (KF-34a2). Calls run strictly one at
 * a time through a promise-chain mutex, so two renewals never overlap and a
 * renewal never shortens the lease: inside the critical section it reads the
 * clock fresh, computes the lease until from it, reads the stored lease and
 * calls `holdLease`, so the new `leaseUntilIso` is never older than the
 * previous renewal's. It latches: after the first loss every later call
 * returns the same loss without touching the port. `renewDuringStep` is the
 * timer's renewal: it only ever extends the lease this keeper holds, and only
 * a limited number of times per step.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { isLeaseLapsed } from '../../domain/lane-run-lease.js';
import type { LeaseAcquireRequest, LeaseRenewRequest } from '../../domain/lane-run-lease.js';
import type { LaneRunLeaseRecord } from '../../domain/lane-run-records.js';
import { CONDUCTOR_LEASE_MS } from '../ports/in/RunConductorPassPort.in-port.js';
import type { ConductorDriverLeasePort } from '../ports/out/ConductorDriverLeasePort.out-port.js';

/**
 * The most timer renewals (one a minute) between two renewals before a step: two hours. It bounds how long
 * a step that never ends holds the lease. The longest step waits for its lane in the foreground: lanes are
 * dispatched with limits of up to 90 minutes and get 2 more to answer; one review or one gate command may
 * take 30. The rest is room for the work around them.
 */
export const DRIVER_LEASE_MAX_RENEWALS_PER_STEP = 120;

export interface ConductorDriverLeaseLoss {
  readonly outcome: 'lost';
  readonly reason: 'driver-lease-held' | 'driver-lease-refused';
}

export type ConductorDriverLeaseRenewResult =
  | { readonly outcome: 'held'; readonly nowIso: string }
  | ConductorDriverLeaseLoss
  | { readonly outcome: 'invalid-clock' };

/** `nowIso` advanced by the driver lease window, normalised. */
function leaseUntilIso(nowIso: string): string {
  return new Date(Date.parse(nowIso) + CONDUCTOR_LEASE_MS).toISOString();
}

/** The stored driver lease without its version: the shared lease shape. */
function withoutLeaseVersion(lease: LaneRunLeaseRecord | null): LaneRunLeaseRecord | null {
  if (lease === null) {
    return null;
  }
  return { holderId: lease.holderId, fence: lease.fence, leaseUntilIso: lease.leaseUntilIso };
}

export type HoldLeaseResult =
  | { readonly outcome: 'held'; readonly lease: LaneRunLeaseRecord }
  | { readonly outcome: 'held-by-other' }
  | { readonly outcome: 'refused' };

/** Take or renew one lease by CAS; another live holder is 'held-by-other', a refused write 'refused'. Shared by the keeper and the pass's run leases. */
export async function holdConductorLease(
  current: LaneRunLeaseRecord | null,
  holderId: string,
  nowIso: string,
  until: string,
  renew: (request: LeaseRenewRequest) => Promise<LaneRunLeaseRecord | null>,
  acquire: (request: LeaseAcquireRequest) => Promise<LaneRunLeaseRecord | null>,
): Promise<HoldLeaseResult> {
  if (current !== null && current.holderId !== holderId && !isLeaseLapsed(current, nowIso)) {
    return { outcome: 'held-by-other' };
  }
  let lease: LaneRunLeaseRecord | null;
  if (current !== null && current.holderId === holderId && !isLeaseLapsed(current, nowIso)) {
    lease = await renew({ holderId, fence: current.fence, leaseUntilIso: until, nowIso });
  } else {
    lease = await acquire({ holderId, observedFence: current?.fence ?? 0, leaseUntilIso: until, nowIso });
  }
  if (lease === null) {
    return { outcome: 'refused' };
  }
  return { outcome: 'held', lease };
}

export interface ConductorDriverLeaseKeeperDependencies {
  /** The state directory's driver lease port (the one lease of the directory). */
  readonly driverLease: ConductorDriverLeasePort;
  /** The pass's holder id: the process identity that owns the lease while live. */
  readonly holderId: string;
  /** The keeper clock, read fresh inside each critical section. */
  readonly now: () => string;
}

export class ConductorDriverLeaseKeeper {
  /** The promise-chain mutex: the next call is chained after the previous one settles. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Latched after the first loss: later calls return it without touching the port. */
  private latched: ConductorDriverLeaseLoss | null = null;
  /** The last `until` this keeper sent, so a renewal never sends an older expiry. */
  private lastSentUntilMs: number | null = null;
  /** The fence of the lease this keeper last held (acquired or renewed); null until it held one. */
  private heldFenceValue: number | null = null;
  /** The expiry the store last confirmed for this keeper's lease, in ms. */
  private confirmedUntilMs = Number.NEGATIVE_INFINITY;
  /** Whether a timer renewal failed since the store last confirmed the lease. */
  private failedSinceConfirmed = false;
  /** Timer renewals since the last renewal before a step. */
  private renewalsInStep = 0;

  constructor(private readonly deps: ConductorDriverLeaseKeeperDependencies) {}

  /** The fence under which this keeper holds the driver lease, or null when it never held it. */
  heldFence(): number | null {
    return this.heldFenceValue;
  }

  /** The latched loss, or null while none was seen. */
  lost(): ConductorDriverLeaseLoss | null {
    return this.latched;
  }

  /**
   * Extend the held lease while a step runs, in the same queue as `renew`. It never acquires: a lapsed
   * lease is left as it is, for the next step to take as before, and another holder's lease is a loss even
   * when it lapsed. A refusal is a loss at once. A renewal that throws is tried again by the next tick, and
   * becomes a loss only once the expiry the store last confirmed has passed. `answered` waits for the work,
   * at most until that expiry, and tells whether it settled: the queue stays closed that long, so no second
   * renewal is sent beside an open one, and an unanswered one is then a loss. Never rejects.
   */
  renewDuringStep(answered: (work: Promise<void>, untilExpiryMs: number) => Promise<boolean>): Promise<void> {
    const call = this.chain.then(async () => {
      if (this.latched !== null) {
        return;
      }
      try {
        if (!(await answered(this.extendHeldLease(), this.confirmedUntilMs - this.nowMs()))) {
          this.latched ??= { outcome: 'lost', reason: 'driver-lease-refused' };
        }
      } catch {
        this.failedSinceConfirmed = true;
        // Written so that an unreadable clock counts as expired.
        if (!(this.nowMs() < this.confirmedUntilMs)) {
          this.latched ??= { outcome: 'lost', reason: 'driver-lease-refused' };
        }
      }
    });
    this.chain = call;
    return call;
  }

  /** The clock in ms; NaN when it cannot be read. */
  private nowMs(): number {
    try {
      return Date.parse(this.deps.now());
    } catch {
      return Number.NaN;
    }
  }

  private confirm(lease: LaneRunLeaseRecord): void {
    this.heldFenceValue = lease.fence;
    this.confirmedUntilMs = Date.parse(lease.leaseUntilIso);
    this.failedSinceConfirmed = false;
  }

  private async extendHeldLease(): Promise<void> {
    const nowIso = this.deps.now();
    const fence = this.heldFenceValue;
    if (fence === null || !isZonedIsoDateTime(nowIso)) {
      return;
    }
    const current = await this.deps.driverLease.read();
    // A read that answers after the renewal was given up writes nothing.
    if (current === null || this.latched !== null) {
      return;
    }
    if (current.holderId !== this.deps.holderId || current.fence !== fence) {
      this.latched = { outcome: 'lost', reason: 'driver-lease-held' };
      return;
    }
    if (isLeaseLapsed(current, nowIso)) {
      if (this.failedSinceConfirmed) {
        this.latched = { outcome: 'lost', reason: 'driver-lease-refused' };
      }
      return;
    }
    if (this.renewalsInStep >= DRIVER_LEASE_MAX_RENEWALS_PER_STEP) {
      return;
    }
    this.renewalsInStep += 1;
    const until = this.nextUntilIso(nowIso);
    const result = await this.deps.driverLease.renew({ holderId: this.deps.holderId, fence, leaseUntilIso: until, nowIso });
    if (result.outcome === 'refused') {
      this.latched ??= { outcome: 'lost', reason: 'driver-lease-refused' };
      return;
    }
    this.confirm(result.lease);
  }

  /** Run one driver-lease take or renewal, strictly one at a time; latches on loss. */
  renew(): Promise<ConductorDriverLeaseRenewResult> {
    const latched = this.latched;
    if (latched !== null) {
      return Promise.resolve(latched);
    }
    const call = this.chain.then(() => this.renewUnlocked());
    this.chain = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }

  /** The critical section: read the clock, compute the lease until, then hold the lease. */
  private async renewUnlocked(): Promise<ConductorDriverLeaseRenewResult> {
    const latched = this.latched;
    if (latched !== null) {
      return latched;
    }
    try {
      return await this.holdUnlocked();
    } catch (error) {
      // KF-34a2 pre-merge: a throwing `read`/`renew`/`acquire` latches a loss
      // before rethrowing, so a sibling worker never retries the port while
      // the first unwinds.
      this.latched = { outcome: 'lost', reason: 'driver-lease-refused' };
      throw error;
    }
  }

  private async holdUnlocked(): Promise<ConductorDriverLeaseRenewResult> {
    const nowIso = this.deps.now();
    if (!isZonedIsoDateTime(nowIso)) {
      return { outcome: 'invalid-clock' };
    }
    const until = this.nextUntilIso(nowIso);
    const renew = (renew: LeaseRenewRequest) =>
      this.deps.driverLease.renew(renew).then((result) =>
        result.outcome === 'ok' ? withoutLeaseVersion(result.lease) : null,
      );
    const acquire = (acquire: LeaseAcquireRequest) =>
      this.deps.driverLease.acquire(acquire).then((result) =>
        result.outcome === 'ok' ? withoutLeaseVersion(result.lease) : null,
      );
    const driverLease = withoutLeaseVersion(await this.deps.driverLease.read());
    const held = await holdConductorLease(driverLease, this.deps.holderId, nowIso, until, renew, acquire);
    if (held.outcome === 'held-by-other') {
      this.latched = { outcome: 'lost', reason: 'driver-lease-held' };
      return this.latched;
    }
    if (held.outcome === 'refused') {
      this.latched = { outcome: 'lost', reason: 'driver-lease-refused' };
      return this.latched;
    }
    this.confirm(held.lease);
    this.renewalsInStep = 0;
    return { outcome: 'held', nowIso };
  }

  /**
   * The keeper never sends an older expiry: keep the last sent `until` and
   * send `max(until, lastUntil)`, so a clock stepped back between two
   * renewals never shortens the lease.
   */
  private nextUntilIso(nowIso: string): string {
    const untilMs = Math.max(Date.parse(leaseUntilIso(nowIso)), this.lastSentUntilMs ?? Number.NEGATIVE_INFINITY);
    this.lastSentUntilMs = untilMs;
    return new Date(untilMs).toISOString();
  }
}
