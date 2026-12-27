/**
 * Which parked runs hold up other work. A run's work order stays active while the run is parked, so a
 * registration that wants one of its files is held, and an order that names it as a prerequisite waits, until
 * somebody closes it. The lane slot is a separate matter: a parked run gives it back, and one that still has
 * it is named too. Pure and read-only: it closes nothing, and what it cannot tell is `unknown`, never free.
 */

import type { CapacityReservationRecord, WorkOrderRecord } from './execution-records.js';
import type { HeldWorkOrderRecord } from './held-work-order.js';
import { pathsOverlap, screenRepoRelativePath } from './held-work-order.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { laneRunJournalState } from './lane-run-journal.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { parkedAtIsoOf } from './stall-attention.js';
import { isTerminalLaneRunState } from './value-objects/LaneRunState.vo.js';

/** The most files named for one waiting order; `filesOmitted` counts the rest. */
export const PARKED_HOLD_MAX_FILES = 10;

export interface ParkedHoldWait {
  readonly workOrderId: string;
  /** `files`: its registration is held on a file. `prerequisite`: it waits for the parked run's order to merge. */
  readonly waitsFor: 'files' | 'prerequisite';
  /** The waiting order's files that the parked run's order owns; `unknown` when they cannot be told. */
  readonly files?: readonly string[] | 'unknown';
  readonly filesOmitted?: number;
  readonly waitedMinutes: number | 'unknown';
}

export interface ParkedHold {
  readonly runId: string;
  readonly workOrderId: string;
  /** `unknown`: the record and the journal of the run disagree, so a resume may be under way. */
  readonly state: 'parked' | 'unknown';
  readonly parkedMinutes: number | 'unknown';
  /** Whether an attempt of the run still has a lane slot. */
  readonly laneSlot: 'held' | 'none';
  readonly waiting: readonly ParkedHoldWait[];
}

export interface ParkedHoldFacts {
  readonly runs: readonly LaneRunRecord[];
  readonly workOrders: readonly WorkOrderRecord[];
  readonly held: readonly HeldWorkOrderRecord[];
  readonly reservations: readonly CapacityReservationRecord[];
}

/** A run that may be parked and has something others need; its journal decides. */
export interface ParkedHoldCandidate {
  readonly run: LaneRunRecord;
  readonly laneSlot: ParkedHold['laneSlot'];
  readonly waiting: readonly ParkedHoldWait[];
}

/** Registration holds files for every order that has not ended, whatever its run does. */
const isActive = (order: WorkOrderRecord): boolean => order.state !== 'merged' && order.state !== 'stopped';

const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Whole minutes since `sinceIso`; an unreadable or future time is unknown. */
function minutesSince(sinceIso: string | null, nowIso: string): number | 'unknown' {
  const elapsed = sinceIso === null ? Number.NaN : Date.parse(nowIso) - Date.parse(sinceIso);
  return elapsed >= 0 ? Math.floor(elapsed / 60_000) : 'unknown';
}

/** The screened form of a path list, or null when one path cannot be trusted. */
function screened(paths: readonly string[] | undefined): readonly string[] | null {
  const out = paths?.map(screenRepoRelativePath);
  return out === undefined || out.includes(null) ? null : (out as string[]);
}

function sharedFiles(order: WorkOrderRecord, record: HeldWorkOrderRecord): Pick<ParkedHoldWait, 'files' | 'filesOmitted'> {
  const owned = screened(order.ownedPaths);
  const wanted = screened(record.request?.ownedPaths);
  const files = owned === null || wanted === null ? [] : wanted.filter((path) => owned.some((other) => pathsOverlap(path, other)));
  if (files.length === 0) {
    return { files: 'unknown' };
  }
  const omitted = files.length - PARKED_HOLD_MAX_FILES;
  return { files: files.slice(0, PARKED_HOLD_MAX_FILES), ...(omitted > 0 ? { filesOmitted: omitted } : {}) };
}

/** The orders waiting for `order`: held registrations first, then dependents, each by id. */
function waitsFor(order: WorkOrderRecord, facts: ParkedHoldFacts, started: ReadonlySet<string>, nowIso: string): ParkedHoldWait[] {
  const files = facts.held
    .filter((record) => record.blockerKind === 'active-work-order' && record.blockerId === order.id)
    .map((record): ParkedHoldWait => ({
      workOrderId: record.workOrderId,
      waitsFor: 'files',
      ...sharedFiles(order, record),
      waitedMinutes: minutesSince(record.heldAtIso, nowIso),
    }));
  const prerequisite = facts.workOrders
    .filter((other) => isActive(other) && !started.has(other.id) && other.prerequisiteWorkOrderIds?.includes(order.id))
    .map((other): ParkedHoldWait => ({
      workOrderId: other.id,
      waitsFor: 'prerequisite',
      waitedMinutes: minutesSince(other.createdAtIso, nowIso),
    }));
  const sorted = (waits: ParkedHoldWait[]): ParkedHoldWait[] => waits.sort((a, b) => byCodeUnit(a.workOrderId, b.workOrderId));
  return [...sorted(files), ...sorted(prerequisite)];
}

/** The runs whose journal must be read: their order is active, and somebody waits for it or a parked record has a slot. */
export function parkedHoldCandidates(facts: ParkedHoldFacts, nowIso: string): readonly ParkedHoldCandidate[] {
  const active = new Map(facts.workOrders.filter(isActive).map((order) => [order.id, order]));
  const started = new Set(facts.runs.map((run) => run.workOrderId));
  const slots = new Set(facts.reservations.filter((entry) => entry.held).map((entry) => entry.attemptId));
  const waits = new Map<string, readonly ParkedHoldWait[]>();
  const candidates: ParkedHoldCandidate[] = [];
  for (const run of facts.runs) {
    const order = active.get(run.workOrderId);
    if (order === undefined) {
      continue;
    }
    const waiting = waits.get(order.id) ?? waitsFor(order, facts, started, nowIso);
    waits.set(order.id, waiting);
    const laneSlot = run.attemptIds.some((id) => slots.has(id)) ? 'held' : 'none';
    if (waiting.length > 0 || (run.parked !== null && laneSlot === 'held')) {
      candidates.push({ run, laneSlot, waiting });
    }
  }
  return candidates;
}

/** The parked runs among the candidates, by their journals; longest parked first, an unknown age before any other. */
export function parkedHoldsOf(
  candidates: readonly ParkedHoldCandidate[],
  journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
  nowIso: string,
): readonly ParkedHold[] {
  const holds: ParkedHold[] = [];
  for (const { run, laneSlot, waiting } of candidates) {
    const entries = journals.get(run.runId) ?? [];
    const state = laneRunJournalState(entries, run.runId);
    const parkedByJournal = state === 'parked';
    if (isTerminalLaneRunState(state) || (!parkedByJournal && run.parked === null)) {
      continue;
    }
    holds.push({
      runId: run.runId,
      workOrderId: run.workOrderId,
      state: parkedByJournal && run.parked !== null ? 'parked' : 'unknown',
      parkedMinutes: parkedByJournal ? minutesSince(parkedAtIsoOf(entries, run.runId), nowIso) : 'unknown',
      laneSlot,
      waiting,
    });
  }
  const age = (hold: ParkedHold): number => (hold.parkedMinutes === 'unknown' ? Number.MAX_SAFE_INTEGER : hold.parkedMinutes);
  return holds.sort((a, b) => age(b) - age(a) || byCodeUnit(a.runId, b.runId));
}
