/**
 * The state and enum types of the run wire envelopes, their allowed values,
 * and the small field readers. A reader answers `undefined` for a value it
 * cannot read, never a default.
 */

import { isRecord } from "../../lib/attempt-wire";

/** The halt states a board or detail read reports. */
export type RunsHaltState = "clear" | "halted" | "unreadable";

/** The tool a seat ran on. */
export type RunSeatTool = "opencode" | "agy";

/** The stop modes a run may be stopped with (null when not stopping). */
export type RunStopModeView = "graceful" | "force";

/** The key kinds a run-journal entry can project to. */
export type RunJournalKeyKind =
  | "step"
  | "stop"
  | "resume"
  | "request"
  | "reaper"
  | "merge";

/** The steps a run key can name. */
export type RunKeyStep =
  | "prepare"
  | "dispatch"
  | "stop"
  | "collect"
  | "receive"
  | "gate"
  | "brief-check"
  | "code-review"
  | "pre-merge"
  | "accept"
  | "open-pr"
  | "push"
  | "merge"
  | "premerge"
  | "merge-enqueue"
  | "ci"
  | "park"
  | "reconcile";

/** The kinds a run-journal entry can carry. */
export type RunJournalEntryKind = "intent" | "result" | "conduct";

/** The outcomes a run-journal result can report. */
export type RunJournalOutcome =
  | "completed"
  | "refused"
  | "not-started"
  | "cancelled-unstarted"
  | "reconciled"
  | "overtaken"
  | "dry-run"
  | "ambiguous"
  | "uncertain";

/** The park classes a parked record can carry. */
export type RunParkClass =
  | "transport-busy"
  | "minor-only-fail"
  | "gate-outside-owned"
  | "blocker"
  | "step-refused"
  | "other";

/** Every state a lane run can be in. */
export type RunState =
  | "ready"
  | "dispatching"
  | "running"
  | "seat-failed"
  | "collecting"
  | "gating"
  | "brief-check"
  | "code-review"
  | "fixing"
  | "accepting"
  | "awaiting-premerge"
  | "opening-pr"
  | "pushing"
  | "watching-ci"
  | "merging"
  | "merged"
  | "stopped"
  | "parked";

export const RUN_STATES: readonly string[] = [
  "ready",
  "dispatching",
  "running",
  "seat-failed",
  "collecting",
  "gating",
  "brief-check",
  "code-review",
  "fixing",
  "accepting",
  "awaiting-premerge",
  "opening-pr",
  "pushing",
  "watching-ci",
  "merging",
  "merged",
  "stopped",
  "parked",
];

export const HALT_STATES: readonly string[] = ["clear", "halted", "unreadable"];
export const SEAT_TOOLS: readonly string[] = ["opencode", "agy"];
export const STOP_MODES: readonly string[] = ["graceful", "force"];
export const PARK_CLASSES: readonly string[] = [
  "transport-busy",
  "minor-only-fail",
  "gate-outside-owned",
  "blocker",
  "step-refused",
  "other",
];
/** The park reasons a parked record can carry (mirrors LANE_RUN_PARK_REASONS). */
export const PARK_REASONS: readonly string[] = [
  "one-way-door",
  "seat-plan-exhausted",
  "fix-seats-exhausted",
  "blocker-after-round-2",
  "ambiguous",
  "artifacts-unsealed",
  "cost-ceiling",
  "ci-failed-no-rounds",
  "branch-behind",
  "review-seat-unavailable",
  "escalation-seat-unavailable",
  "halted",
  "stop-unconfirmed",
  "stop-refused",
  "acceptance-rejected",
  "step-refused",
  "owner-merge",
  "fix-no-progress",
  "gate-infrastructure",
  "no-worktree",
  "gate-unrelated",
  "base-refresh-needed",
  "base-refresh-conflict",
  "ci-unreadable",
  "intent-key-spent",
  "second-review-unavailable",
  "diff-too-large",
  "receive-refused",
];
export const KEY_KINDS: readonly string[] = [
  "step",
  "stop",
  "resume",
  "request",
  "reaper",
  "merge",
];
export const KEY_STEPS: readonly string[] = [
  "prepare",
  "dispatch",
  "stop",
  "collect",
  "receive",
  "gate",
  "brief-check",
  "code-review",
  "pre-merge",
  "accept",
  "open-pr",
  "push",
  "merge",
  "premerge",
  "merge-enqueue",
  "ci",
  "park",
  "reconcile",
];
export const JOURNAL_KINDS: readonly string[] = ["intent", "result", "conduct"];
export const JOURNAL_OUTCOMES: readonly string[] = [
  "completed",
  "refused",
  "not-started",
  "cancelled-unstarted",
  "reconciled",
  "overtaken",
  "dry-run",
  "ambiguous",
  "uncertain",
];
export const RECONCILIATIONS: readonly string[] = ["unread", "ambiguous"];

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function parseString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  return parseString(value);
}

export function parseNullableNumber(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === "number" ? value : undefined;
}

export function enumOrNull(
  value: unknown,
  allowed: readonly string[],
): string | null | undefined {
  const parsed = parseNullableString(value);
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed !== null && !allowed.includes(parsed)) {
    return undefined;
  }
  return parsed;
}

export function enumOf(value: unknown, allowed: readonly string[]): string | undefined {
  const parsed = parseString(value);
  if (parsed === undefined || !allowed.includes(parsed)) {
    return undefined;
  }
  return parsed;
}

/** An array of objects with no holes and no non-object members. */
export function isRecordArray(value: unknown): value is Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value) || !isRecord(value[index])) {
      return false;
    }
  }
  return true;
}

export function parseTier(value: unknown): 1 | 2 | undefined {
  if (value === 1 || value === 2) {
    return value;
  }
  return undefined;
}

export function parseStopModeOrNull(value: unknown): RunStopModeView | null | undefined {
  return enumOrNull(value, STOP_MODES) as RunStopModeView | null | undefined;
}

export function parseStateOrNull(value: unknown): RunState | null | undefined {
  return enumOrNull(value, RUN_STATES) as RunState | null | undefined;
}

export function parseKeyStepOrNull(value: unknown): RunKeyStep | null | undefined {
  return enumOrNull(value, KEY_STEPS) as RunKeyStep | null | undefined;
}
