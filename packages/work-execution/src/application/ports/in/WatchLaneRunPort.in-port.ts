/**
 * WatchLaneRunPort: one bounded read of a lane run's redacted output stream
 * after a cursor. A missing run, an expired cursor, an unreadable stream and an
 * exhausted call budget are each their own result and never an empty `ok`;
 * nothing unknown is treated as success. Lines are redacted before they reach
 * this port's caller, and no input value is echoed into a refusal.
 */
import type { IsProxy } from '@fleet/shared';
import type { LaneStreamTailUnavailableReason } from '../out/LaneStreamTailPort.out-port.js';
import { parseLaneStreamTailRequest } from '../out/LaneStreamTailPort.out-port.js';

export interface WatchLaneRunRequest {
  readonly runId: string;
  readonly cursor?: number;
}

export type WatchLaneRunRefusalReason =
  | 'invalid-request'
  | 'invalid-run-id'
  | 'invalid-cursor'
  | 'invalid-detector';

export type WatchLaneRunResult =
  | {
      readonly outcome: 'ok';
      readonly exitCode: 0;
      readonly lines: readonly string[];
      readonly nextCursor: number;
      readonly eof: boolean;
      readonly redactedCount: number;
    }
  | {
      readonly outcome: 'refused';
      readonly exitCode: 1;
      readonly reasonCode: WatchLaneRunRefusalReason;
    }
  | { readonly outcome: 'not-found'; readonly exitCode: 1 }
  | { readonly outcome: 'cursor-expired'; readonly exitCode: 1; readonly earliestCursor: number }
  | {
      readonly outcome: 'unavailable';
      readonly exitCode: 1;
      readonly reason: LaneStreamTailUnavailableReason;
    }
  | { readonly outcome: 'budget-exhausted'; readonly exitCode: 1 };

export interface WatchLaneRunPort {
  watchLaneRun(request: WatchLaneRunRequest): Promise<WatchLaneRunResult>;
}

export type ParseWatchLaneRunRequestResult =
  | { readonly ok: true; readonly request: WatchLaneRunRequest }
  | { readonly ok: false; readonly reason: WatchLaneRunRefusalReason };

/**
 * Parses an untrusted watch request: the closed key set `runId` and `cursor`,
 * a ULID run id and an optional non-negative safe-integer cursor. The record
 * inspection is the same bounded `snapshotPlainData` read the tail port uses,
 * so the two ports can never disagree on what a valid request is.
 */
export function parseWatchLaneRunRequest(
  raw: unknown,
  isProxy: IsProxy,
): ParseWatchLaneRunRequestResult {
  const parsed = parseLaneStreamTailRequest(raw, isProxy);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  return { ok: true, request: parsed.request };
}
