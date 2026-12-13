/**
 * DrainFactsPort: the host facts a drain check needs that no store holds:
 * which store files exist, which `*.lock` files linger in the state directory,
 * and whether the conductor locks are held. Read-only; every probe answers
 * `unknown` rather than guess.
 */

export type DrainStoreName = 'lane-runs' | 'run-journal' | 'work-orders';

export interface StateLockFact {
  /** Relative to the state directory. */
  readonly path: string;
  readonly ageSeconds: number;
  readonly symlink: boolean;
}

export type StateLockScan =
  | { readonly status: 'ok'; readonly locks: readonly StateLockFact[] }
  | { readonly status: 'unknown' };

export type LockProbe = 'held' | 'free' | 'unknown';

export interface DrainFactsPort {
  /** The store files that do not exist; a store that cannot be inspected is reported missing. */
  missingStores(): Promise<readonly DrainStoreName[]>;
  scanStateLocks(): Promise<StateLockScan>;
  /** `conductor.lock`, held per driver phase. */
  probeConductorLock(): Promise<LockProbe>;
  /** `conductor.lock.driver`, held for the driver's lifetime. */
  probeDriverLock(): Promise<LockProbe>;
}
