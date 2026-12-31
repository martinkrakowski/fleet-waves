/**
 * DriverTakeoverPreflightUseCase proves, before the platform switches to the
 * oneshot driver scheduler, that no legacy conductor driver is still in the
 * way: no legacy driver process runs, its lock file is not held and no driver
 * lease of the state directory is still held.
 *
 * The preflight reads three facts and decides from them:
 *
 * - the driver lease of the state directory (`held`, `expired`, `none`),
 * - the legacy driver probe (how many legacy processes run, whether the legacy
 *   lock file is held),
 * - the number of pending requests of the conductor.
 *
 * The decision is fail-closed: a fact that could not be established makes the
 * whole preflight `unknown`, and `unknown` is never `clear`. A good check
 * never hides a bad or an unreadable one, so an unknown lease outranks a live
 * legacy process, and a live legacy process outranks a held lease. A caller
 * that wants to switch drivers acts only on `clear`.
 *
 * The preflight is strictly read-only: it reads the lease, the probe and the
 * backlog, and writes nothing.
 */

import type { ConductorDriverLeaseRecord } from '../../domain/lane-run-lease.js';
import type { ConductorDriverLeasePort } from '../ports/out/ConductorDriverLeasePort.out-port.js';
import type {
  LegacyDriverProbePort,
  LegacyDriverProbeResult,
} from '../ports/out/LegacyDriverProbePort.out-port.js';

/** What the preflight concluded. `unknown` is never a pass. */
export type DriverTakeoverVerdict = 'clear' | 'legacy-live' | 'lease-held' | 'unknown';

/** The state of the conductor driver lease of the state directory. */
export type DriverTakeoverLeaseStatus = 'none' | 'expired' | 'held' | 'unknown';

/** The legacy driver probe as the preflight reports it. */
export type DriverTakeoverLegacyStatus = 'clear' | 'live' | 'unknown';

/** The lease as the preflight reports it. */
export interface DriverTakeoverLeaseFact {
  readonly status: DriverTakeoverLeaseStatus;
  readonly holderId: string | null;
  readonly leaseUntilIso: string | null;
}

/** The legacy probe as the preflight reports it. */
export interface DriverTakeoverLegacyFact {
  readonly status: DriverTakeoverLegacyStatus;
  readonly liveProcessCount: number | null;
  readonly lockHeld: boolean | null;
}

/** The facts the takeover decision is made from. */
export interface DriverTakeoverFacts {
  readonly lease: DriverTakeoverLeaseFact;
  readonly legacyProbe: LegacyDriverProbeResult;
  readonly pendingRequests: number | null;
}

/** The result of one preflight. */
export interface DriverTakeoverPreflightResult {
  readonly verdict: DriverTakeoverVerdict;
  readonly lease: DriverTakeoverLeaseFact;
  readonly legacy: DriverTakeoverLegacyFact;
  readonly pendingRequests: number | null;
}

export interface DriverTakeoverPreflightDependencies {
  readonly lease: Pick<ConductorDriverLeasePort, 'read'>;
  readonly legacyProbe: LegacyDriverProbePort;
  /** How many conductor requests are pending; required, so no caller can report a made-up zero. */
  readonly countPendingRequests: () => Promise<number>;
  readonly nowIso: () => string;
}

const UNKNOWN_LEASE: DriverTakeoverLeaseFact = Object.freeze({
  status: 'unknown',
  holderId: null,
  leaseUntilIso: null,
});
const UNKNOWN_LEGACY: DriverTakeoverLegacyFact = Object.freeze({
  status: 'unknown',
  liveProcessCount: null,
  lockHeld: null,
});
const UNKNOWN_PROBE: LegacyDriverProbeResult = Object.freeze({
  outcome: 'unknown',
  reason: 'probe-unknown',
});

/**
 * The takeover decision, as a pure function of the facts.
 *
 * An unknown fact decides the whole preflight: `unknown` first, then a live
 * legacy driver, then a held lease, and only then a clear preflight. The
 * order is what makes the check fail closed.
 */
export function decideDriverTakeoverPreflight(facts: DriverTakeoverFacts): DriverTakeoverVerdict {
  if (facts.lease.status === 'unknown' || facts.legacyProbe.outcome === 'unknown' || facts.pendingRequests === null) {
    return 'unknown';
  }
  if (facts.legacyProbe.liveProcessCount > 0 || facts.legacyProbe.lockHeld) {
    return 'legacy-live';
  }
  if (facts.lease.status === 'held') {
    return 'lease-held';
  }
  return 'clear';
}

/** A lease record the preflight can read: a holder and a lease end, both strings. */
function isReadableLeaseRecord(value: unknown): value is ConductorDriverLeaseRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as { readonly holderId?: unknown; readonly leaseUntilIso?: unknown };
  return typeof record.holderId === 'string' && typeof record.leaseUntilIso === 'string';
}

/**
 * Two lease readings of one preflight merged fail-closed: any unknown or held
 * reading outranks a clean one, so a lease renewed between the readings is
 * still seen as held and never hidden.
 */
function mergeLeaseFacts(
  first: DriverTakeoverLeaseFact,
  second: DriverTakeoverLeaseFact,
): DriverTakeoverLeaseFact {
  if (first.status === 'unknown' || second.status === 'unknown') return UNKNOWN_LEASE;
  if (first.status === 'held') return first;
  if (second.status === 'held') return second;
  if (first.status === 'expired') return first;
  if (second.status === 'expired') return second;
  return { status: 'none', holderId: null, leaseUntilIso: null };
}

/** One legacy probe observation: the probe result and the reported fact. */
interface LegacyObservation {
  readonly probe: LegacyDriverProbeResult;
  readonly fact: DriverTakeoverLegacyFact;
}

/**
 * Two legacy probe observations of one preflight merged fail-closed: any
 * unknown or live observation outranks a clear one, so a driver started
 * between the observations is still seen and never hidden.
 */
function mergeLegacyObservations(first: LegacyObservation, second: LegacyObservation): LegacyObservation {
  if (first.fact.status === 'unknown' || second.fact.status === 'unknown') {
    return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
  }
  const liveProcessCount = Math.max(first.fact.liveProcessCount ?? 0, second.fact.liveProcessCount ?? 0);
  const lockHeld = first.fact.lockHeld === true || second.fact.lockHeld === true;
  const status = liveProcessCount > 0 || lockHeld ? 'live' : 'clear';
  return {
    probe: { outcome: 'ok', liveProcessCount, lockHeld },
    fact: { status, liveProcessCount, lockHeld },
  };
}

export class DriverTakeoverPreflightUseCase {
  constructor(private readonly deps: DriverTakeoverPreflightDependencies) {}

  /**
   * Read the three facts and decide; never throws, never writes. The lease
   * and the legacy probe are read again after the backlog read and both pairs
   * are merged fail-closed, so a lease renewed or a driver started between
   * the readings cannot leave the verdict clear.
   */
  async execute(): Promise<DriverTakeoverPreflightResult> {
    const firstLease = await this.readLease();
    const firstLegacy = await this.probeLegacyDriver();
    const pendingRequests = await this.countPendingRequests();
    const secondLease = await this.readLease();
    const secondLegacy = await this.probeLegacyDriver();
    const lease = mergeLeaseFacts(firstLease, secondLease);
    const legacy = mergeLegacyObservations(firstLegacy, secondLegacy);
    const verdict = decideDriverTakeoverPreflight({
      lease,
      legacyProbe: legacy.probe,
      pendingRequests,
    });
    return { verdict, lease, legacy: legacy.fact, pendingRequests };
  }

  /** The driver lease of the state directory; unknown when it cannot be read. */
  private async readLease(): Promise<DriverTakeoverLeaseFact> {
    let record: ConductorDriverLeaseRecord | null;
    try {
      record = await this.deps.lease.read();
    } catch {
      // A `ConductorDriverLeaseUnreadableError` (a lease file that is there but
      // cannot be read) and any other failure are unknown: an unreadable lease
      // is never an absent lease.
      return UNKNOWN_LEASE;
    }
    const nowIso = this.readNowIso();
    // A clock that cannot be read decides nothing: the lease state is unknown
    // then, with or without a lease record.
    if (nowIso === null) return UNKNOWN_LEASE;
    if (record === null) return { status: 'none', holderId: null, leaseUntilIso: null };
    if (!isReadableLeaseRecord(record)) return UNKNOWN_LEASE;
    const leaseUntilMs = Date.parse(record.leaseUntilIso);
    const nowMs = Date.parse(nowIso);
    // A timestamp that does not parse is unknown, never an expired lease.
    if (Number.isNaN(leaseUntilMs) || Number.isNaN(nowMs)) return UNKNOWN_LEASE;
    const status = leaseUntilMs > nowMs ? 'held' : 'expired';
    return { status, holderId: record.holderId, leaseUntilIso: record.leaseUntilIso };
  }

  /** The current time, or null when it cannot be read or does not parse. */
  private readNowIso(): string | null {
    try {
      const nowIso = this.deps.nowIso();
      if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) return null;
      return nowIso;
    } catch {
      return null;
    }
  }

  /** The legacy driver probe; unknown when it cannot be established. */
  private async probeLegacyDriver(): Promise<LegacyObservation> {
    let result: LegacyDriverProbeResult;
    try {
      result = await this.deps.legacyProbe.probe();
    } catch {
      return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
    }
    if (result === null || typeof result !== 'object') {
      return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
    }
    if (result.outcome === 'unknown') {
      return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
    }
    const count = result.liveProcessCount;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
    }
    if (typeof result.lockHeld !== 'boolean') {
      return { probe: UNKNOWN_PROBE, fact: UNKNOWN_LEGACY };
    }
    const status = count > 0 || result.lockHeld ? 'live' : 'clear';
    return {
      probe: { outcome: 'ok', liveProcessCount: count, lockHeld: result.lockHeld },
      fact: { status, liveProcessCount: count, lockHeld: result.lockHeld },
    };
  }

  /** The number of pending requests, or null when it cannot be counted. */
  private async countPendingRequests(): Promise<number | null> {
    try {
      const count = await this.deps.countPendingRequests();
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
      return count;
    } catch {
      return null;
    }
  }
}
