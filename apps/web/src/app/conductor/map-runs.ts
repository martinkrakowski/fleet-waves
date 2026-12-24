/**
 * Pure mapping from the `GET /v1/runs` and `GET /v1/runs/:id` wire envelopes
 * to the Conductor run board and run detail views. The envelope is untrusted:
 * every listed field must be present with the right primitive type and enum
 * value; one malformed field refuses the whole envelope so the page reports
 * the read as unexpected instead of trusting a shape it cannot read. Unknown
 * extra fields are ignored (the API may add fields).
 */

import { isRecord } from "../../lib/attempt-wire";
import { parseJournalList, type RunJournalEntryView } from "./map-run-journal";
import {
  HALT_STATES,
  KEY_KINDS,
  KEY_STEPS,
  PARK_CLASSES,
  PARK_REASONS,
  RECONCILIATIONS,
  RUN_STATES,
  SEAT_TOOLS,
  enumOf,
  isNonNegativeInteger,
  isRecordArray,
  parseKeyStepOrNull,
  parseNullableNumber,
  parseNullableString,
  parseStopModeOrNull,
  parseString,
  parseTier,
  type RunJournalKeyKind,
  type RunKeyStep,
  type RunParkClass,
  type RunSeatTool,
  type RunState,
  type RunStopModeView,
  type RunsHaltState,
} from "./map-runs-fields";

export type { RunJournalEntryView } from "./map-run-journal";
export type {
  RunJournalEntryKind,
  RunJournalKeyKind,
  RunJournalOutcome,
  RunKeyStep,
  RunParkClass,
  RunSeatTool,
  RunState,
  RunStopModeView,
  RunsHaltState,
} from "./map-runs-fields";

/** A base branch is `main` or `chain/<name>` of lowercase-dash segments. */
const BASE_BRANCH_MAIN = /^main$/;
const BASE_BRANCH_CHAIN = /^chain\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BASE_BRANCH_MAX_LENGTH = 200;
export interface RunSeatSummaryView {
  readonly seatId: string;
  readonly model: string;
  readonly tool: RunSeatTool;
  readonly seatIndex: number;
  readonly variant: string | null;
}

export interface RunSeatsByRoleView {
  readonly "first-pass": RunSeatSummaryView | null;
  readonly fix: RunSeatSummaryView | null;
  readonly review: RunSeatSummaryView | null;
}

export interface RunParkedView {
  readonly reason: string;
  readonly qualifier: string | null;
  readonly parkedFrom: RunState;
  readonly questionId: string | null;
  readonly findingCount: number | null;
  readonly class: RunParkClass;
}

export interface RunLeaseView {
  readonly holderId: string | null;
  readonly fence: number;
  readonly leaseUntilIso: string;
  readonly lapsed: boolean;
}

export interface RunWouldActView {
  readonly entryId: string;
  readonly keyKind: RunJournalKeyKind;
  readonly step: RunKeyStep | null;
  readonly round: number | null;
  readonly recordedAtIso: string;
  readonly reasonCode: string | null;
  readonly detail: string | null;
}

/** The read-only board view of one lane run, as the wire card carries it. */
export interface RunCardView {
  readonly runId: string;
  readonly workOrderId: string;
  readonly baseBranch: string;
  readonly tier: 1 | 2;
  readonly state: RunState;
  readonly round: number;
  readonly revision: number;
  readonly seatPlanRef: string;
  readonly cursors: {
    readonly "first-pass": number | null;
    readonly fix: number | null;
    readonly review: number | null;
  };
  readonly seatsByRole: RunSeatsByRoleView;
  readonly prNumber: number | null;
  readonly parked: RunParkedView | null;
  readonly parkDetail: string | null;
  readonly parkCount: number;
  readonly stopMode: RunStopModeView | null;
  readonly stopRequestedAtIso: string | null;
  readonly pendingIntent: {
    readonly step: RunKeyStep;
    readonly reconciliation: "unread" | "ambiguous";
  } | null;
  readonly latestAttemptId: string | null;
  readonly attemptCount: number;
  readonly lease: RunLeaseView | null;
  readonly wouldAct: readonly RunWouldActView[];
  readonly wouldActTruncated: boolean;
}

/** The read-only board view: halt marker, driver lease, run cards. */
export interface RunsBoardView {
  readonly halt: RunsHaltState;
  readonly driverLeaseLapsed: boolean | null;
  readonly runs: readonly RunCardView[];
  readonly runsTruncated: boolean;
}

function parseSeat(value: unknown): RunSeatSummaryView | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const seatId = parseString(value.seatId);
  const model = parseString(value.model);
  const tool = enumOf(value.tool, SEAT_TOOLS);
  const variant = parseNullableString(value.variant);
  if (
    seatId === undefined ||
    model === undefined ||
    tool === undefined ||
    variant === undefined ||
    !isNonNegativeInteger(value.seatIndex)
  ) {
    return undefined;
  }
  return {
    seatId,
    model,
    tool: tool as RunSeatTool,
    seatIndex: value.seatIndex,
    variant,
  };
}

function parseSeatsByRole(value: unknown): RunSeatsByRoleView | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const firstPass = parseSeat(value["first-pass"]);
  const fix = parseSeat(value.fix);
  const review = parseSeat(value.review);
  if (firstPass === undefined || fix === undefined || review === undefined) {
    return undefined;
  }
  return { "first-pass": firstPass, fix, review };
}

/**
 * A declared base branch: the string `main`, or `chain/<name>` where name is
 * one or more `[a-z0-9]+` segments separated by single dashes, at most 200
 * characters. Anything else is `undefined`, never a default.
 */
function parseBaseBranchValue(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > BASE_BRANCH_MAX_LENGTH) {
    return undefined;
  }
  if (BASE_BRANCH_MAIN.test(value) || BASE_BRANCH_CHAIN.test(value)) {
    return value;
  }
  return undefined;
}

function parseParked(value: unknown): RunParkedView | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const reason = enumOf(value.reason, PARK_REASONS);
  const qualifier = parseNullableString(value.qualifier);
  const parkedFrom = enumOf(value.parkedFrom, RUN_STATES) as
    | RunState
    | undefined;
  const questionId = parseNullableString(value.questionId);
  const findingCount = parseNullableNumber(value.findingCount);
  const parkClass = enumOf(value.class, PARK_CLASSES);
  if (
    reason === undefined ||
    qualifier === undefined ||
    parkedFrom === undefined ||
    questionId === undefined ||
    findingCount === undefined ||
    parkClass === undefined
  ) {
    return undefined;
  }
  return {
    reason,
    qualifier,
    parkedFrom,
    questionId,
    findingCount,
    class: parkClass as RunParkClass,
  };
}

function parseLease(value: unknown): RunLeaseView | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const holderId = parseNullableString(value.holderId);
  const leaseUntilIso = parseString(value.leaseUntilIso);
  if (
    holderId === undefined ||
    leaseUntilIso === undefined ||
    !isNonNegativeInteger(value.fence) ||
    typeof value.lapsed !== "boolean"
  ) {
    return undefined;
  }
  return {
    holderId,
    fence: value.fence,
    leaseUntilIso,
    lapsed: value.lapsed,
  };
}

function parseWouldActEntry(
  value: unknown,
): RunWouldActView | null {
  if (!isRecord(value)) {
    return null;
  }
  const entryId = parseString(value.entryId);
  const keyKind = enumOf(value.keyKind, KEY_KINDS) as
    | RunJournalKeyKind
    | undefined;
  const step = parseKeyStepOrNull(value.step);
  const round = parseNullableNumber(value.round);
  const recordedAtIso = parseString(value.recordedAtIso);
  const reasonCode = parseNullableString(value.reasonCode);
  const detail = parseNullableString(value.detail);
  if (
    entryId === undefined ||
    keyKind === undefined ||
    step === undefined ||
    round === undefined ||
    recordedAtIso === undefined ||
    reasonCode === undefined ||
    detail === undefined ||
    (round !== null && !Number.isInteger(round))
  ) {
    return null;
  }
  return {
    entryId,
    keyKind,
    step,
    round,
    recordedAtIso,
    reasonCode,
    detail,
  };
}

function parsePendingIntent(
  value: unknown,
): { step: RunKeyStep; reconciliation: "unread" | "ambiguous" } | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const step = enumOf(value.step, KEY_STEPS) as RunKeyStep | undefined;
  const reconciliation = enumOf(
    value.reconciliation,
    RECONCILIATIONS,
  ) as "unread" | "ambiguous" | undefined;
  if (step === undefined || reconciliation === undefined) {
    return undefined;
  }
  return { step, reconciliation };
}

function parseCardScalars(
  value: Record<string, unknown>,
):
  | {
      readonly runId: string;
      readonly workOrderId: string;
      readonly baseBranch: string;
      readonly tier: 1 | 2;
      readonly state: RunState;
      readonly seatPlanRef: string;
    }
  | null {
  const runId = parseString(value.runId);
  const workOrderId = parseString(value.workOrderId);
  const baseBranch = parseBaseBranchValue(value.baseBranch);
  const seatPlanRef = parseString(value.seatPlanRef);
  if (
    runId === undefined ||
    workOrderId === undefined ||
    baseBranch === undefined ||
    seatPlanRef === undefined
  ) {
    return null;
  }
  const tier = parseTier(value.tier);
  const state = enumOf(value.state, RUN_STATES) as RunState | undefined;
  if (tier === undefined || state === undefined) {
    return null;
  }
  return { runId, workOrderId, baseBranch, tier, state, seatPlanRef };
}

function parseCardOptionalScalars(
  value: Record<string, unknown>,
):
  | {
      readonly prNumber: number | null;
      readonly parkDetail: string | null;
      readonly stopMode: RunStopModeView | null;
      readonly stopRequestedAtIso: string | null;
      readonly latestAttemptId: string | null;
    }
  | null {
  const prNumber = parseNullableNumber(value.prNumber);
  const parkDetail = parseNullableString(value.parkDetail);
  const stopMode = parseStopModeOrNull(value.stopMode);
  const stopRequestedAtIso = parseNullableString(value.stopRequestedAtIso);
  const latestAttemptId = parseNullableString(value.latestAttemptId);
  if (
    prNumber === undefined ||
    parkDetail === undefined ||
    stopMode === undefined ||
    stopRequestedAtIso === undefined ||
    latestAttemptId === undefined
  ) {
    return null;
  }
  return { prNumber, parkDetail, stopMode, stopRequestedAtIso, latestAttemptId };
}

function parseCardCounts(
  value: Record<string, unknown>,
):
  | {
      readonly round: number;
      readonly revision: number;
      readonly parkCount: number;
      readonly attemptCount: number;
      readonly wouldActTruncated: boolean;
    }
  | null {
  const revision = parseNullableNumber(value.revision);
  if (
    revision === null ||
    !isNonNegativeInteger(revision) ||
    !isNonNegativeInteger(value.round) ||
    !isNonNegativeInteger(value.parkCount) ||
    !isNonNegativeInteger(value.attemptCount) ||
    typeof value.wouldActTruncated !== "boolean"
  ) {
    return null;
  }
  return {
    round: value.round,
    revision,
    parkCount: value.parkCount,
    attemptCount: value.attemptCount,
    wouldActTruncated: value.wouldActTruncated,
  };
}

function parseCursors(
  value: unknown,
):
  | {
      readonly "first-pass": number | null;
      readonly fix: number | null;
      readonly review: number | null;
    }
  | null {
  if (!isRecord(value)) {
    return null;
  }
  const firstPass = parseNullableNumber(value["first-pass"]);
  const fix = parseNullableNumber(value.fix);
  const review = parseNullableNumber(value.review);
  if (
    firstPass === undefined ||
    fix === undefined ||
    review === undefined
  ) {
    return null;
  }
  return { "first-pass": firstPass, fix, review };
}

function parseWouldActList(
  value: unknown,
): RunWouldActView[] | null {
  if (!isRecordArray(value)) {
    return null;
  }
  const entries: RunWouldActView[] = [];
  for (const item of value) {
    const parsed = parseWouldActEntry(item);
    if (parsed === null) {
      return null;
    }
    entries.push(parsed);
  }
  return entries;
}

export function parseRunCard(value: unknown): RunCardView | null {
  if (!isRecord(value)) {
    return null;
  }
  const scalars = parseCardScalars(value);
  if (scalars === null) {
    return null;
  }
  const optional = parseCardOptionalScalars(value);
  if (optional === null) {
    return null;
  }
  const counts = parseCardCounts(value);
  if (counts === null) {
    return null;
  }
  const cursors = parseCursors(value.cursors);
  if (cursors === null) {
    return null;
  }
  const seatsByRole = parseSeatsByRole(value.seatsByRole);
  if (seatsByRole === undefined) {
    return null;
  }
  const parked = parseParked(value.parked);
  if (parked === undefined) {
    return null;
  }
  const pendingIntent = parsePendingIntent(value.pendingIntent);
  if (pendingIntent === undefined) {
    return null;
  }
  const lease = parseLease(value.lease);
  if (lease === undefined) {
    return null;
  }
  const wouldAct = parseWouldActList(value.wouldAct);
  if (wouldAct === null) {
    return null;
  }
  return {
    runId: scalars.runId,
    workOrderId: scalars.workOrderId,
    baseBranch: scalars.baseBranch,
    tier: scalars.tier,
    state: scalars.state,
    round: counts.round,
    revision: counts.revision,
    seatPlanRef: scalars.seatPlanRef,
    cursors,
    seatsByRole,
    prNumber: optional.prNumber,
    parked,
    parkDetail: optional.parkDetail,
    parkCount: counts.parkCount,
    stopMode: optional.stopMode,
    stopRequestedAtIso: optional.stopRequestedAtIso,
    pendingIntent,
    latestAttemptId: optional.latestAttemptId,
    attemptCount: counts.attemptCount,
    lease,
    wouldAct,
    wouldActTruncated: counts.wouldActTruncated,
  };
}

function parseEnvelope(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value) || value.code !== "OK") {
    return null;
  }
  return isRecord(value.result) ? value.result : null;
}

function parseRunsList(value: unknown): RunCardView[] | null {
  if (!isRecordArray(value)) {
    return null;
  }
  const runs: RunCardView[] = [];
  for (const card of value) {
    const parsed = parseRunCard(card);
    if (parsed === null) {
      return null;
    }
    runs.push(parsed);
  }
  return runs;
}

/**
 * `GET /v1/runs`: a listed board, an unknown store outcome with its reason,
 * or `null` when the envelope is malformed (never a guessed board).
 */
export function parseRunsBoardEnvelope(
  value: unknown,
):
  | { readonly kind: "listed"; readonly board: RunsBoardView }
  | { readonly kind: "unknown"; readonly reason: string }
  | null {
  const result = parseEnvelope(value);
  if (result === null) {
    return null;
  }
  const outcome = parseString(result.outcome);
  if (outcome === "unknown") {
    const reason = parseString(result.reason);
    return typeof reason !== "string"
      ? null
      : { kind: "unknown", reason };
  }
  if (outcome !== "listed") {
    return null;
  }
  const schedule = result.schedule;
  if (!isRecord(schedule)) {
    return null;
  }
  const halt = enumOf(schedule.halt, HALT_STATES) as
    | RunsHaltState
    | undefined;
  const driverLeaseLapsed = schedule.driverLeaseLapsed;
  if (
    halt === undefined ||
    (driverLeaseLapsed !== null && typeof driverLeaseLapsed !== "boolean")
  ) {
    return null;
  }
  const runs = parseRunsList(result.runs);
  if (runs === null || typeof result.runsTruncated !== "boolean") {
    return null;
  }
  return {
    kind: "listed",
    board: {
      halt,
      driverLeaseLapsed: driverLeaseLapsed as boolean | null,
      runs,
      runsTruncated: result.runsTruncated,
    },
  };
}

/** The parsed `GET /v1/runs/:id` view: listed, not-found, or unknown. */
export type RunDetailParsed =
  | {
      readonly outcome: "listed";
      readonly halt: RunsHaltState;
      readonly driverLeaseLapsed: boolean | null;
      readonly run: RunCardView;
      readonly journal: readonly RunJournalEntryView[];
      readonly journalTruncated: boolean;
    }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "unknown"; readonly reason: string };

/**
 * `GET /v1/runs/:id`: a listed run with its journal, a not-found answer, an
 * unknown store outcome with its reason, or `null` when the envelope is
 * malformed (never a guessed run).
 */
export function parseRunDetailEnvelope(value: unknown): RunDetailParsed | null {
  const result = parseEnvelope(value);
  if (result === null) {
    return null;
  }
  const outcome = parseString(result.outcome);
  if (outcome === "not-found") {
    return { outcome: "not-found" };
  }
  if (outcome === "unknown") {
    const reason = parseString(result.reason);
    return typeof reason !== "string"
      ? null
      : { outcome: "unknown", reason };
  }
  if (outcome !== "listed") {
    return null;
  }
  const halt = enumOf(result.halt, HALT_STATES) as RunsHaltState | undefined;
  const driverLeaseLapsed = result.driverLeaseLapsed;
  if (
    halt === undefined ||
    (driverLeaseLapsed !== null && typeof driverLeaseLapsed !== "boolean")
  ) {
    return null;
  }
  const run = parseRunCard(result.run);
  if (run === null) {
    return null;
  }
  const journal = parseJournalList(result.journal);
  if (journal === null || typeof result.journalTruncated !== "boolean") {
    return null;
  }
  return {
    outcome: "listed",
    halt,
    driverLeaseLapsed: driverLeaseLapsed as boolean | null,
    run,
    journal,
    journalTruncated: result.journalTruncated,
  };
}
