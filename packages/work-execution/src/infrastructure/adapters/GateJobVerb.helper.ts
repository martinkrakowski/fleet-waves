/**
 * The gate read verbs (`gate.poll`, `gate.list`) as the detached gate jobs use them: each call is
 * decoded and bounded here, and every failure is a value (never a throw), so the caller can choose
 * between a typed refusal, an ssh fallback and a pass.
 */

import {
  GATE_JOB_REF_PATTERN,
  decodeGateListResult,
  decodeGatePollResult,
  decodeGateStartResult,
  type GatePollResult,
  type HostdErrorCode,
  type JsonObject,
} from '@fleet/hostd-protocol';

import type { HostVerbs } from './HostVerbs.helper.js';

/** One listed job in the shape the detached gate jobs report. */
export interface GateVerbListing {
  readonly jobRef: string;
  readonly state: 'running' | 'finished' | 'timed-out' | 'died' | 'lost';
  readonly startedAtSec: number;
  readonly deadlineSec: number;
  readonly runId: string | null;
}

export type GatePollVerbOutcome =
  | { readonly kind: 'ok'; readonly result: GatePollResult }
  | { readonly kind: 'refusal'; readonly code: HostdErrorCode }
  | { readonly kind: 'transport'; readonly reason: string };

/** The outcome of a `gate.start` call: the same three kinds as a poll. */
export type GateStartVerbOutcome = GatePollVerbOutcome;

export type GateListVerbOutcome =
  | { readonly kind: 'ok'; readonly jobs: readonly GateVerbListing[]; readonly skipped: number }
  | { readonly kind: 'refusal'; readonly code: HostdErrorCode }
  | { readonly kind: 'transport'; readonly reason: string };

/** Epoch seconds below this are plausible; the ssh script's own lines carry at most 12 digits. */
const MAX_EPOCH_SECONDS = 1e12;
const RUN_ID_HEX = /^[0-9a-f]{64}$/;
/** The agent cuts a listing silently at this many entries, so a list this long may be truncated. */
const LIST_TRUNCATION_BOUND = 512;

function transport(reason: string): { readonly kind: 'transport'; readonly reason: string } {
  return { kind: 'transport', reason };
}

export async function pollGateJobOverVerb(verbs: HostVerbs, jobRef: string): Promise<GatePollVerbOutcome> {
  try {
    const answer = await verbs.verb('gate.poll', { jobRef });
    if (answer.ok) {
      const decoded = decodeGatePollResult(answer.result);
      if (!decoded.ok) return transport('malformed gate.poll result');
      const { start, deadline, ended } = decoded.value;
      if ([start, deadline, ended].some((n) => n !== null && n >= MAX_EPOCH_SECONDS)) {
        return transport('implausible gate.poll timestamp');
      }
      return { kind: 'ok', result: decoded.value };
    }
    if (answer.kind === 'refusal') return { kind: 'refusal', code: answer.code };
    return transport(answer.reason);
  } catch {
    return transport('gate.poll call failed');
  }
}

/**
 * The write verb that starts one detached gate job. It carries the driver fence as the request epoch and is
 * called exactly once: a write is never retried here, and a lost answer is a transport outcome.
 */
export async function startGateJobOverVerb(
  verbs: HostVerbs,
  args: JsonObject,
  epoch: number,
): Promise<GateStartVerbOutcome> {
  try {
    const answer = await verbs.verb('gate.start', args, epoch);
    if (answer.ok) {
      const decoded = decodeGateStartResult(answer.result);
      if (!decoded.ok) return transport('malformed gate.start result');
      const { start, deadline, ended } = decoded.value;
      if ([start, deadline, ended].some((n) => n !== null && n >= MAX_EPOCH_SECONDS)) {
        return transport('implausible gate.start timestamp');
      }
      return { kind: 'ok', result: decoded.value };
    }
    if (answer.kind === 'refusal') return { kind: 'refusal', code: answer.code };
    return transport(answer.reason);
  } catch {
    return transport('gate.start call failed');
  }
}

export async function listGateJobsOverVerb(
  verbs: HostVerbs,
  prefixes: readonly string[],
): Promise<GateListVerbOutcome> {
  try {
    const answer = await verbs.verb('gate.list', { prefixes: [...prefixes] });
    if (answer.ok) {
      const decoded = decodeGateListResult(answer.result);
      if (!decoded.ok) return transport('malformed gate.list result');
      if (decoded.value.truncated) return transport('gate.list result is truncated');
      const entries = decoded.value.entries;
      if (entries.length >= LIST_TRUNCATION_BOUND) return transport('gate.list result may be truncated');
      const jobs: GateVerbListing[] = [];
      for (const entry of entries) {
        if (
          !GATE_JOB_REF_PATTERN.test(entry.jobRef) ||
          (entry.runId !== null && !RUN_ID_HEX.test(entry.runId)) ||
          entry.start >= MAX_EPOCH_SECONDS ||
          entry.deadline >= MAX_EPOCH_SECONDS
        ) {
          return transport('implausible gate.list entry');
        }
        jobs.push({
          jobRef: entry.jobRef,
          state: entry.state,
          startedAtSec: entry.start,
          deadlineSec: entry.deadline,
          runId: entry.runId,
        });
      }
      return { kind: 'ok', jobs, skipped: decoded.value.skipped };
    }
    if (answer.kind === 'refusal') return { kind: 'refusal', code: answer.code };
    return transport(answer.reason);
  } catch {
    return transport('gate.list call failed');
  }
}
