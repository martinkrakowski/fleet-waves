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
import type { LaneRunJournalEntryRecord } from "../../domain/lane-run-journal.js";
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
  OrchestratorSnapshotPr,
  OrchestratorSnapshotRun,
  OrchestratorSnapshotUnit,
  OrchestratorSource,
} from "../../domain/orchestrator-snapshot.js";

/** The most runs handed on: the domain's plain-data bound. Live runs come first, so a cut only drops history. */
const MAX_RUNS = 4096;
const UNKNOWN_STATE = "unknown";
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_JOURNAL_ENTRIES_PER_RUN = 4096;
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
const MAX_AFTER_REFS = 32;
const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;
const TIER_LABEL_PATTERN = /^tier:\d+$/;
const SAFE_TIER_LABEL_PATTERN = /^tier:[0-2]$/;

/** The run readers form one source: an absent reader makes the runs source unavailable. */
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
  if (typeof qualifier === "string" && KNOWN_PARK_QUALIFIERS.includes(qualifier)) {
    return `${reason}.${qualifier}`;
  }
  return reason;
}

/** A run whose round cannot be read is not mapped: the snapshot type has no unknown round. */
function mapRun(
  record: LaneRunRecord,
  state: string,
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
    state,
    round,
    parkReason,
    ownerHold: ownerHoldOf(record),
    prNumber: typeof prNumber === "number" ? prNumber : null,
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
  let state: string = UNKNOWN_STATE;
  for (const entry of entries) {
    if (entry.kind === "conduct" && entry.runId === runId && entry.state !== null) {
      state = entry.state;
    }
  }
  return state;
}

/**
 * Live runs first (an unknown state counts as live), oldest first, then finished runs newest
 * first (run ids sort by time), cut at the bound. A cut only drops finished history: more live
 * runs than the bound make the whole source unavailable instead of dropping one.
 */
function orderedRuns(
  records: readonly LaneRunRecord[],
  states: ReadonlyMap<string, string>,
): readonly OrchestratorSnapshotRun[] {
  const live: OrchestratorSnapshotRun[] = [];
  const finished: OrchestratorSnapshotRun[] = [];
  for (const record of records) {
    const state = states.get(record.runId) ?? UNKNOWN_STATE;
    const run = mapRun(record, state);
    if (run === null) {
      throw new Error("unreadable run round");
    }
    (isTerminalLaneRunState(state) ? finished : live).push(run);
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
    const runJournal = this.options.runJournal;
    const halt = this.options.halt;
    const executionJournal = this.options.executionJournal;
    const attemptRepo = this.options.attemptRepo;
    return (
      runRepo !== undefined &&
      typeof runRepo.list === "function" &&
      runJournal !== undefined &&
      typeof runJournal.listForRuns === "function" &&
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
      const states = await this.readRunStates(records);
      const runs = orderedRuns(records, states);
      const halt = await this.readHalt();
      const crashedStarts = await this.readCrashedStarts(records, takenAt);
      return { runs, halt, crashedStarts };
    } catch {
      unavailable.push("runs");
      return { runs: [], halt: "halted", crashedStarts: 0 };
    }
  }

  private async readRunStates(
    records: readonly LaneRunRecord[],
  ): Promise<ReadonlyMap<string, string>> {
    const states = new Map<string, string>();
    const journal = this.options.runJournal;
    if (journal === undefined || typeof journal.listForRuns !== "function") {
      throw new Error("lane-run journal unavailable");
    }
    const grouped = await journal.listForRuns(
      records.map((record) => record.runId),
    );
    for (const record of records) {
      const entries = (grouped.get(record.runId) ?? []).slice(
        -MAX_JOURNAL_ENTRIES_PER_RUN,
      );
      states.set(record.runId, conductStateOf(entries, record.runId));
    }
    return states;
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
