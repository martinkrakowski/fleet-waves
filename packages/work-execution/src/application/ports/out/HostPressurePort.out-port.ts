/**
 * HostPressurePort is the outbound contract for sampling one lane host's
 * pressure signals (kernel pressure-stall, available memory, free bytes of
 * named paths, btrfs commit statistics and gate-slot occupancy) in one
 * bounded argv command. A signal that cannot be read is `'unknown'` per
 * field, or the whole sample is a named unavailable result: never a guess,
 * never a healthy default, and never raw command output.
 */

import type { HostPressureReading } from '../../../domain/host-pressure-reading.js';

/** What to sample. `paths` are absolute paths whose free bytes are read. */
export interface HostPressureRequest {
  readonly paths: readonly string[];
  /** Directory of the gate-slot lock files on that host; default `/tmp`. */
  readonly gateSlotLockDir?: string;
  /** Number of gate slots, 1..64; default 8. */
  readonly gateSlotCount?: number;
}

export type HostPressureUnavailableReason =
  | 'invalid-request'
  | 'budget-exhausted'
  | 'timeout'
  | 'command-failed'
  | 'empty-output'
  | 'executor-error'
  | 'missing-port-method';

export type HostPressureResult =
  | { readonly outcome: 'ok'; readonly reading: HostPressureReading }
  | { readonly outcome: 'unavailable'; readonly reason: HostPressureUnavailableReason };

/** Sample one host's pressure, fail closed. */
export interface HostPressurePort {
  readHostPressure(request: HostPressureRequest): Promise<HostPressureResult>;
}
