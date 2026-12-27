/**
 * RecordHostThrottleShadowPort: record one raw host-throttle shadow row per lane host.
 *
 * The pass observes, never decides: it reads each host's pressure and the counts the conductor
 * would work with, appends one row per host to the shadow journal, and changes no run, reservation
 * or attempt. The request and every dependency answer are decoded once at the boundary into a
 * frozen schema-validated value, and every later read uses the decoded value.
 */

import type { HostPressureRequest } from '../out/HostPressurePort.out-port.js';

/** One lane host to sample. `configuredMaxLanes` is the caller's fixed cap, copied onto the row. */
export interface RecordHostThrottleShadowHost {
  readonly hostName: string;
  readonly configuredMaxLanes: number;
  readonly pressure: HostPressureRequest;
}

export interface RecordHostThrottleShadowRequest {
  /** At most eight hosts, no duplicate names; one row is recorded for each timely host. */
  readonly hosts: readonly RecordHostThrottleShadowHost[];
  /** A zoned ISO time the caller supplies for every row; never read from a clock. */
  readonly nowIso: string;
  /** Overall deadline in milliseconds: default 5000, at most 30000. */
  readonly deadlineMs?: number;
}

export type RecordHostThrottleShadowRefusalCode = 'invalid-request';

export type RecordHostThrottleShadowResult =
  | {
      readonly outcome: 'recorded';
      /** Rows the journal accepted. */
      readonly appended: number;
      /** Hosts with an unavailable or late probe; a late probe gets no row and is counted only here. */
      readonly unavailable: number;
      /** Hosts whose probe never started because the time had run out; says nothing about the host. */
      readonly notSampled: number;
      /** Host rows whose append was refused, threw or never started; never retried. */
      readonly appendRefused: number;
      /** Host rows whose append was unanswered at the deadline: the row may still be stored. */
      readonly appendUnknown: number;
    }
  | { readonly outcome: 'refused'; readonly reasonCode: RecordHostThrottleShadowRefusalCode };

export interface RecordHostThrottleShadowPort {
  recordHostThrottleShadow(request: RecordHostThrottleShadowRequest): Promise<RecordHostThrottleShadowResult>;
}
