/**
 * The pure rule for whether a fix seat can be expressed by the run it would
 * repair. A fix override carries the model, the runner tool and, for an
 * opencode seat, the agent and variant, so a seat may name another tool than
 * the one the run started on. An agy seat can name no agent and no variant,
 * and an opencode seat with no agent cannot replace an opencode assignment
 * that names one.
 *
 * The rule reads unknown and malformed facts without guessing: a run that could
 * not be read is `unknown`, malformed input is `invalid-input`, and neither is
 * ever reported as expressible. No input value is echoed into a result.
 *
 * Hostile input is decoded once through `snapshotPlainData`. Each input is
 * snapshotted once and every later read uses that frozen copy. The cost is
 * O(own keys), with one validation enumeration per input and at most three keys
 * per input. The injected Proxy detector runs before any other operation on
 * each object.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import { parseSeatTool } from './execution-records.js';

/** The two facts that decide whether a fix override can name a seat. */
export interface FixSeatExpressibilityFacts {
  readonly tool?: string | null;
  readonly agent?: string | null;
  readonly variant?: string | null;
}

/** The typed, total outcome of the expressibility rule. */
export type FixSeatExpressibilityResult =
  | { readonly kind: 'expressible' }
  | {
      readonly kind: 'refused';
      readonly reason: 'tool-unsupported' | 'agy-forbids-agent-or-variant' | 'agent-missing';
    }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invalid-input' };

/** Bounds for one three-field facts object. */
export const FIX_SEAT_EXPRESSIBILITY_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 3,
  maxArrayLength: 2,
  maxNodes: 6,
  maxStringLength: 256,
});

const ALLOWED_KEYS: readonly string[] = ['tool', 'agent', 'variant'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const DEFAULT_TOOL = 'opencode';

interface NormalizedFacts {
  readonly tool: string;
  readonly agent: string;
  readonly variant: string;
}

/** True for an absent, null or string field. */
function isOptionalText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

/** Validate and normalize one frozen snapshot without reading the original. */
function normalizedFacts(value: unknown): NormalizedFacts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 3) {
    return null;
  }
  for (const key of keys) {
    if (!ALLOWED_KEYS.includes(key) || POLLUTING_KEYS.includes(key)) {
      return null;
    }
  }
  const rawTool = record['tool'];
  const rawAgent = record['agent'];
  const rawVariant = record['variant'];
  if (!isOptionalText(rawTool) || !isOptionalText(rawAgent) || !isOptionalText(rawVariant)) {
    return null;
  }
  return {
    tool: (rawTool ?? '').trim() || DEFAULT_TOOL,
    agent: (rawAgent ?? '').trim(),
    variant: (rawVariant ?? '').trim(),
  };
}

/** The rule over two readable fact sets. `default` names no variant, which agy accepts. */
function decided(run: NormalizedFacts, seat: NormalizedFacts): FixSeatExpressibilityResult {
  const seatTool = parseSeatTool(seat.tool);
  if (seatTool === undefined || parseSeatTool(run.tool) === undefined) {
    return { kind: 'refused', reason: 'tool-unsupported' };
  }
  if (seatTool === 'agy' && (seat.agent !== '' || (seat.variant !== '' && seat.variant !== 'default'))) {
    return { kind: 'refused', reason: 'agy-forbids-agent-or-variant' };
  }
  if (seatTool === 'opencode' && run.tool === 'opencode' && seat.agent === '' && run.agent !== '') {
    return { kind: 'refused', reason: 'agent-missing' };
  }
  return { kind: 'expressible' };
}

/**
 * Decide whether the fix seat can be expressed by this run.
 *
 * `run: null` is the only unknown state. A non-null run with a missing or
 * blank tool is an `opencode` run, and a missing agent means no agent. The
 * function is total: malformed input and a throwing or missing detector both
 * produce `invalid-input`, never an exception.
 */
export function fixSeatExpressible(
  run: FixSeatExpressibilityFacts | null,
  seat: FixSeatExpressibilityFacts,
  isProxy: IsProxy,
): FixSeatExpressibilityResult {
  const runSnapshot = run === null
    ? null
    : snapshotPlainData(run, isProxy, FIX_SEAT_EXPRESSIBILITY_LIMITS);
  const seatSnapshot = snapshotPlainData(seat, isProxy, FIX_SEAT_EXPRESSIBILITY_LIMITS);
  const normalizedSeat = seatSnapshot.ok ? normalizedFacts(seatSnapshot.value) : null;
  if (normalizedSeat === null) {
    return { kind: 'invalid-input' };
  }
  if (run === null) {
    return { kind: 'unknown' };
  }
  if (runSnapshot === null || !runSnapshot.ok) {
    return { kind: 'invalid-input' };
  }
  const normalizedRun = normalizedFacts(runSnapshot.value);
  if (normalizedRun === null) {
    return { kind: 'invalid-input' };
  }
  return decided(normalizedRun, normalizedSeat);
}
