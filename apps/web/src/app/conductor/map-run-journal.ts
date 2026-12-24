/** The run-journal entry view and its parsers for `GET /v1/runs/:id`. */

import { isRecord } from "../../lib/attempt-wire";
import {
  JOURNAL_KINDS,
  JOURNAL_OUTCOMES,
  KEY_KINDS,
  STOP_MODES,
  enumOf,
  enumOrNull,
  isRecordArray,
  parseKeyStepOrNull,
  parseNullableNumber,
  parseNullableString,
  parseStateOrNull,
  parseString,
  type RunJournalEntryKind,
  type RunJournalKeyKind,
  type RunJournalOutcome,
  type RunKeyStep,
  type RunState,
  type RunStopModeView,
} from "./map-runs-fields";

export interface RunJournalEntryView {
  readonly entryId: string;
  readonly kind: RunJournalEntryKind;
  readonly key: string | null;
  readonly keyKind: RunJournalKeyKind | null;
  readonly step: RunKeyStep | null;
  readonly runId: string | null;
  readonly recordedAtIso: string;
  readonly isWouldAct: boolean;
  readonly mode: RunStopModeView | "commit-pending" | null;
  readonly expectedRevision: number | null;
  readonly mintedId: string | null;
  readonly outcome: RunJournalOutcome | null;
  readonly reasonCode: string | null;
  readonly detail: string | null;
  readonly grantId: string | null;
  readonly state: RunState | null;
}

function parseJournalScalars(value: Record<string, unknown>):
  | {
      readonly entryId: string;
      readonly kind: RunJournalEntryKind;
      readonly recordedAtIso: string;
    }
  | null {
  const entryId = parseString(value.entryId);
  const kind = enumOf(value.kind, JOURNAL_KINDS) as RunJournalEntryKind | undefined;
  const recordedAtIso = parseString(value.recordedAtIso);
  if (
    entryId === undefined ||
    kind === undefined ||
    recordedAtIso === undefined
  ) {
    return null;
  }
  return { entryId, kind, recordedAtIso };
}

function parseJournalOptionals(value: Record<string, unknown>):
  | {
      readonly key: string | null;
      readonly keyKind: RunJournalKeyKind | null;
      readonly step: RunKeyStep | null;
      readonly runId: string | null;
      readonly mode: RunStopModeView | "commit-pending" | null;
      readonly expectedRevision: number | null;
      readonly mintedId: string | null;
      readonly outcome: RunJournalOutcome | null;
      readonly reasonCode: string | null;
      readonly detail: string | null;
      readonly grantId: string | null;
      readonly state: RunState | null;
    }
  | null {
  const key = parseNullableString(value.key);
  const keyKind = enumOrNull(value.keyKind, KEY_KINDS) as
    | RunJournalKeyKind
    | null
    | undefined;
  const step = parseKeyStepOrNull(value.step);
  const runId = parseNullableString(value.runId);
  const mode = enumOrNull(value.mode, [...STOP_MODES, "commit-pending"]) as
    | RunStopModeView
    | "commit-pending"
    | null
    | undefined;
  const expectedRevision = parseNullableNumber(value.expectedRevision);
  const mintedId = parseNullableString(value.mintedId);
  const outcome = enumOrNull(value.outcome, JOURNAL_OUTCOMES) as
    | RunJournalOutcome
    | null
    | undefined;
  const reasonCode = parseNullableString(value.reasonCode);
  const detail = parseNullableString(value.detail);
  const grantId = parseNullableString(value.grantId);
  const state = parseStateOrNull(value.state);
  if (
    key === undefined ||
    keyKind === undefined ||
    step === undefined ||
    runId === undefined ||
    mode === undefined ||
    expectedRevision === undefined ||
    mintedId === undefined ||
    outcome === undefined ||
    reasonCode === undefined ||
    detail === undefined ||
    grantId === undefined ||
    state === undefined
  ) {
    return null;
  }
  return {
    key,
    keyKind,
    step,
    runId,
    mode,
    expectedRevision,
    mintedId,
    outcome,
    reasonCode,
    detail,
    grantId,
    state,
  };
}

function parseJournalEntry(value: unknown): RunJournalEntryView | null {
  if (!isRecord(value)) {
    return null;
  }
  const scalars = parseJournalScalars(value);
  if (scalars === null) {
    return null;
  }
  if (typeof value.isWouldAct !== "boolean") {
    return null;
  }
  const optional = parseJournalOptionals(value);
  if (optional === null) {
    return null;
  }
  if (
    (optional.expectedRevision !== null &&
      !Number.isInteger(optional.expectedRevision)) ||
    (optional.key !== null && optional.key.length === 0)
  ) {
    return null;
  }
  return {
    entryId: scalars.entryId,
    kind: scalars.kind,
    key: optional.key,
    keyKind: optional.keyKind,
    step: optional.step,
    runId: optional.runId,
    recordedAtIso: scalars.recordedAtIso,
    isWouldAct: value.isWouldAct,
    mode: optional.mode,
    expectedRevision: optional.expectedRevision,
    mintedId: optional.mintedId,
    outcome: optional.outcome,
    reasonCode: optional.reasonCode,
    detail: optional.detail,
    grantId: optional.grantId,
    state: optional.state,
  };
}

/** The journal of one run: one malformed entry refuses the whole list. */
export function parseJournalList(value: unknown): RunJournalEntryView[] | null {
  if (!isRecordArray(value)) {
    return null;
  }
  const entries: RunJournalEntryView[] = [];
  for (const entry of value) {
    const parsed = parseJournalEntry(entry);
    if (parsed === null) {
      return null;
    }
    entries.push(parsed);
  }
  return entries;
}
