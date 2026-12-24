// @generated inbound contract scaffold — refined.
/**
 * LifecycleStatusPort reports, read-only, whether the installation is
 * draining, the last lifecycle operation of each scope and whether the killall
 * halt and the conductor halt are set. A source that cannot be read is
 * unknown, never clear. No reason text of any record crosses the port.
 */

import type {
  LifecycleOperationKind,
  LifecycleOperationStatus,
  LifecycleScope,
} from '../../../domain/lifecycle-operation.js';

export type LifecycleDrainStatus =
  | { readonly state: 'clear' }
  | {
      readonly state: 'draining';
      readonly scope: LifecycleScope;
      readonly operationId: string;
      readonly writtenAtIso: string;
    }
  | { readonly state: 'unknown' };

export interface LifecycleOperationSummary {
  readonly scope: LifecycleScope;
  readonly operationId: string;
  readonly kind: LifecycleOperationKind;
  readonly status: LifecycleOperationStatus;
  readonly startedAtIso: string;
  readonly stepsWithoutResult: number;
}

export type LifecycleHaltStatus = 'clear' | 'halted' | 'unknown';

export type LifecycleStatusSource = 'drain' | 'operations' | 'killallHalt' | 'conductorHalt';

export type LifecycleStatusResult = (
  | { readonly outcome: 'completed'; readonly exitCode: 0 }
  | { readonly outcome: 'unknown'; readonly exitCode: 1 }
) & {
  readonly drain: LifecycleDrainStatus;
  /** The last operation of each scope, in scope order; null when the operations cannot be read. */
  readonly operations: readonly LifecycleOperationSummary[] | null;
  readonly killallHalt: LifecycleHaltStatus;
  readonly conductorHalt: LifecycleHaltStatus;
  /** The names of the fields above that are unknown, in that order. */
  readonly unreadable: readonly LifecycleStatusSource[];
};

export interface LifecycleStatusPort {
  /** Never throws for a source that cannot be read; never writes. */
  readStatus(): Promise<LifecycleStatusResult>;
}
