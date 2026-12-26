/**
 * The tool and agent frozen for a run, and the fix seats a fix attempt cannot run on because of
 * them. A fix override carries no tool and cannot drop an agent, so such a seat is skipped before
 * the dispatch check is reached.
 */
import type { IsProxy } from '@fleet/shared';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { fixSeatExpressible } from '../../../domain/fix-seat-expressibility.js';
import type { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';

/** The pair a fix override has to fit. */
export interface RunAssignment {
  readonly tool: string;
  readonly agent: string;
}

/** Reads the verified frozen manifest of an attempt, or null when there is none. */
export type ReadRunManifest = (latest: AttemptRecord) => Promise<Record<string, unknown> | null>;

const DEFAULT_TOOL = 'opencode';
const MAX_FIELD_LENGTH = 256;
const ASSIGNMENT_KEYS: readonly string[] = ['model', 'variant', 'fallbackModel', 'seatTool', 'agent'];

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The lenient mapping of a manifest's `modelAssignment`, as the dispatch check reads it. */
export function runAssignmentOfManifest(manifest: Record<string, unknown> | null): RunAssignment {
  const raw = manifest?.['modelAssignment'];
  const assignment = isObjectRecord(raw) ? raw : {};
  const tool = trimmedText(assignment['seatTool']);
  return { tool: tool === '' ? DEFAULT_TOOL : tool, agent: trimmedText(assignment['agent']) };
}

/** The same pair read from the run's first attempt; null when it names no tool. */
export function runAssignmentOf(attemptRecords: readonly (AttemptRecord | null)[]): RunAssignment | null {
  const first = attemptRecords[0] ?? null;
  if (first === null) {
    return null;
  }
  const selection = first.seatSelection ?? null;
  const source = selection === null
    ? { tool: first.runner?.kind, agent: first.runner?.agent }
    : { tool: selection.tool, agent: selection.agent };
  const tool = trimmedText(source.tool);
  return tool === '' ? null : { tool, agent: trimmedText(source.agent) };
}

function isOptionalField(assignment: Record<string, unknown>, key: string): boolean {
  const value = Object.hasOwn(assignment, key) ? assignment[key] : undefined;
  return value === undefined || value === null || (typeof value === 'string' && value.length <= MAX_FIELD_LENGTH);
}

/** True when the manifest's `modelAssignment` has the exact bounded shape the pair is read from. */
function hasReadableAssignment(manifest: Record<string, unknown>): boolean {
  const assignment = Object.hasOwn(manifest, 'modelAssignment') ? manifest['modelAssignment'] : undefined;
  if (!isObjectRecord(assignment)) {
    return false;
  }
  const keys = Object.keys(assignment);
  return (
    keys.length <= ASSIGNMENT_KEYS.length &&
    keys.every((key) => ASSIGNMENT_KEYS.includes(key)) &&
    isOptionalField(assignment, 'seatTool') &&
    isOptionalField(assignment, 'agent')
  );
}

/** The first attempt's pair, only when the latest attempt's verified manifest gives the same one. */
export async function confirmedRunAssignment(
  attemptRecords: readonly (AttemptRecord | null)[],
  readManifest: ReadRunManifest,
): Promise<RunAssignment | null> {
  const first = runAssignmentOf(attemptRecords);
  const latest = attemptRecords[attemptRecords.length - 1] ?? null;
  if (first === null || latest === null) {
    return null;
  }
  try {
    const manifest = await readManifest(latest);
    if (manifest === null || !hasReadableAssignment(manifest)) {
      return null;
    }
    const frozen = runAssignmentOfManifest(manifest);
    return frozen.tool === first.tool && frozen.agent === first.agent ? first : null;
  } catch {
    return null;
  }
}

/** The ids of the plan's fix seats the pair refuses; an unread pair refuses none. */
function refusedFixSeatIds(plan: SeatPlan, run: RunAssignment | null, isProxy: IsProxy): readonly string[] {
  if (run === null) {
    return [];
  }
  return plan
    .getSeats('fix')
    .filter((seat) => {
      const facts = { tool: seat.tool ?? null, agent: seat.agent ?? null, variant: seat.variant ?? null };
      return fixSeatExpressible(run, facts, isProxy).kind === 'refused';
    })
    .map((seat) => seat.id);
}

/**
 * The fix seats this run cannot express. The manifest is read only when the first attempt's pair
 * already refuses a seat.
 */
export async function inexpressibleFixSeatIdsOf(
  plan: SeatPlan,
  attemptRecords: readonly (AttemptRecord | null)[],
  readManifest: ReadRunManifest,
  isProxy: IsProxy | undefined,
): Promise<readonly string[]> {
  const detector = isProxy ?? (() => false);
  if (refusedFixSeatIds(plan, runAssignmentOf(attemptRecords), detector).length === 0) {
    return [];
  }
  return refusedFixSeatIds(plan, await confirmedRunAssignment(attemptRecords, readManifest), detector);
}
