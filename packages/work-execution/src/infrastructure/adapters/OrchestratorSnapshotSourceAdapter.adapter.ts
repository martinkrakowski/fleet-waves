import { createHash } from "node:crypto";

import type { AttemptRepositoryPort } from "../../application/ports/out/AttemptRepositoryPort.out-port.js";
import type { ConductorHaltPort } from "../../application/ports/out/ConductorHaltPort.out-port.js";
import type { ConductorPassTracePort } from "../../application/ports/out/ConductorPassTracePort.out-port.js";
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
import type {
  ReleaseOpenOperationPeek,
  ReleaseStorePort,
} from "../../application/ports/out/ReleaseStorePort.out-port.js";
import type { WorkOrderRepositoryPort } from "../../application/ports/out/WorkOrderRepositoryPort.out-port.js";
import { isZonedIsoDateTime } from "../../domain/conductor-halt.js";
import { CRASHED_START_GRACE_MINUTES } from "../../application/ports/in/InspectLaneRunsPort.in-port.js";
import type {
  AttemptRecord,
  CapacityReservationRecord,
} from "../../domain/execution-records.js";
import { ID_TOKEN_PATTERN } from "../../domain/held-work-order.js";
import {
  laneRunJournalPendingIntent,
  laneRunJournalStopFacts,
  type LaneRunJournalEntryRecord,
} from "../../domain/lane-run-journal.js";
import {
  LANE_RECEIVE_REFUSALS,
  LANE_RUN_KEY_STEPS,
  LANE_RUN_PARK_REASONS,
  RUN_STOP_REFUSAL_KINDS,
} from "../../domain/lane-run-records.js";
import { isTerminalLaneRunState } from "../../domain/value-objects/LaneRunState.vo.js";
import {
  WORK_ORDER_STATES,
  type WorkOrderStateValue,
} from "../../domain/value-objects/WorkOrderState.vo.js";
import type { LaneRunRecord } from "../../domain/lane-run-records.js";
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from "../../domain/lane-plan-records.js";
import type {
  OrchestratorSnapshotCapacity,
  OrchestratorSnapshotFinding,
  OrchestratorSnapshotInput,
  OrchestratorSnapshotOperations,
  OrchestratorSnapshotPendingIntent,
  OrchestratorSnapshotPr,
  OrchestratorSnapshotRun,
  OrchestratorSnapshotUnit,
  OrchestratorSnapshotUnitWhy,
  OrchestratorSource,
} from "../../domain/orchestrator-snapshot.js";
import {
  aggregateStageTimings,
  runStageTimings,
  stageOfState,
  TIMING_STAGES,
  type TimingStage,
} from "../../domain/stage-timings.js";
import { runWithinDeadline } from "./OrchestratorModelDeadline.helper.js";
import {
  comparablePaths,
  readUnitFacts,
  type OrchestratorUnitFacts,
  type OrchestratorUnitFactsLane,
  type OrchestratorUnitFactsOrder,
  type OrchestratorUnitFactsUnit,
} from "./OrchestratorUnitFacts.helper.js";

/** The most runs read and handed on: the domain's plain-data bound. */
const MAX_RUNS = 4096;
const UNKNOWN_STATE = "unknown";
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_OPEN_PULL_REQUESTS = 1000;
/** The most open pull requests whose changed files one snapshot reads. */
const MAX_PULL_REQUESTS_WITH_FILES = 30;
/** The timeout of one pull request's changed-file read. */
const PULL_REQUEST_FILES_TIMEOUT_MS = 10_000;
/** The absolute timeout of a snapshot's release peek, shared by all release actions. */
export const RELEASE_PEEK_TIMEOUT_MS = 5_000;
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
/** Every run journal list and the whole journal answer are bounded before mapping. */
const MAX_RUN_JOURNAL_ENTRIES = 2000;
const MAX_TOTAL_RUN_JOURNAL_ENTRIES = 100_000;
const MAX_PASS_TRACES = 32;
const MAX_CAPACITY_HOSTS = 8;
const MAX_WORK_ORDERS = 5000;
const MAX_APPROVED_WITHOUT_RUN = 10;
const MAX_OPERATION_COUNT = 100_000;
const MAX_FINDING_SUMMARY_CHARS = 4096;
const FINDING_WINDOW_HOURS = 24;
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
const RELEASE_ACTIONS: readonly ("install" | "swap" | "rollback")[] = [
  "install",
  "swap",
  "rollback",
];
const RELEASE_STALE_MINUTES = 60;
const MAX_RELEASE_AGE_MINUTES = 100_000;
const RELEASE_NOTE_PATTERN = /^release-(?:open|stale):\d{1,6}$|^release-age-unknown$/;

type NoteSource =
  | "runRepo"
  | "runJournal"
  | "halt"
  | "executionJournal"
  | "attemptRepo"
  | "forgeRead"
  | "lanePlans"
  | "findingsLog"
  | "tickJournal"
  | "passTrace"
  | "workOrderRepo"
  | "release";

/** The domain carries at most twelve notes; this order keeps their output stable. */
const NOTE_SOURCES: readonly NoteSource[] = [
  "runRepo",
  "runJournal",
  "halt",
  "executionJournal",
  "attemptRepo",
  "forgeRead",
  "lanePlans",
  "findingsLog",
  "tickJournal",
  "passTrace",
  "workOrderRepo",
  "release",
];

function addNote(
  notes: Set<string>,
  source: NoteSource,
  unreadable = false,
): void {
  notes.delete(`port-unwired:${source}`);
  notes.delete(`fact-unreadable:${source}`);
  notes.add(`${unreadable ? "fact-unreadable" : "port-unwired"}:${source}`);
}

function orderedNotes(notes: ReadonlySet<string>): readonly string[] {
  const releaseNote = [...notes].find((note) => RELEASE_NOTE_PATTERN.test(note));
  const ordered: string[] = [];
  for (const source of NOTE_SOURCES) {
    const portNote = `port-unwired:${source}`;
    const factNote = `fact-unreadable:${source}`;
    if (notes.has(portNote)) {
      ordered.push(portNote);
    } else if (notes.has(factNote)) {
      ordered.push(factNote);
    } else if (source === "release" && releaseNote !== undefined) {
      ordered.push(releaseNote);
    }
  }
  return ordered;
}

/** One installation host's plain capacity facts carried in the snapshot. */
export interface OrchestratorSnapshotHost {
  readonly name: string;
  readonly maxLanes: number | null;
  readonly gateSlots: number | null;
}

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
  readonly forgeRead?: Pick<
    ForgeReadPort,
    "listOpenPullRequestsByBase" | "readPullRequestChangedFiles"
  >;
  readonly lanePlans?: Pick<LanePlanRepositoryPort, "listLanePlans">;
  readonly findingsLog?: Pick<FindingsLogPort, "listRecentFindings">;
  readonly tickJournal?: Pick<OrchestratorTickJournalPort, "list">;
  readonly passTrace?: Pick<ConductorPassTracePort, "list">;
  readonly workOrderRepo?: Pick<
    WorkOrderRepositoryPort,
    "listWorkOrdersByProject"
  >;
  readonly releaseStore?: Pick<ReleaseStorePort, "peekAnyOpenOperation">;
  readonly releaseRoot?: string;
  /** The operator tick directory the unit facts are read from. */
  readonly operatorDir?: string;
  /** The digest of one brief or notes file; a standard SHA-256 when it is absent. */
  readonly sha256?: (bytes: Uint8Array) => string;
  readonly hosts: readonly OrchestratorSnapshotHost[];
  readonly baseBranch: string;
  readonly nowIso: () => string;
  readonly retentionDays?: number;
}

interface RunSourceResult {
  readonly runs: readonly OrchestratorSnapshotRun[];
  readonly records: readonly LaneRunRecord[];
  readonly available: boolean;
  readonly statesKnown: boolean;
}

interface OperationsSourceResult {
  readonly halt: "clear" | "halted";
  readonly operations: OrchestratorSnapshotOperations;
}

/** The open pull requests of one read and whether the list could be read. */
interface PullRequestFacts {
  readonly pullRequests: readonly OrchestratorSnapshotPr[];
  readonly available: boolean;
}

/** The units of one read and the operator day state they were read with. */
interface UnitSourceFacts {
  readonly units: readonly OrchestratorSnapshotUnit[];
  readonly dayState: string | null;
}

/** One plan lane with the input the unit-facts helper reads it with. */
interface PlanLane {
  readonly projectId: string;
  readonly planId: string;
  readonly record: PlannedLaneRecord;
  readonly input: OrchestratorUnitFactsLane;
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
  ...LANE_RECEIVE_REFUSALS,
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

/** The tier of one lane as the helper reads it: an unknown tier is no tier. */
function planTierOf(tier: unknown): 0 | 1 | 2 | null {
  if (tier === 0 || tier === 1 || tier === 2) {
    return tier;
  }
  return null;
}

/** The digest of one file's bytes, as a review receipt records it. */
function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Every lane of every plan, in plan order, with the helper's input for it. */
function planLanesOf(plans: readonly LanePlanRecord[]): readonly PlanLane[] {
  const lanes: PlanLane[] = [];
  let unitCount = 0;
  for (const plan of plans) {
    if (plan.lanes.length > MAX_LANES_PER_PLAN) {
      throw new Error("lane plan too large");
    }
    for (const lane of plan.lanes) {
      if (lane.status !== "dropped" && lane.mergedPr === null) {
        unitCount += 1;
        if (unitCount > MAX_UNITS) {
          throw new Error("unit list too large");
        }
      }
      lanes.push({
        projectId: plan.projectId,
        planId: plan.planId,
        record: lane,
        input: {
          projectId: plan.projectId,
          planId: plan.planId,
          lane: lane.laneId,
          planTier: planTierOf(lane.tier),
          merged: lane.mergedPr !== null,
        },
      });
    }
  }
  return lanes;
}

/**
 * The reason one unit is not ready. The codes stand in a fixed order: every
 * known reason wins over the unknown one, and a merged lane never reaches here.
 */
function unitWhy(
  lane: PlannedLaneRecord,
  facts: OrchestratorUnitFactsUnit,
  afterRefs: boolean,
): OrchestratorSnapshotUnitWhy {
  if (facts.merged) {
    return "merged";
  }
  if (lane.status === "deferred" || facts.held === true) {
    return "held";
  }
  if (facts.approvedOrder === true) {
    return "has-order";
  }
  if (facts.briefFiles === false) {
    return "no-brief";
  }
  if (!afterRefs || facts.dependenciesMerged === false) {
    return "deps-unmerged";
  }
  if (facts.pathsFree === false) {
    return "paths-busy";
  }
  return "unknown";
}

/**
 * One unit of the snapshot. Without an operator directory no fact is known:
 * the unit keeps the plan's tier and hold and is not ready.
 */
function mapUnit(
  lane: PlannedLaneRecord,
  facts: OrchestratorUnitFactsUnit | null,
  afterRefs: boolean,
): OrchestratorSnapshotUnit {
  if (facts === null) {
    const hold = lane.status === "deferred";
    return {
      lane: lane.laneId,
      ready: false,
      hold,
      tier2: lane.tier !== 0 && lane.tier !== 1,
      fableReviewedBrief: false,
      title: null,
      tierText: null,
      why: hold ? "held" : "unknown",
      reviewEvidence: "none",
      pathsFree: null,
    };
  }
  const tier2 = facts.tier2 !== false;
  const hold = lane.status === "deferred" || facts.held === true;
  const ready =
    lane.status === "planned" &&
    facts.briefFiles === true &&
    facts.held === false &&
    facts.merged === false &&
    facts.approvedOrder === false &&
    afterRefs &&
    facts.dependenciesMerged === true &&
    facts.pathsFree === true &&
    (!tier2 || facts.reviewed === true);
  return {
    lane: lane.laneId,
    ready,
    hold,
    tier2,
    fableReviewedBrief: facts.reviewed === true,
    title: facts.title,
    tierText: facts.tierText,
    why: ready ? null : unitWhy(lane, facts, afterRefs),
    reviewEvidence: facts.reviewed === true ? "receipt-unverified" : "none",
    pathsFree: facts.pathsFree,
  };
}

function mapUnits(
  plans: readonly LanePlanRecord[],
  lanes: readonly PlanLane[],
  facts: readonly OrchestratorUnitFactsUnit[] | null,
): readonly OrchestratorSnapshotUnit[] {
  const lanesByRef = new Map<string, PlannedLaneRecord>();
  for (const plan of plans) {
    for (const lane of plan.lanes) {
      lanesByRef.set(
        planLaneKey(plan.projectId, plan.planId, lane.laneId),
        lane,
      );
    }
  }

  const factsByKey = new Map<string, OrchestratorUnitFactsUnit | null>();
  if (facts !== null) {
    for (let index = 0; index < lanes.length; index += 1) {
      const planLane = lanes[index]!;
      const key = planLaneKey(
        planLane.projectId,
        planLane.planId,
        planLane.record.laneId,
      );
      const unit = facts[index] ?? null;
      if (factsByKey.has(key)) {
        factsByKey.set(key, null);
      } else {
        factsByKey.set(key, unit);
      }
    }
  }

  const units: OrchestratorSnapshotUnit[] = [];
  for (const planLane of lanes) {
    const lane = planLane.record;
    if (lane.status === "dropped" || lane.mergedPr !== null) {
      continue;
    }
    const key = planLaneKey(
      planLane.projectId,
      planLane.planId,
      lane.laneId,
    );
    const unitFacts = facts === null ? null : factsByKey.get(key) ?? null;
    units.push(mapUnit(lane, unitFacts, afterRefsResolved(lane, lanesByRef)));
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

/** The first line of one finding summary, with control characters made harmless. */
function oneLineSummary(finding: object): string | null {
  const value = ownDataProperty(finding, "summary");
  if (typeof value !== "string") {
    return null;
  }
  const prefix = value.slice(0, MAX_FINDING_SUMMARY_CHARS + 1);
  let result = "";
  for (const character of prefix) {
    const code = character.codePointAt(0) ?? 0;
    if (
      code === 10 ||
      code === 13 ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      break;
    }
    result += code < 32 || code === 127 ? " " : character;
  }
  return result.length <= MAX_FINDING_SUMMARY_CHARS ? result : null;
}

interface FindingFacts {
  readonly findings: readonly OrchestratorSnapshotFinding[];
  readonly detailUnreadable: boolean;
}

/** Newest findings first. Findings older than the cutoff are dropped. */
function orderedFindings(
  findings: readonly object[],
  ackIds: ReadonlySet<string>,
  cutoffMs: number | null,
): FindingFacts {
  if (!Array.isArray(findings) || findings.length > MAX_FINDINGS) {
    throw new Error("finding list unusable");
  }
  let detailUnreadable = false;
  const rows = findings.flatMap((finding, index) => {
    const id = findingIdOf(finding);
    if (id === null) {
      throw new Error("unreadable finding");
    }
    const digest = ownDataProperty(finding, "evidenceDigest");
    const acked =
      ackIds.has(id) || (typeof digest === "string" && ackIds.has(digest));
    const at = ownDataProperty(finding, "recordedAtIso");
    const recordedAtMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (!Number.isFinite(recordedAtMs)) {
      detailUnreadable = true;
    } else if (cutoffMs !== null && recordedAtMs < cutoffMs) {
      return [];
    }
    const summary = oneLineSummary(finding);
    if (summary === null) {
      detailUnreadable = true;
    }
    return [
      {
        id,
        acked,
        recordedAtIso:
          typeof at === "string" && Number.isFinite(recordedAtMs) ? at : null,
        summary,
        recordedAtMs: Number.isFinite(recordedAtMs) ? recordedAtMs : null,
        index,
      },
    ];
  });
  rows.sort((left, right) => {
    if (left.recordedAtMs === null) {
      return right.recordedAtMs === null ? left.index - right.index : 1;
    }
    if (right.recordedAtMs === null) {
      return -1;
    }
    return right.recordedAtMs - left.recordedAtMs || left.index - right.index;
  });
  return {
    findings: rows.map(({ id, acked, recordedAtIso, summary }) => ({
      id,
      acked,
      recordedAtIso,
      summary,
    })),
    detailUnreadable,
  };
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

interface ReleaseFact {
  readonly releaseRunning: boolean | null;
  readonly note: string | null;
}

const UNREADABLE_RELEASE_FACT: ReleaseFact = Object.freeze({
  releaseRunning: null,
  note: "fact-unreadable:release",
});

function releaseSourceOf(
  options: OrchestratorSnapshotSourceAdapterOptions,
): {
  readonly store: Pick<ReleaseStorePort, "peekAnyOpenOperation">;
  readonly root: string;
} | null {
  const store = options.releaseStore;
  const root = options.releaseRoot;
  if (
    store === undefined ||
    typeof store.peekAnyOpenOperation !== "function" ||
    typeof root !== "string" ||
    root.length === 0
  ) {
    return null;
  }
  return { store, root };
}

function isNonePeek(peek: unknown): boolean {
  return (
    peek !== null &&
    typeof peek === "object" &&
    (peek as { readonly outcome?: unknown }).outcome === "none"
  );
}

type OpenReleasePeek = Extract<ReleaseOpenOperationPeek, { readonly outcome: "open" }>;

type ParsedReleasePeek =
  | { readonly kind: "none" }
  | { readonly kind: "open"; readonly openedAtIso: string | null }
  | { readonly kind: "unreadable" };

function isOpenPeek(peek: unknown): peek is OpenReleasePeek {
  return (
    peek !== null &&
    typeof peek === "object" &&
    (peek as { readonly outcome?: unknown }).outcome === "open"
  );
}

async function readReleasePeek(
  store: Pick<ReleaseStorePort, "peekAnyOpenOperation">,
  root: string,
  action: (typeof RELEASE_ACTIONS)[number],
  endAtMs: number,
): Promise<ParsedReleasePeek> {
  try {
    const wait = await runWithinDeadline(endAtMs, () =>
      store.peekAnyOpenOperation({ root, action }),
    );
    if (wait.kind === "expired") {
      return { kind: "unreadable" };
    }
    const peek: unknown = wait.value;
    if (isNonePeek(peek)) {
      return { kind: "none" };
    }
    if (isOpenPeek(peek)) {
      const openedAtIso: unknown = peek.openedAtIso;
      return {
        kind: "open",
        openedAtIso: typeof openedAtIso === "string" ? openedAtIso : null,
      };
    }
  } catch {
    return { kind: "unreadable" };
  }
  return { kind: "unreadable" };
}

function openPeekAgeMinutes(
  takenAt: string,
  openedAtIso: string | null,
): number | null {
  if (openedAtIso === null || !isZonedIsoDateTime(openedAtIso)) {
    return null;
  }
  const nowMs = Date.parse(takenAt);
  return elapsedMinutes(
    Number.isFinite(nowMs) ? nowMs : null,
    Date.parse(openedAtIso),
  );
}

/** Reads the three release actions and returns one fact and at most one release note. */
async function readReleaseFact(
  takenAt: string,
  options: OrchestratorSnapshotSourceAdapterOptions,
): Promise<ReleaseFact> {
  const source = releaseSourceOf(options);
  if (source === null) {
    return { releaseRunning: null, note: "port-unwired:release" };
  }
  let unreadable = false;
  let ageUnknown = false;
  let openFound = false;
  let oldest = 0;
  const endAtMs = Date.now() + RELEASE_PEEK_TIMEOUT_MS;
  for (const action of RELEASE_ACTIONS) {
    const result = await readReleasePeek(source.store, source.root, action, endAtMs);
    if (result.kind === "none") {
      continue;
    }
    if (result.kind === "unreadable") {
      unreadable = true;
      continue;
    }
    openFound = true;
    const age = openPeekAgeMinutes(takenAt, result.openedAtIso);
    if (age === null) {
      ageUnknown = true;
    } else if (age > oldest) {
      oldest = age;
    }
  }
  if (unreadable) {
    return UNREADABLE_RELEASE_FACT;
  }
  if (ageUnknown) {
    return { releaseRunning: null, note: "release-age-unknown" };
  }
  if (!openFound) {
    return { releaseRunning: false, note: null };
  }
  const bounded = Math.min(oldest, MAX_RELEASE_AGE_MINUTES);
  const kind = bounded >= RELEASE_STALE_MINUTES ? "stale" : "open";
  return { releaseRunning: null, note: `release-${kind}:${bounded}` };
}

interface WorkOrderFacts {
  readonly id: string;
  readonly state: WorkOrderStateValue;
  readonly updatedAtIso: unknown;
  readonly ownedPaths: readonly string[] | null;
  readonly planRef?: { readonly projectId: string; readonly planId: string; readonly laneId: string } | null;
}

/** A list of plain strings, or null when the value is not such a list. */
function stringListOf(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return null;
    }
    list.push(item);
  }
  return list;
}

/** The identity and lifecycle state of one work-order row. */
function workOrderFactsOf(value: unknown): WorkOrderFacts | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = ownDataProperty(value, "id");
  if (typeof id !== "string" || !ID_TOKEN_PATTERN.test(id)) {
    return null;
  }
  const state = ownDataProperty(value, "state");
  if (
    typeof state !== "string" ||
    !WORK_ORDER_STATES.includes(state as WorkOrderStateValue)
  ) {
    return null;
  }
  const rawPlanRef = ownDataProperty(value, "planRef");
  let planRef: WorkOrderFacts["planRef"] = null;
  if (rawPlanRef !== undefined && rawPlanRef !== null) {
    if (!isRecord(rawPlanRef)) {
      return null;
    }
    const projectId = ownDataProperty(rawPlanRef, "projectId");
    const planId = ownDataProperty(rawPlanRef, "planId");
    const laneId = ownDataProperty(rawPlanRef, "laneId");
    if (
      typeof projectId !== "string" ||
      projectId.length === 0 ||
      typeof planId !== "string" ||
      planId.length === 0 ||
      typeof laneId !== "string" ||
      laneId.length === 0
    ) {
      return null;
    }
    planRef = { projectId, planId, laneId };
  }
  return {
    id,
    state: state as WorkOrderStateValue,
    updatedAtIso: ownDataProperty(value, "updatedAtIso"),
    ownedPaths: stringListOf(ownDataProperty(value, "ownedPaths")),
    planRef,
  };
}

/**
 * The orders that hold their unit and their paths: every one that is not merged
 * or stopped, so also one that is being built. Null when they cannot be read.
 * An order without paths, or with one that cannot be compared, has unknown paths.
 */
function activeOrdersOf(
  workOrders: readonly WorkOrderFacts[] | null,
): readonly OrchestratorUnitFactsOrder[] | null {
  if (workOrders === null) {
    return null;
  }
  const orders: OrchestratorUnitFactsOrder[] = [];
  for (const order of workOrders) {
    if (order.state === "merged" || order.state === "stopped") {
      continue;
    }
    orders.push({
      id: order.id,
      ownedPaths: comparablePaths(order.ownedPaths ?? []),
      planRef: order.planRef,
    });
  }
  return orders;
}

/** Read and validate every work-order row before any order fact is derived. */
async function readWorkOrderFacts(
  workOrderRepo: Pick<WorkOrderRepositoryPort, "listWorkOrdersByProject">,
  notes: Set<string>,
): Promise<readonly WorkOrderFacts[] | null> {
  try {
    const listed = await workOrderRepo.listWorkOrdersByProject();
    if (!Array.isArray(listed) || listed.length > MAX_WORK_ORDERS) {
      throw new Error("work order list unusable");
    }
    const facts: WorkOrderFacts[] = [];
    for (const row of listed) {
      const rowFacts = workOrderFactsOf(row);
      if (rowFacts === null) {
        throw new Error("work order row unusable");
      }
      facts.push(rowFacts);
    }
    return facts;
  } catch {
    addNote(notes, "workOrderRepo", true);
    return null;
  }
}

/** A bounded, non-negative whole count. */
function boundedCount(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_OPERATION_COUNT
  ) {
    return null;
  }
  return value;
}

interface CapacityHostFacts {
  readonly name: string;
  readonly maxLanes: number | null;
  readonly gateSlots: number | null;
}

/** The plain capacity facts of one installation host. */
function capacityHostFactsOf(value: unknown): CapacityHostFacts | null {
  if (!isRecord(value)) {
    return null;
  }
  const name = ownDataProperty(value, "name");
  if (typeof name !== "string" || name.length === 0) {
    return null;
  }
  return {
    name,
    maxLanes: boundedCount(ownDataProperty(value, "maxLanes")),
    gateSlots: boundedCount(ownDataProperty(value, "gateSlots")),
  };
}

/** The installation host name carried by one active reservation. */
function reservationHostOf(reservation: object): string | null {
  const hostName = ownDataProperty(reservation, "hostName");
  return typeof hostName === "string" && hostName.trim() !== ""
    ? hostName
    : null;
}

/** The active reservations held by one named host, or null when one has no usable host name. */
function lanesInUseFor(
  reservations: readonly CapacityReservationRecord[],
  host: string,
): number | null {
  let lanesInUse = 0;
  for (const reservation of reservations) {
    const reservationHost = reservationHostOf(reservation);
    if (reservationHost === null) {
      return null;
    }
    if (reservationHost === host) {
      lanesInUse += 1;
    }
  }
  return lanesInUse;
}

function pendingIntentOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): SnapshotPendingIntent {
  if (!RUN_ID_PATTERN.test(runId) || entries.length === 0) {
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
  if (!RUN_ID_PATTERN.test(runId) || entries.length === 0) {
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

/** An unknown run state leaves every count derived from run states unknown. */
function runStatesKnown(facts: ReadonlyMap<string, RunFacts>): boolean {
  for (const runFacts of facts.values()) {
    if (runFacts.state === UNKNOWN_STATE) {
      return false;
    }
  }
  return true;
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
    let totalEntries = 0;
    for (const record of records) {
      const entries = grouped.get(record.runId);
      if (
        !Array.isArray(entries) ||
        entries.length > MAX_RUN_JOURNAL_ENTRIES
      ) {
        return false;
      }
      totalEntries += entries.length;
      if (totalEntries > MAX_TOTAL_RUN_JOURNAL_ENTRIES) {
        return false;
      }
    }
    return true;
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
        entries.length > MAX_RUN_JOURNAL_ENTRIES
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
 * first (run ids sort by time). The source list was bounded before journal reads and mapping.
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
    const notes = new Set<string>();
    const runSource = await this.readRuns(takenAt, unavailable, notes);
    const workOrders = await this.readWorkOrders(notes);
    const pullRequests = await this.readPullRequests(unavailable, notes);
    const unitSource = await this.readUnits(
      unavailable,
      notes,
      workOrders,
      pullRequests,
    );
    const findings = await this.readFindings(takenAt, unavailable, notes);
    const reservations = await this.readReservations(notes);
    let crashedStarts = 0;
    let crashedStartsKnown = true;
    try {
      crashedStarts = await this.readCrashedStarts(
        runSource.records,
        reservations,
        takenAt,
        notes,
      );
    } catch {
      crashedStartsKnown = false;
    }
    const usableRunSource = this.usableRunSource(runSource, crashedStartsKnown);
    if (!usableRunSource.available && !unavailable.includes("runs")) {
      unavailable.push("runs");
    }
    const operationsSource = await this.readOperations(
      takenAt,
      usableRunSource,
      reservations,
      notes,
      unitSource.dayState,
      workOrders,
    );
    return {
      takenAt,
      halt: operationsSource.halt,
      runs: usableRunSource.runs,
      crashedStarts: usableRunSource.available ? crashedStarts : 0,
      openPrs: pullRequests.pullRequests,
      units: unitSource.units,
      findings,
      sourcesUnavailable: unavailable,
      ops: operationsSource.operations,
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

  private async readReservations(
    notes: Set<string>,
  ): Promise<readonly CapacityReservationRecord[] | null> {
    const executionJournal = this.options.executionJournal;
    if (
      executionJournal === undefined ||
      typeof executionJournal.listActiveReservations !== "function"
    ) {
      addNote(notes, "executionJournal");
      return null;
    }
    try {
      const reservations = await executionJournal.listActiveReservations();
      if (
        !Array.isArray(reservations) ||
        reservations.length > MAX_RESERVATIONS
      ) {
        throw new Error("reservation list unusable");
      }
      return reservations;
    } catch {
      addNote(notes, "executionJournal", true);
      return null;
    }
  }

  private async readRuns(
    takenAt: string,
    unavailable: OrchestratorSource[],
    notes: Set<string>,
  ): Promise<RunSourceResult> {
    const journal = this.options.runJournal;
    if (journal === undefined || typeof journal.listForRuns !== "function") {
      addNote(notes, "runJournal");
    }
    const runRepo = this.options.runRepo;
    if (runRepo === undefined || typeof runRepo.list !== "function") {
      addNote(notes, "runRepo");
      unavailable.push("runs");
      return {
        runs: [],
        records: [],
        available: false,
        statesKnown: false,
      };
    }
    try {
      let records: readonly LaneRunRecord[];
      try {
        records = await runRepo.list();
      } catch {
        addNote(notes, "runRepo", true);
        throw new Error("lane-run list unreadable");
      }
      if (!Array.isArray(records) || records.length > MAX_RUNS) {
        addNote(notes, "runRepo", true);
        throw new Error("invalid lane-run list");
      }
      const journal = await this.readRunJournal(records, notes);
      const limits = this.readStageLimits(records, journal, takenAt);
      const nowMs = Date.parse(takenAt);
      const facts = runFactsByRun(
        records,
        journal,
        Number.isFinite(nowMs) ? nowMs : null,
        limits,
      );
      const runs = orderedRuns(records, facts);
      return {
        runs,
        records,
        available: true,
        statesKnown: journal.readable && runStatesKnown(facts),
      };
    } catch {
      unavailable.push("runs");
      return {
        runs: [],
        records: [],
        available: false,
        statesKnown: false,
      };
    }
  }

  /** An unreadable crashed-start source makes the run source unusable, as before. */
  private usableRunSource(
    runSource: RunSourceResult,
    crashedStartsKnown: boolean,
  ): RunSourceResult {
    if (runSource.available && crashedStartsKnown) {
      return runSource;
    }
    return {
      runs: [],
      records: runSource.records,
      available: false,
      statesKnown: false,
    };
  }

  private async readRunJournal(
    records: readonly LaneRunRecord[],
    notes: Set<string>,
  ): Promise<JournalBatch> {
    const journal = this.options.runJournal;
    if (journal === undefined || typeof journal.listForRuns !== "function") {
      addNote(notes, "runJournal");
      return { entriesByRun: new Map(), readable: false, complete: false };
    }
    let grouped: unknown;
    try {
      grouped = await journal.listForRuns(
        records.map((record) => record.runId),
      );
    } catch {
      addNote(notes, "runJournal", true);
      throw new Error("run journal unreadable");
    }
    if (!isJournalMap(grouped) || !journalBatchComplete(records, grouped)) {
      addNote(notes, "runJournal", true);
      throw new Error("run journal answer unusable");
    }
    return { entriesByRun: grouped, readable: true, complete: true };
  }

  private readStageLimits(
    records: readonly LaneRunRecord[],
    batch: JournalBatch,
    nowIso: string,
  ): StageLimitFacts {
    if (!batch.complete) {
      return { limits: new Map() };
    }
    const mergedRunIds = mergedRunIdsOf(records, batch, nowIso);
    if (mergedRunIds.length === 0 || mergedRunIds.length > MAX_MERGED_RUNS) {
      return { limits: new Map() };
    }
    const entriesById = mergedEntriesById(batch.entriesByRun, mergedRunIds);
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

  private async readHalt(
    takenAt: string,
    notes: Set<string>,
  ): Promise<{
    readonly state: "clear" | "halted";
    readonly minutes: number | null;
  }> {
    const halt = this.options.halt;
    if (halt === undefined || typeof halt.read !== "function") {
      addNote(notes, "halt");
      return { state: "halted", minutes: null };
    }
    try {
      const answer = await halt.read();
      if (answer.state === "clear") {
        return { state: "clear", minutes: null };
      }
      if (answer.state !== "halted" || answer.record === null) {
        addNote(notes, "halt", true);
        return { state: "halted", minutes: null };
      }
      const changedAt = ownDataProperty(answer.record, "changedAtIso");
      const changedAtMs =
        typeof changedAt === "string" ? Date.parse(changedAt) : Number.NaN;
      const minutes = elapsedMinutes(Date.parse(takenAt), changedAtMs);
      if (minutes === null) {
        addNote(notes, "halt", true);
      }
      return { state: "halted", minutes };
    } catch {
      addNote(notes, "halt", true);
      return { state: "halted", minutes: null };
    }
  }

  private async readPassMinutes(
    notes: Set<string>,
  ): Promise<readonly (number | null)[] | null> {
    const passTrace = this.options.passTrace;
    if (passTrace === undefined || typeof passTrace.list !== "function") {
      addNote(notes, "passTrace");
      return null;
    }
    try {
      const answer = await passTrace.list();
      if (
        answer.outcome !== "listed" ||
        !Array.isArray(answer.traces) ||
        answer.traces.length > MAX_PASS_TRACES
      ) {
        throw new Error("pass trace list unusable");
      }
      return answer.traces.slice(-3).map((trace) => {
        const timing = ownDataProperty(trace, "timing");
        if (timing === undefined) {
          return null;
        }
        if (!isRecord(timing)) {
          addNote(notes, "passTrace", true);
          return null;
        }
        const durationMs = ownDataProperty(timing, "durationMs");
        if (
          typeof durationMs !== "number" ||
          !Number.isSafeInteger(durationMs) ||
          durationMs < 0
        ) {
          addNote(notes, "passTrace", true);
          return null;
        }
        const minutes = Math.floor(durationMs / MINUTE_MS);
        if (minutes > 100_000) {
          addNote(notes, "passTrace", true);
          return null;
        }
        return minutes;
      });
    } catch {
      addNote(notes, "passTrace", true);
      return null;
    }
  }

  private mapCapacity(
    reservations: readonly CapacityReservationRecord[] | null,
    notes: Set<string>,
  ): readonly OrchestratorSnapshotCapacity[] | null {
    const hosts = this.options.hosts;
    if (!Array.isArray(hosts) || hosts.length > MAX_CAPACITY_HOSTS) {
      addNote(notes, "executionJournal", true);
      return null;
    }
    if (reservations === null) {
      return null;
    }
    const names = new Set<string>();
    const entries: OrchestratorSnapshotCapacity[] = [];
    for (const host of hosts) {
      const facts = capacityHostFactsOf(host);
      if (facts === null || names.has(facts.name)) {
        addNote(notes, "executionJournal", true);
        return null;
      }
      names.add(facts.name);
      const lanesInUse = lanesInUseFor(reservations, facts.name);
      if (lanesInUse === null) {
        addNote(notes, "executionJournal", true);
      }
      entries.push({
        host: facts.name,
        lanesInUse,
        lanesMax: facts.maxLanes,
        gateSlots: facts.gateSlots,
      });
    }
    return entries;
  }

  private gateRunsOf(runSource: RunSourceResult): number | null {
    if (!runSource.available || !runSource.statesKnown) {
      return null;
    }
    return runSource.runs.filter((run) => run.state === "gating").length;
  }

  private async approvedWithoutRunOf(
    takenAt: string,
    runSource: RunSourceResult,
    notes: Set<string>,
    workOrders: readonly WorkOrderFacts[] | null,
  ): Promise<{
    readonly entries: readonly {
      readonly workOrderId: string;
      readonly minutes: number | null;
    }[];
    readonly total: number;
  } | null> {
    if (workOrders === null) {
      return null;
    }
    if (!runSource.available || !runSource.statesKnown) {
      return null;
    }
    const activeWorkOrderIds = new Set<string>();
    for (const run of runSource.runs) {
      if (run.workOrderId !== null && !isTerminalLaneRunState(run.state)) {
        activeWorkOrderIds.add(run.workOrderId);
      }
    }
    const approved = workOrders.filter(
      (workOrder) =>
        workOrder.state === "approved" &&
        !activeWorkOrderIds.has(workOrder.id),
    );
    const nowMs = Date.parse(takenAt);
    const entries = approved
      .slice(0, MAX_APPROVED_WITHOUT_RUN)
      .map((workOrder) => {
        const updatedAtMs =
          typeof workOrder.updatedAtIso === "string"
            ? Date.parse(workOrder.updatedAtIso)
            : Number.NaN;
        const minutes = elapsedMinutes(
          Number.isFinite(nowMs) ? nowMs : null,
          Number.isFinite(updatedAtMs) ? updatedAtMs : null,
        );
        if (minutes === null) {
          addNote(notes, "workOrderRepo", true);
        }
        return { workOrderId: workOrder.id, minutes };
      });
    return { entries, total: approved.length };
  }

  private async readOperations(
    takenAt: string,
    runSource: RunSourceResult,
    reservations: readonly CapacityReservationRecord[] | null,
    notes: Set<string>,
    dayState: string | null,
    workOrders: readonly WorkOrderFacts[] | null,
  ): Promise<OperationsSourceResult> {
    const halt = await this.readHalt(takenAt, notes);
    const passMinutes = await this.readPassMinutes(notes);
    const capacity = this.mapCapacity(reservations, notes);
    const gateRuns = this.gateRunsOf(runSource);
    const approvedWithoutRun = await this.approvedWithoutRunOf(
      takenAt,
      runSource,
      notes,
      workOrders,
    );
    const release = await readReleaseFact(takenAt, this.options);
    if (release.note !== null) {
      notes.add(release.note);
    }
    return {
      halt: halt.state,
      operations: {
        haltSinceMinutes: halt.minutes,
        releaseRunning: release.releaseRunning,
        passMinutes,
        capacity,
        gateRuns,
        queuedStarts: null,
        approvedWithoutRun,
        dayState,
        notes: orderedNotes(notes),
      },
    };
  }

  private async readCrashedStarts(
    records: readonly LaneRunRecord[],
    reservations: readonly CapacityReservationRecord[] | null,
    nowIso: string,
    notes: Set<string>,
  ): Promise<number> {
    const attemptRepo = this.options.attemptRepo;
    if (
      attemptRepo === undefined ||
      typeof attemptRepo.listAllAttempts !== "function"
    ) {
      addNote(notes, "attemptRepo");
      throw new Error("crashed-start sources unavailable");
    }
    if (reservations === null) {
      throw new Error("crashed-start sources unavailable");
    }
    let attempts;
    try {
      attempts = await attemptRepo.listAllAttempts();
      if (!Array.isArray(attempts)) {
        throw new Error("invalid attempt list");
      }
      if (attempts.length > MAX_ATTEMPTS) {
        throw new Error("attempt list too large");
      }
    } catch {
      addNote(notes, "attemptRepo", true);
      throw new Error("attempt list unreadable");
    }
    const attemptsById = new Map<string, AttemptRecord>();
    for (const attempt of attempts) {
      const id = ownDataProperty(attempt, "id");
      if (typeof id === "string" && !attemptsById.has(id)) {
        attemptsById.set(id, attempt);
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
      const attemptId = ownDataProperty(reservation, "attemptId");
      const reservedAt = ownDataProperty(reservation, "reservedAtIso");
      if (typeof attemptId !== "string" || listedAttemptIds.has(attemptId)) {
        continue;
      }
      const reservedAtMs =
        typeof reservedAt === "string" ? Date.parse(reservedAt) : Number.NaN;
      if (!Number.isFinite(reservedAtMs)) {
        continue;
      }
      if (nowMs - reservedAtMs < CRASHED_START_GRACE_MINUTES * 60_000) {
        continue;
      }
      const attempt = attemptsById.get(attemptId);
      const state =
        attempt === undefined ? null : ownDataProperty(attempt, "state");
      if (attempt === undefined || state === "intent-recorded") {
        crashedStarts += 1;
      }
    }
    return crashedStarts;
  }

  private async readPullRequests(
    unavailable: OrchestratorSource[],
    notes: Set<string>,
  ): Promise<PullRequestFacts> {
    const forgeRead = this.options.forgeRead;
    if (
      forgeRead === undefined ||
      typeof forgeRead.listOpenPullRequestsByBase !== "function"
    ) {
      addNote(notes, "forgeRead");
      unavailable.push("prs");
      return { pullRequests: [], available: false };
    }
    try {
      const result = await forgeRead.listOpenPullRequestsByBase({
        base: this.options.baseBranch,
      });
      if (result.outcome !== "listed") {
        throw new Error("pull request list unreadable");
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
      return {
        pullRequests: mapped as OrchestratorSnapshotPr[],
        available: true,
      };
    } catch {
      addNote(notes, "forgeRead", true);
      unavailable.push("prs");
      return { pullRequests: [], available: false };
    }
  }

  /**
   * The changed files of every open pull request. The list is null when it
   * cannot be read in full: more open pull requests than the bound, an absent
   * method, a failed read or an unreadable file list.
   */
  private async readOpenPullRequestFiles(
    pullRequests: PullRequestFacts,
  ): Promise<readonly string[] | null> {
    if (!pullRequests.available) {
      return null;
    }
    if (pullRequests.pullRequests.length > MAX_PULL_REQUESTS_WITH_FILES) {
      return null;
    }
    const forgeRead = this.options.forgeRead;
    if (
      forgeRead === undefined ||
      typeof forgeRead.readPullRequestChangedFiles !== "function"
    ) {
      return null;
    }
    const readPullRequestChangedFiles =
      forgeRead.readPullRequestChangedFiles.bind(forgeRead);
    const answers = await Promise.all(
      pullRequests.pullRequests.map(async (pullRequest): Promise<unknown> => {
        try {
          return await readPullRequestChangedFiles({
            pullRequestNumber: pullRequest.number,
            timeoutMs: PULL_REQUEST_FILES_TIMEOUT_MS,
          });
        } catch {
          return null;
        }
      }),
    );
    const files: string[] = [];
    for (const answer of answers) {
      if (
        !isRecord(answer) ||
        answer.outcome !== "found" ||
        !Array.isArray(answer.files)
      ) {
        return null;
      }
      const list: readonly unknown[] = answer.files;
      for (const file of list) {
        if (typeof file !== "string") {
          return null;
        }
        files.push(file);
      }
    }
    return files;
  }

  /** The work-order rows of one read, read once for the units and the operations. */
  private async readWorkOrders(
    notes: Set<string>,
  ): Promise<readonly WorkOrderFacts[] | null> {
    const workOrderRepo = this.options.workOrderRepo;
    if (
      workOrderRepo === undefined ||
      typeof workOrderRepo.listWorkOrdersByProject !== "function"
    ) {
      addNote(notes, "workOrderRepo");
      return null;
    }
    return readWorkOrderFacts(workOrderRepo, notes);
  }

  /** The facts of every plan lane, read from the operator directory. */
  private async readPlanUnitFacts(
    lanes: readonly PlanLane[],
    workOrders: readonly WorkOrderFacts[] | null,
    pullRequests: PullRequestFacts,
  ): Promise<OrchestratorUnitFacts | null> {
    const operatorDir = this.options.operatorDir;
    if (operatorDir === undefined || operatorDir.length === 0) {
      return null;
    }
    const openPullRequestFiles = await this.readOpenPullRequestFiles(pullRequests);
    try {
      return await readUnitFacts({
        dir: operatorDir,
        lanes: lanes.map((lane) => lane.input),
        approvedOrders: activeOrdersOf(workOrders),
        openPullRequestFiles,
        sha256: this.options.sha256 ?? sha256Of,
      });
    } catch {
      return null;
    }
  }

  private async readUnits(
    unavailable: OrchestratorSource[],
    notes: Set<string>,
    workOrders: readonly WorkOrderFacts[] | null,
    pullRequests: PullRequestFacts,
  ): Promise<UnitSourceFacts> {
    const lanePlans = this.options.lanePlans;
    if (
      lanePlans === undefined ||
      typeof lanePlans.listLanePlans !== "function"
    ) {
      addNote(notes, "lanePlans");
      unavailable.push("units");
      return { units: [], dayState: null };
    }
    try {
      const plans = await lanePlans.listLanePlans();
      if (!Array.isArray(plans)) {
        throw new Error("invalid lane-plan list");
      }
      if (plans.length > MAX_PLANS) {
        throw new Error("lane plan list too large");
      }
      const lanes = planLanesOf(plans);
      const facts = await this.readPlanUnitFacts(lanes, workOrders, pullRequests);
      return {
        units: mapUnits(plans, lanes, facts?.units ?? null),
        dayState: facts?.dayState ?? null,
      };
    } catch {
      addNote(notes, "lanePlans", true);
      unavailable.push("units");
      return { units: [], dayState: null };
    }
  }

  private async readFindings(
    takenAt: string,
    unavailable: OrchestratorSource[],
    notes: Set<string>,
  ): Promise<readonly OrchestratorSnapshotFinding[]> {
    const tickJournal = this.options.tickJournal;
    const ticksAvailable =
      tickJournal !== undefined && typeof tickJournal.list === "function";
    if (!ticksAvailable) {
      addNote(notes, "tickJournal");
    }
    const findingsLog = this.options.findingsLog;
    if (
      findingsLog === undefined ||
      typeof findingsLog.listRecentFindings !== "function"
    ) {
      addNote(notes, "findingsLog");
      unavailable.push("findings");
      return [];
    }
    if (!ticksAvailable) {
      unavailable.push("findings");
      return [];
    }
    const ackIds = await this.readAckIds(
      tickJournal,
      takenAt,
      unavailable,
      notes,
    );
    if (ackIds === null) {
      return [];
    }
    const listed = await this.readListedFindings(
      findingsLog,
      takenAt,
      unavailable,
      notes,
    );
    if (listed === null) {
      return [];
    }
    const nowMs = Date.parse(takenAt);
    const cutoffMs = Number.isFinite(nowMs)
      ? nowMs - FINDING_WINDOW_HOURS * 60 * MINUTE_MS
      : null;
    let result: FindingFacts;
    try {
      result = orderedFindings(listed, ackIds, cutoffMs);
    } catch {
      addNote(notes, "findingsLog", true);
      unavailable.push("findings");
      return [];
    }
    if (result.detailUnreadable) {
      addNote(notes, "findingsLog", true);
    }
    return result.findings;
  }

  /** The applied finding acknowledgements in the bounded tick-journal read. */
  private async readAckIds(
    tickJournal: Pick<OrchestratorTickJournalPort, "list">,
    takenAt: string,
    unavailable: OrchestratorSource[],
    notes: Set<string>,
  ): Promise<ReadonlySet<string> | null> {
    const sinceIso = sinceIsoAt(
      takenAt,
      normalizedRetentionDays(this.options.retentionDays),
    );
    let ticks;
    try {
      ticks = await tickJournal.list({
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
    } catch {
      addNote(notes, "tickJournal", true);
      unavailable.push("findings");
      return null;
    }
    try {
      return ackedFindingIds(ticks);
    } catch {
      addNote(notes, "tickJournal", true);
      unavailable.push("findings");
      return null;
    }
  }

  /** The findings list from its bounded recent read. */
  private async readListedFindings(
    findingsLog: Pick<FindingsLogPort, "listRecentFindings">,
    takenAt: string,
    unavailable: OrchestratorSource[],
    notes: Set<string>,
  ): Promise<readonly object[] | null> {
    try {
      const listed = await findingsLog.listRecentFindings({
        sinceIso: sinceIsoAt(takenAt, 1),
      });
      if (listed.outcome !== "listed") {
        throw new Error("finding list unreadable");
      }
      return listed.findings;
    } catch {
      addNote(notes, "findingsLog", true);
      unavailable.push("findings");
      return null;
    }
  }
}
