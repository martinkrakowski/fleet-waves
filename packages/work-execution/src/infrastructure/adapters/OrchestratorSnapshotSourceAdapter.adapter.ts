import type { AttemptRepositoryPort } from "../../application/ports/out/AttemptRepositoryPort.out-port.js";
import type { ConductorHaltPort } from "../../application/ports/out/ConductorHaltPort.out-port.js";
import type { ExecutionJournalPort } from "../../application/ports/out/ExecutionJournalPort.out-port.js";
import type { FindingsLogPort } from "../../application/ports/out/FindingsLogPort.out-port.js";
import type { ForgeReadPort } from "../../application/ports/out/ForgeReadPort.out-port.js";
import type { LanePlanRepositoryPort } from "../../application/ports/out/LanePlanRepositoryPort.out-port.js";
import type { LaneRunJournalPort } from "../../application/ports/out/LaneRunJournalPort.out-port.js";
import type { LaneRunRepositoryPort } from "../../application/ports/out/LaneRunRepositoryPort.out-port.js";
import type { OrchestratorSnapshotSourcePort } from "../../application/ports/out/OrchestratorSnapshotSourcePort.out-port.js";
import type {
  OrchestratorTickJournalPort,
  OrchestratorTickRecord,
} from "../../application/ports/out/OrchestratorTickJournalPort.out-port.js";
import { CRASHED_START_GRACE_MINUTES } from "../../application/ports/in/InspectLaneRunsPort.in-port.js";
import type { AttemptRecord } from "../../domain/execution-records.js";
import {
  laneRunJournalPendingIntent,
  laneRunJournalStopFacts,
  type LaneRunJournalEntryRecord,
} from "../../domain/lane-run-journal.js";
import {
  LANE_RUN_KEY_STEPS,
  LANE_RUN_PARK_REASONS,
  RUN_STOP_REFUSAL_KINDS,
} from "../../domain/lane-run-records.js";
import { isTerminalLaneRunState } from "../../domain/value-objects/LaneRunState.vo.js";
import type { LaneRunRecord } from "../../domain/lane-run-records.js";
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from "../../domain/lane-plan-records.js";
import type {
  OrchestratorSnapshotFinding,
  OrchestratorSnapshotInput,
  OrchestratorSnapshotPendingIntent,
  OrchestratorSnapshotPr,
  OrchestratorSnapshotRun,
  OrchestratorSnapshotUnit,
  OrchestratorSource,
} from "../../domain/orchestrator-snapshot.js";
import {
  aggregateStageTimings,
  runStageTimings,
  stageOfState,
  TIMING_STAGES,
  type TimingStage,
} from "../../domain/stage-timings.js";

/** The most runs handed on: the domain's plain-data bound. Live runs come first, so a cut only drops history. */
const MAX_RUNS = 4096;
const UNKNOWN_STATE = "unknown";
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_OPEN_PULL_REQUESTS = 1000;
const MAX_LABELS_PER_PULL_REQUEST = 64;
const MAX_PLANS = 1000;
const MAX_LANES_PER_PLAN = 300;
const MAX_UNITS = 4096;
const MAX_FINDINGS = 4096;
/** A full page of tick records cannot prove every ack was seen, so it fails closed. */
const MAX_TICK_RECORDS = 4096;
const MAX_ACTIONS_PER_TICK = 1000;
const MAX_RESERVATIONS = 5000;
const MAX_ATTEMPTS = 50_000;
/** The merged-run journal read stays small enough to prove every sample. */
const MAX_MERGED_RUNS = 300;
const MAX_MERGED_JOURNAL_ENTRIES = 2000;
const MIN_STAGE_SAMPLES = 5;
const MIN_STAGE_LIMIT_MINUTES = 30;
const STAGE_WINDOW_HOURS = 24;
const MINUTE_MS = 60_000;
const RUN_ID_PATTERN = /^run-[0-9A-Z]{26}$/;
const MAX_AFTER_REFS = 32;
const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;
const TIER_LABEL_PATTERN = /^tier:\d+$/;
const SAFE_TIER_LABEL_PATTERN = /^tier:[0-2]$/;

/** Required run readers form one source; the optional journal reader leaves its facts unknown. */
export interface OrchestratorSnapshotSourceAdapterOptions {
  readonly runRepo?: Pick<LaneRunRepositoryPort, "list">;
  readonly runJournal?: Pick<LaneRunJournalPort, "listForRuns">;
  readonly halt?: Pick<ConductorHaltPort, "read">;
  readonly executionJournal?: Pick<
    ExecutionJournalPort,
    "listActiveReservations"
  >;
  readonly attemptRepo?: Pick<AttemptRepositoryPort, "listAllAttempts">;
  readonly forgeRead?: Pick<ForgeReadPort, "listOpenPullRequestsByBase">;
  readonly lanePlans?: Pick<LanePlanRepositoryPort, "listLanePlans">;
  readonly findingsLog?: Pick<FindingsLogPort, "listRecentFindings">;
  readonly tickJournal?: Pick<OrchestratorTickJournalPort, "list">;
  readonly baseBranch: string;
  readonly nowIso: () => string;
  readonly retentionDays?: number;
}

interface RunSourceResult {
  readonly runs: readonly OrchestratorSnapshotRun[];
  readonly halt: "clear" | "halted";
  readonly crashedStarts: number;
}

type SnapshotPendingIntent = OrchestratorSnapshotPendingIntent | "none" | null;
type SnapshotStopMode = "graceful" | "force" | "none" | null;

interface RunJournalFacts {
  readonly state: string;
  readonly minutesInState: number | null;
  readonly minutesSinceActivity: number | null;
  readonly pendingIntent: SnapshotPendingIntent;
  readonly stopMode: SnapshotStopMode;
}

interface RunFacts {
  readonly state: string;
  readonly tier: 0 | 1 | 2 | null;
  readonly attemptCount: number | null;
  readonly minutesInState: number | null;
  readonly minutesSinceActivity: number | null;
  readonly stageLimitMinutes: number | null;
  readonly pendingIntent: SnapshotPendingIntent;
  readonly stopMode: SnapshotStopMode;
}

interface JournalBatch {
  readonly entriesByRun: ReadonlyMap<
    string,
    readonly LaneRunJournalEntryRecord[]
  >;
  readonly readable: boolean;
  readonly complete: boolean;
}

interface StageLimitFacts {
  readonly limits: ReadonlyMap<TimingStage, number>;
}

function ownDataProperty(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) {
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function planLaneKey(
  projectId: string,
  planId: string,
  laneId: string,
): string {
  return `${projectId}/${planId}/${laneId}`;
}

function normalizedRetentionDays(value: number | undefined): number {
  if (
    value !== undefined &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_RETENTION_DAYS
  ) {
    return value;
  }
  return DEFAULT_RETENTION_DAYS;
}

function sinceIsoAt(takenAt: string, retentionDays: number): string {
  const takenAtMs = Date.parse(takenAt);
  if (!Number.isFinite(takenAtMs)) {
    return takenAt;
  }
  return new Date(
    takenAtMs - retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();
}

interface LabelFacts {
  readonly labels: readonly string[];
  readonly truncated: boolean;
}

function tierOf(facts: LabelFacts): 0 | 1 | 2 | null {
  const tierLabels = facts.labels.filter((label) =>
    TIER_LABEL_PATTERN.test(label),
  );
  if (tierLabels.length !== 1 || facts.truncated) {
    return null;
  }
  const value = Number(tierLabels[0]!.slice("tier:".length));
  if (value === 0 || value === 1 || value === 2) {
    return value;
  }
  return null;
}

/**
 * Read an optional own data property without invoking an accessor. The seeded
 * forge summary does not require labels, while a refined read may expose them.
 */
function labelFactsOf(summary: object): LabelFacts {
  const value = ownDataProperty(summary, "labels");
  if (!Array.isArray(value)) {
    return { labels: [], truncated: false };
  }
  const labels = (value as readonly unknown[]).slice(
    0,
    MAX_LABELS_PER_PULL_REQUEST,
  );
  const strings: string[] = [];
  for (const label of labels) {
    if (typeof label === "string") {
      strings.push(label);
    }
  }
  return {
    labels: strings,
    truncated: value.length > MAX_LABELS_PER_PULL_REQUEST,
  };
}

function safeLabelsOf(facts: LabelFacts): readonly string[] {
  const safe: string[] = [];
  for (const label of facts.labels) {
    if (SAFE_TIER_LABEL_PATTERN.test(label)) {
      safe.push(label);
    }
  }
  return safe;
}

/** A recorded boolean is authoritative; an absent or accessor-backed value is unknown. */
function ownerHoldOf(record: LaneRunRecord): boolean | null {
  const value = ownDataProperty(record, "ownerHold");
  if (typeof value === "boolean") {
    return value;
  }
  return null;
}

function tierOfRecord(record: LaneRunRecord): 0 | 1 | 2 | null {
  const value = ownDataProperty(record, "tier");
  return value === 0 || value === 1 || value === 2 ? value : null;
}

function attemptCountOf(record: LaneRunRecord): number | null {
  const value = ownDataProperty(record, "attemptIds");
  if (!Array.isArray(value) || value.length > MAX_ATTEMPTS) {
    return null;
  }
  return value.length;
}

const KNOWN_PARK_REASONS: readonly string[] = LANE_RUN_PARK_REASONS;
const KNOWN_PARK_QUALIFIERS: readonly string[] = [
  ...(LANE_RUN_KEY_STEPS as readonly string[]),
  ...RUN_STOP_REFUSAL_KINDS,
];

/**
 * Only the closed park reasons (and a qualifier from its closed lists, joined with a dot) leave
 * the adapter. A park whose reason is not on the list reads `unknown`; no park reads null.
 */
function parkReasonOf(parked: unknown): string | null {
  if (parked === null || parked === undefined) {
    return null;
  }
  if (!isRecord(parked)) {
    return "unknown";
  }
  const reason = ownDataProperty(parked, "reason");
  if (typeof reason !== "string" || !KNOWN_PARK_REASONS.includes(reason)) {
    return "unknown";
  }
  const qualifier = ownDataProperty(parked, "qualifier");
  if (
    typeof qualifier === "string" &&
    KNOWN_PARK_QUALIFIERS.includes(qualifier)
  ) {
    return `${reason}.${qualifier}`;
  }
  return reason;
}

/** A run whose round cannot be read is not mapped: the snapshot type has no unknown round. */
function mapRun(
  record: LaneRunRecord,
  facts: RunFacts,
): OrchestratorSnapshotRun | null {
  const workOrderId = ownDataProperty(record, "workOrderId");
  const round = ownDataProperty(record, "round");
  const prNumber = ownDataProperty(record, "prNumber");
  const parked = ownDataProperty(record, "parked");
  const parkReason = parkReasonOf(parked);
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0) {
    return null;
  }
  return {
    runId: record.runId,
    workOrderId: typeof workOrderId === "string" ? workOrderId : null,
    state: facts.state,
    round,
    parkReason,
    ownerHold: ownerHoldOf(record),
    prNumber: typeof prNumber === "number" ? prNumber : null,
    tier: facts.tier,
    attemptCount: facts.attemptCount,
    minutesInState: facts.minutesInState,
    minutesSinceActivity: facts.minutesSinceActivity,
    stageLimitMinutes: facts.stageLimitMinutes,
    pendingIntent: facts.pendingIntent,
    stopMode: facts.stopMode,
  };
}

/** An item whose number or head cannot be read is not mapped: the caller reports the list incomplete. */
function mapPullRequest(summary: object): OrchestratorSnapshotPr | null {
  const labelFacts = labelFactsOf(summary);
  const labels = safeLabelsOf(labelFacts);
  const number = ownDataProperty(summary, "number");
  const headSha = ownDataProperty(summary, "headSha");
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    typeof headSha !== "string" ||
    !SHA_PATTERN.test(headSha)
  ) {
    return null;
  }
  return {
    number,
    labels,
    headSha,
    tier: tierOf(labelFacts),
    receiptHead: null,
  };
}

function afterRefsResolved(
  lane: PlannedLaneRecord,
  lanesByRef: ReadonlyMap<string, PlannedLaneRecord>,
): boolean {
  if (lane.after.length > MAX_AFTER_REFS) {
    return false;
  }
  for (const ref of lane.after) {
    const dependency = lanesByRef.get(
      planLaneKey(ref.projectId, ref.planId, ref.laneId),
    );
    if (dependency === undefined || dependency.mergedPr === null) {
      return false;
    }
  }
  return true;
}

function mapUnits(
  plans: readonly LanePlanRecord[],
): readonly OrchestratorSnapshotUnit[] {
  const lanesByRef = new Map<string, PlannedLaneRecord>();
  for (const plan of plans) {
    if (plan.lanes.length > MAX_LANES_PER_PLAN) {
      throw new Error("lane plan too large");
    }
    for (const lane of plan.lanes) {
      lanesByRef.set(
        planLaneKey(plan.projectId, plan.planId, lane.laneId),
        lane,
      );
    }
  }

  const units: OrchestratorSnapshotUnit[] = [];
  for (const plan of plans) {
    for (const lane of plan.lanes) {
      if (lane.status === "dropped" || lane.mergedPr !== null) {
        continue;
      }
      const ready =
        lane.status === "planned" && afterRefsResolved(lane, lanesByRef);
      units.push({
        lane: lane.laneId,
        ready,
        hold: lane.status === "deferred",
        // An unknown tier is read as Tier 2: the snapshot type has no unknown tier.
        tier2: lane.tier !== 0 && lane.tier !== 1,
        fableReviewedBrief: false,
      });
    }
  }
  return orderedUnits(units);
}

/** Ready units first, then plan order. More units than the bound make `units` unavailable. */
function orderedUnits(
  units: readonly OrchestratorSnapshotUnit[],
): readonly OrchestratorSnapshotUnit[] {
  const ready = units.filter((unit) => unit.ready);
  const rest = units.filter((unit) => !unit.ready);
  if (units.length > MAX_UNITS) {
    throw new Error("unit list too large");
  }
  return [...ready, ...rest];
}

/** A doctor finding's stable id is its evidence digest; an explicit id wins when present. */
function findingIdOf(finding: object): string | null {
  const explicit = ownDataProperty(finding, "id");
  if (typeof explicit === "string") {
    return explicit;
  }
  const digest = ownDataProperty(finding, "evidenceDigest");
  if (typeof digest === "string") {
    return digest;
  }
  return null;
}

/** The tick journal's order is unstated, so the acks are read newest tick first. */
function ackedFindingIds(
  ticks: readonly OrchestratorTickRecord[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  const newestFirst = [...ticks].sort((a, b) =>
    String(b.startedAt).localeCompare(String(a.startedAt)),
  );
  for (const tick of newestFirst) {
    if (tick.actions.length > MAX_ACTIONS_PER_TICK) {
      // An ack beyond the bound would be missed and its finding would read open.
      throw new Error("tick action list too large");
    }
    for (const action of tick.actions) {
      if (action.kind === "ackFinding" && action.result === "applied") {
        ids.add(action.ref);
      }
    }
  }
  return ids;
}

/** Open findings first, newest first; acked ones follow. An unreadable finding throws. */
function orderedFindings(
  findings: readonly object[],
  ackIds: ReadonlySet<string>,
): readonly OrchestratorSnapshotFinding[] {
  if (!Array.isArray(findings) || findings.length > MAX_FINDINGS) {
    throw new Error("finding list unusable");
  }
  const rows = findings.map((finding) => {
    const id = findingIdOf(finding);
    if (id === null) {
      throw new Error("unreadable finding");
    }
    const digest = ownDataProperty(finding, "evidenceDigest");
    const acked =
      ackIds.has(id) || (typeof digest === "string" && ackIds.has(digest));
    const at = ownDataProperty(finding, "recordedAtIso");
    return { id, acked, at: typeof at === "string" ? at : "" };
  });
  rows.sort((a, b) => {
    if (a.acked !== b.acked) {
      return a.acked ? 1 : -1;
    }
    return b.at.localeCompare(a.at);
  });
  return rows.map(({ id, acked }) => ({ id, acked }));
}

/** The last conduct state of a run; a run with no conduct entry is unknown, never `ready`. */
function conductStateOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (
      entry.kind === "conduct" &&
      entry.runId === runId &&
      entry.state !== null
    ) {
      return entry.state;
    }
  }
  return UNKNOWN_STATE;
}

function unknownJournalFacts(): RunJournalFacts {
  return {
    state: UNKNOWN_STATE,
    minutesInState: null,
    minutesSinceActivity: null,
    pendingIntent: null,
    stopMode: null,
  };
}

function unknownRunFacts(): RunFacts {
  return {
    ...unknownJournalFacts(),
    tier: null,
    attemptCount: null,
    stageLimitMinutes: null,
  };
}

function journalEntriesFor(
  batch: JournalBatch,
  runId: string,
): readonly LaneRunJournalEntryRecord[] | null {
  if (!batch.readable) {
    return null;
  }
  try {
    if (!batch.entriesByRun.has(runId)) {
      return null;
    }
    const entries = batch.entriesByRun.get(runId);
    return Array.isArray(entries) ? entries : null;
  } catch {
    return null;
  }
}

/** The last conduct entry that changed the state, not one that repeated it. */
function changedStateMsOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): number | null {
  let previousState: string | null = null;
  let changedAtMs: number | null = null;
  for (const entry of entries) {
    if (
      entry.kind !== "conduct" ||
      entry.runId !== runId ||
      entry.state === null
    ) {
      continue;
    }
    if (entry.state === previousState) {
      continue;
    }
    previousState = entry.state;
    const recordedAtMs = Date.parse(entry.recordedAtIso);
    changedAtMs = Number.isFinite(recordedAtMs) ? recordedAtMs : null;
  }
  return changedAtMs;
}

function latestActivityMsOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): number | null {
  let latestMs: number | null = null;
  for (const entry of entries) {
    if (entry.runId !== runId) {
      continue;
    }
    const recordedAtMs = Date.parse(entry.recordedAtIso);
    if (!Number.isFinite(recordedAtMs)) {
      return null;
    }
    latestMs = recordedAtMs;
  }
  return latestMs;
}

function elapsedMinutes(
  nowMs: number | null,
  thenMs: number | null,
): number | null {
  if (nowMs === null || thenMs === null || thenMs > nowMs) {
    return null;
  }
  return Math.floor((nowMs - thenMs) / MINUTE_MS);
}

function pendingIntentOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): SnapshotPendingIntent {
  if (!RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  try {
    const intent = laneRunJournalPendingIntent(entries, runId);
    if (intent === null) {
      return "none";
    }
    return {
      step: intent.step,
      reconciliation: intent.reconciliation,
    };
  } catch {
    return null;
  }
}

function stopModeOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): SnapshotStopMode {
  if (!RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  try {
    return laneRunJournalStopFacts(entries, runId).stopMode ?? "none";
  } catch {
    return null;
  }
}

function journalFactsOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  nowMs: number | null,
): RunJournalFacts {
  return {
    state: conductStateOf(entries, runId),
    minutesInState: elapsedMinutes(nowMs, changedStateMsOf(entries, runId)),
    minutesSinceActivity: elapsedMinutes(
      nowMs,
      latestActivityMsOf(entries, runId),
    ),
    pendingIntent: pendingIntentOf(entries, runId),
    stopMode: stopModeOf(entries, runId),
  };
}

function stageLimitOf(
  record: LaneRunRecord,
  state: string,
  limits: StageLimitFacts,
): number | null {
  const parked = ownDataProperty(record, "parked");
  if (parked !== null) {
    return null;
  }
  const stage = stageOfState(state);
  return stage === null ? null : (limits.limits.get(stage) ?? null);
}

function runFactsOf(
  record: LaneRunRecord,
  batch: JournalBatch,
  nowMs: number | null,
  limits: StageLimitFacts,
): RunFacts {
  const entries = journalEntriesFor(batch, record.runId);
  let journalFacts = unknownJournalFacts();
  if (entries !== null) {
    try {
      journalFacts = journalFactsOf(entries, record.runId, nowMs);
    } catch {
      journalFacts = unknownJournalFacts();
    }
  }
  return {
    ...journalFacts,
    tier: tierOfRecord(record),
    attemptCount: attemptCountOf(record),
    stageLimitMinutes: stageLimitOf(record, journalFacts.state, limits),
  };
}

function runFactsByRun(
  records: readonly LaneRunRecord[],
  batch: JournalBatch,
  nowMs: number | null,
  limits: StageLimitFacts,
): ReadonlyMap<string, RunFacts> {
  const facts = new Map<string, RunFacts>();
  for (const record of records) {
    facts.set(record.runId, runFactsOf(record, batch, nowMs, limits));
  }
  return facts;
}

function isJournalMap(
  value: unknown,
): value is ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> {
  try {
    return (
      isRecord(value) &&
      typeof value.get === "function" &&
      typeof value.has === "function"
    );
  } catch {
    return false;
  }
}

function journalBatchComplete(
  records: readonly LaneRunRecord[],
  grouped: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
): boolean {
  try {
    return records.every((record) => Array.isArray(grouped.get(record.runId)));
  } catch {
    return false;
  }
}

function mergedRunIdsOf(
  records: readonly LaneRunRecord[],
  batch: JournalBatch,
  nowIso: string,
): readonly string[] {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    return [];
  }
  const cutoffMs = nowMs - STAGE_WINDOW_HOURS * 60 * MINUTE_MS;
  const mergedRunIds: string[] = [];
  const seenRunIds = new Set<string>();
  for (const record of records) {
    const entries = journalEntriesFor(batch, record.runId);
    if (entries === null) {
      continue;
    }
    const mergedAtIso = runStageTimings(
      entries,
      record.runId,
      nowIso,
    ).mergedAtIso;
    if (mergedAtIso === null) {
      continue;
    }
    const mergedAtMs = Date.parse(mergedAtIso);
    if (
      !Number.isFinite(mergedAtMs) ||
      mergedAtMs < cutoffMs ||
      mergedAtMs > nowMs ||
      seenRunIds.has(record.runId)
    ) {
      continue;
    }
    if (mergedRunIds.length >= MAX_MERGED_RUNS) {
      return [];
    }
    seenRunIds.add(record.runId);
    mergedRunIds.push(record.runId);
  }
  return mergedRunIds;
}

function mergedEntriesById(
  grouped: unknown,
  runIds: readonly string[],
): ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> | null {
  if (!isJournalMap(grouped)) {
    return null;
  }
  const entriesById = new Map<string, readonly LaneRunJournalEntryRecord[]>();
  try {
    for (const runId of runIds) {
      if (!grouped.has(runId)) {
        return null;
      }
      const entries = grouped.get(runId);
      if (
        !Array.isArray(entries) ||
        entries.length > MAX_MERGED_JOURNAL_ENTRIES
      ) {
        return null;
      }
      entriesById.set(runId, entries);
    }
  } catch {
    return null;
  }
  return entriesById;
}

function stageLimitsFromAggregate(
  aggregate: ReturnType<typeof aggregateStageTimings>,
): StageLimitFacts {
  const limits = new Map<TimingStage, number>();
  for (const stage of TIMING_STAGES) {
    const stat = aggregate.stages[stage];
    if (stat.count < MIN_STAGE_SAMPLES || stat.p90Seconds === null) {
      continue;
    }
    const doubledP90 = Math.round((stat.p90Seconds / 60) * 2);
    limits.set(stage, Math.max(MIN_STAGE_LIMIT_MINUTES, doubledP90));
  }
  return { limits };
}

/**
 * Live runs first (an unknown state counts as live), oldest first, then finished runs newest
 * first (run ids sort by time), cut at the bound. A cut only drops finished history: more live
 * runs than the bound make the whole source unavailable instead of dropping one.
 */
function orderedRuns(
  records: readonly LaneRunRecord[],
  factsByRun: ReadonlyMap<string, RunFacts>,
): readonly OrchestratorSnapshotRun[] {
  const live: OrchestratorSnapshotRun[] = [];
  const finished: OrchestratorSnapshotRun[] = [];
  for (const record of records) {
    const facts = factsByRun.get(record.runId) ?? unknownRunFacts();
    const run = mapRun(record, facts);
    if (run === null) {
      throw new Error("unreadable run round");
    }
    (isTerminalLaneRunState(facts.state) ? finished : live).push(run);
  }
  if (live.length > MAX_RUNS) {
    throw new Error("live run list too large");
  }
  live.sort((a, b) => a.runId.localeCompare(b.runId));
  finished.sort((a, b) => b.runId.localeCompare(a.runId));
  return [...live, ...finished].slice(0, MAX_RUNS);
}

export class OrchestratorSnapshotSourceAdapter implements OrchestratorSnapshotSourcePort {
  private readonly options: OrchestratorSnapshotSourceAdapterOptions;

  constructor(options: OrchestratorSnapshotSourceAdapterOptions) {
    this.options = options;
  }

  async read(): Promise<OrchestratorSnapshotInput> {
    const takenAt = this.takenAt();
    const unavailable: OrchestratorSource[] = [];
    const runSource = await this.readRuns(takenAt, unavailable);
    const openPrs = await this.readPullRequests(unavailable);
    const units = await this.readUnits(unavailable);
    const findings = await this.readFindings(takenAt, unavailable);
    return {
      takenAt,
      halt: runSource.halt,
      runs: runSource.runs,
      crashedStarts: runSource.crashedStarts,
      openPrs,
      units,
      findings,
      sourcesUnavailable: unavailable,
    };
  }

  /** An unreadable clock gives an empty time, which the snapshot builder refuses; the real clock is never used. */
  private takenAt(): string {
    try {
      const value = this.options.nowIso();
      if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
        return value;
      }
    } catch {
      // Falls through to the empty time below.
    }
    return "";
  }

  private hasRunSources(): boolean {
    const runRepo = this.options.runRepo;
    const halt = this.options.halt;
    const executionJournal = this.options.executionJournal;
    const attemptRepo = this.options.attemptRepo;
    return (
      runRepo !== undefined &&
      typeof runRepo.list === "function" &&
      halt !== undefined &&
      typeof halt.read === "function" &&
      executionJournal !== undefined &&
      typeof executionJournal.listActiveReservations === "function" &&
      attemptRepo !== undefined &&
      typeof attemptRepo.listAllAttempts === "function"
    );
  }

  private async readRuns(
    takenAt: string,
    unavailable: OrchestratorSource[],
  ): Promise<RunSourceResult> {
    if (!this.hasRunSources()) {
      unavailable.push("runs");
      return { runs: [], halt: "halted", crashedStarts: 0 };
    }
    const runRepo = this.options.runRepo!;
    try {
      const records = await runRepo.list();
      if (!Array.isArray(records)) {
        throw new Error("invalid lane-run list");
      }
      const journal = await this.readRunJournal(records);
      const limits = await this.readStageLimits(records, journal, takenAt);
      const nowMs = Date.parse(takenAt);
      const facts = runFactsByRun(
        records,
        journal,
        Number.isFinite(nowMs) ? nowMs : null,
        limits,
      );
      const runs = orderedRuns(records, facts);
      const halt = await this.readHalt();
      const crashedStarts = await this.readCrashedStarts(records, takenAt);
      return { runs, halt, crashedStarts };
    } catch {
      unavailable.push("runs");
      return { runs: [], halt: "halted", crashedStarts: 0 };
    }
  }

  private async readRunJournal(
    records: readonly LaneRunRecord[],
  ): Promise<JournalBatch> {
    const journal = this.options.runJournal;
    if (journal === undefined || typeof journal.listForRuns !== "function") {
      return { entriesByRun: new Map(), readable: false, complete: false };
    }
    try {
      const grouped: unknown = await journal.listForRuns(
        records.map((record) => record.runId),
      );
      if (!isJournalMap(grouped)) {
        return { entriesByRun: new Map(), readable: false, complete: false };
      }
      return {
        entriesByRun: grouped,
        readable: true,
        complete: journalBatchComplete(records, grouped),
      };
    } catch {
      return { entriesByRun: new Map(), readable: false, complete: false };
    }
  }

  private async readStageLimits(
    records: readonly LaneRunRecord[],
    batch: JournalBatch,
    nowIso: string,
  ): Promise<StageLimitFacts> {
    if (!batch.complete) {
      return { limits: new Map() };
    }
    const mergedRunIds = mergedRunIdsOf(records, batch, nowIso);
    if (mergedRunIds.length === 0 || mergedRunIds.length > MAX_MERGED_RUNS) {
      return { limits: new Map() };
    }
    const journal = this.options.runJournal;
    if (journal === undefined || typeof journal.listForRuns !== "function") {
      return { limits: new Map() };
    }
    let grouped: unknown;
    try {
      grouped = await journal.listForRuns(mergedRunIds);
    } catch {
      return { limits: new Map() };
    }
    const entriesById = mergedEntriesById(grouped, mergedRunIds);
    if (entriesById === null) {
      return { limits: new Map() };
    }
    const timings = mergedRunIds.map((runId) =>
      runStageTimings(entriesById.get(runId)!, runId, nowIso),
    );
    const aggregate = aggregateStageTimings(
      timings,
      nowIso,
      STAGE_WINDOW_HOURS,
    );
    if (aggregate.mergedRuns !== timings.length) {
      return { limits: new Map() };
    }
    return stageLimitsFromAggregate(aggregate);
  }

  private async readHalt(): Promise<"clear" | "halted"> {
    const halt = this.options.halt;
    if (halt === undefined || typeof halt.read !== "function") {
      throw new Error("conductor halt unavailable");
    }
    const state = await halt.read();
    if (state.state === "clear") {
      return "clear";
    }
    if (state.state === "halted") {
      return "halted";
    }
    throw new Error("conductor halt unreadable");
  }

  private async readCrashedStarts(
    records: readonly LaneRunRecord[],
    nowIso: string,
  ): Promise<number> {
    const executionJournal = this.options.executionJournal;
    const attemptRepo = this.options.attemptRepo;
    if (
      executionJournal === undefined ||
      attemptRepo === undefined ||
      typeof executionJournal.listActiveReservations !== "function" ||
      typeof attemptRepo.listAllAttempts !== "function"
    ) {
      throw new Error("crashed-start sources unavailable");
    }
    const reservations = await executionJournal.listActiveReservations();
    if (!Array.isArray(reservations)) {
      throw new Error("invalid reservation list");
    }
    if (reservations.length > MAX_RESERVATIONS) {
      throw new Error("reservation list too large");
    }
    const attempts = await attemptRepo.listAllAttempts();
    if (!Array.isArray(attempts)) {
      throw new Error("invalid attempt list");
    }
    if (attempts.length > MAX_ATTEMPTS) {
      throw new Error("attempt list too large");
    }
    const attemptsById = new Map<string, AttemptRecord>();
    for (const attempt of attempts) {
      if (!attemptsById.has(attempt.id)) {
        attemptsById.set(attempt.id, attempt);
      }
    }
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      throw new Error("unreadable clock");
    }
    const listedAttemptIds = new Set(
      records.flatMap((record) => record.attemptIds),
    );
    let crashedStarts = 0;
    for (const reservation of reservations) {
      if (listedAttemptIds.has(reservation.attemptId)) {
        continue;
      }
      const reservedAtMs = Date.parse(reservation.reservedAtIso);
      if (!Number.isFinite(reservedAtMs)) {
        continue;
      }
      if (nowMs - reservedAtMs < CRASHED_START_GRACE_MINUTES * 60_000) {
        continue;
      }
      const attempt = attemptsById.get(reservation.attemptId);
      if (attempt === undefined || attempt.state === "intent-recorded") {
        crashedStarts += 1;
      }
    }
    return crashedStarts;
  }

  private async readPullRequests(
    unavailable: OrchestratorSource[],
  ): Promise<readonly OrchestratorSnapshotPr[]> {
    const forgeRead = this.options.forgeRead;
    if (
      forgeRead === undefined ||
      typeof forgeRead.listOpenPullRequestsByBase !== "function"
    ) {
      unavailable.push("prs");
      return [];
    }
    try {
      const result = await forgeRead.listOpenPullRequestsByBase({
        base: this.options.baseBranch,
      });
      if (result.outcome !== "listed") {
        unavailable.push("prs");
        return [];
      }
      if (
        !Array.isArray(result.pullRequests) ||
        result.pullRequests.length > MAX_OPEN_PULL_REQUESTS
      ) {
        throw new Error("open pull request list unusable");
      }
      const mapped = result.pullRequests.map((summary) =>
        mapPullRequest(summary),
      );
      if (mapped.some((pr) => pr === null)) {
        // An item that cannot be read would make the list look complete.
        throw new Error("unreadable pull request");
      }
      return mapped as OrchestratorSnapshotPr[];
    } catch {
      unavailable.push("prs");
      return [];
    }
  }

  private async readUnits(
    unavailable: OrchestratorSource[],
  ): Promise<readonly OrchestratorSnapshotUnit[]> {
    const lanePlans = this.options.lanePlans;
    if (
      lanePlans === undefined ||
      typeof lanePlans.listLanePlans !== "function"
    ) {
      unavailable.push("units");
      return [];
    }
    try {
      const plans = await lanePlans.listLanePlans();
      if (!Array.isArray(plans)) {
        throw new Error("invalid lane-plan list");
      }
      if (plans.length > MAX_PLANS) {
        throw new Error("lane plan list too large");
      }
      return mapUnits(plans);
    } catch {
      unavailable.push("units");
      return [];
    }
  }

  private async readFindings(
    takenAt: string,
    unavailable: OrchestratorSource[],
  ): Promise<readonly OrchestratorSnapshotFinding[]> {
    const findingsLog = this.options.findingsLog;
    const tickJournal = this.options.tickJournal;
    if (
      findingsLog === undefined ||
      tickJournal === undefined ||
      typeof findingsLog.listRecentFindings !== "function" ||
      typeof tickJournal.list !== "function"
    ) {
      unavailable.push("findings");
      return [];
    }
    const sinceIso = sinceIsoAt(
      takenAt,
      normalizedRetentionDays(this.options.retentionDays),
    );
    try {
      const ticks = await tickJournal.list({
        since: sinceIso,
        limit: MAX_TICK_RECORDS,
      });
      if (!Array.isArray(ticks)) {
        throw new Error("invalid tick journal list");
      }
      if (ticks.length >= MAX_TICK_RECORDS) {
        // The journal's order is unstated: a full page may have cut the newest acks.
        throw new Error("tick journal page full");
      }
      const ackIds = ackedFindingIds(ticks);
      const listed = await findingsLog.listRecentFindings({ sinceIso });
      if (listed.outcome !== "listed") {
        unavailable.push("findings");
        return [];
      }
      return orderedFindings(listed.findings, ackIds);
    } catch {
      unavailable.push("findings");
      return [];
    }
  }
}
