/**
 * Pure mapping from an optimizer plan to the read-only Lanes panel.
 *
 * The mapper fails closed: an absent plan, a malformed entry or an
 * oversized list has no trustworthy display model and is reported as
 * unavailable rather than as a partial plan.
 *
 * The plan is read in the shape the repository's own optimizer produces, so
 * the panel can show what the domain already computes and never a shape of
 * its own:
 *
 * - `waves`, `held`, `blocked` and `assumedFreeSlots` are the wave plan of
 *   `packages/work-execution/src/domain/wave-planner.ts`: a planned wave
 *   carries a numeric `index` (numbered from one) beside its `unitIds` and
 *   `prerequisites`, `held` lists unit ids as plain strings, a blocked unit
 *   names a `reason` and may name the `blockedBy` unit, and the assumed free
 *   slots are a number.
 * - `conflicts` is a list of conflict edges: two unit ids and a reason code.
 * - `unlockAmendments` is a list of unlock proposals: the unit, the field,
 *   the old and the new value and a reason code.
 * - `staleFindings` is a list of stale findings: the unit and a code, with
 *   an optional severity.
 * - `capacityNotices` is a list of host notices: the host and a message.
 * - `hosts` is a list of host candidates with their slot budget; the panel
 *   shows the free slots of each host.
 *
 * The four wave-plan fields are required; every other section is optional
 * and an absent section means the plan says nothing about it. A plain wave
 * plan is therefore a plan the panel can show, not an unavailable one.
 */

export type OptimizerUnlockStatus = "applied" | "pending";

/** One planned wave of the wave plan. */
export interface OptimizerWave {
  index: number;
  unitIds: string[];
  prerequisites: string[];
}

/** One unit the wave plan could not place, with the reason it could not. */
export interface OptimizerBlockedUnit {
  unitId: string;
  reason: string;
  blockedBy: string | null;
}

/** Two units that conflict, with the reason they conflict. */
export interface OptimizerConflict {
  unitA: string;
  unitB: string;
  reason: string;
}

/** One proposed amendment, shown as data: it is applied by other tooling. */
export interface OptimizerUnlockAmendment {
  unitId: string;
  field: string;
  oldValue: string | string[];
  newValue: string | string[];
  reason: string;
  status: OptimizerUnlockStatus;
}

/** One stale unit, with the code that marked it stale. */
export interface OptimizerStaleFinding {
  unitId: string;
  code: string;
  severity: string | null;
}

/** One notice about a host's capacity. */
export interface OptimizerCapacityNotice {
  hostId: string;
  message: string;
}

/** One host's slot budget; the panel shows the slots it has left. */
export interface OptimizerHostCapacity {
  hostId: string;
  maxSlots: number;
  usedSlots: number;
}

/** The free slots of one host. */
export interface OptimizerFreeSlots {
  hostId: string;
  slots: number;
}

/** The structural optimizer-plan shape consumed by the Lanes panel. */
export interface OptimizerPlanView {
  waves: OptimizerWave[];
  held: string[];
  blocked: OptimizerBlockedUnit[];
  assumedFreeSlots: number;
  conflicts?: OptimizerConflict[];
  unlockAmendments?: OptimizerUnlockAmendment[];
  staleFindings?: OptimizerStaleFinding[];
  capacityNotices?: OptimizerCapacityNotice[];
  hosts?: OptimizerHostCapacity[];
}

export interface OptimizerUnavailableView {
  kind: "unavailable";
}

export interface OptimizerAvailableView {
  kind: "available";
  waves: OptimizerWave[];
  held: string[];
  blocked: OptimizerBlockedUnit[];
  conflicts: OptimizerConflict[];
  unlocks: OptimizerUnlockAmendment[];
  staleFindings: OptimizerStaleFinding[];
  capacityNotices: OptimizerCapacityNotice[];
  freeSlots: OptimizerFreeSlots[];
  assumedFreeSlots: number;
}

export type OptimizerDisplayView =
  OptimizerUnavailableView | OptimizerAvailableView;

const MAX_LIST_ENTRIES = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A list of strings, or undefined when it is not one or is oversized. */
function readStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) {
    return undefined;
  }
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    entries.push(entry);
  }
  return entries;
}

/** A list of parsed entries, or undefined when one entry is malformed. */
function readList<T>(
  value: unknown,
  readEntry: (entry: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) {
    return undefined;
  }
  const entries: T[] = [];
  for (const entry of value) {
    const parsed = readEntry(entry);
    if (parsed === undefined) {
      return undefined;
    }
    entries.push(parsed);
  }
  return entries;
}

/** An optional section: absent means the plan says nothing about it. */
function readOptionalList<T>(
  value: unknown,
  readEntry: (entry: unknown) => T | undefined,
): T[] | undefined {
  if (value === undefined || value === null) {
    return [];
  }
  return readList(value, readEntry);
}

/** A count that is a whole number of zero or more. */
function readCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

/** An optional string: absent or null is no value, a wrong type is a fault. */
function readOptionalString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  return value;
}

function readWave(value: unknown): OptimizerWave | undefined {
  if (!isRecord(value)) return undefined;
  const index = value.index;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 1) {
    return undefined;
  }
  const unitIds = readStringList(value.unitIds);
  if (unitIds === undefined) return undefined;
  const prerequisites = readStringList(value.prerequisites);
  if (prerequisites === undefined) return undefined;
  return { index, unitIds, prerequisites };
}

function readBlockedUnit(value: unknown): OptimizerBlockedUnit | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.unitId !== "string") return undefined;
  if (typeof value.reason !== "string") return undefined;
  const blockedBy = readOptionalString(value.blockedBy);
  if (blockedBy === undefined) return undefined;
  return { unitId: value.unitId, reason: value.reason, blockedBy };
}

function readConflict(value: unknown): OptimizerConflict | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.unitA !== "string") return undefined;
  if (typeof value.unitB !== "string") return undefined;
  if (typeof value.reason !== "string") return undefined;
  return { unitA: value.unitA, unitB: value.unitB, reason: value.reason };
}

/**
 * An amendment's old or new value. The unlock proposals carry a list of
 * paths; a plan that carries a single value is read as that one value.
 */
function readAmendmentValue(value: unknown): string | string[] | undefined {
  if (typeof value === "string") return value;
  return readStringList(value);
}

/**
 * An amendment's state. A proposal carries no state of its own, and a
 * proposal stays pending until other tooling applies it.
 */
function readUnlockStatus(value: unknown): OptimizerUnlockStatus | undefined {
  if (value === undefined || value === null) return "pending";
  if (value === "applied" || value === "pending") return value;
  return undefined;
}

function readUnlockAmendment(
  value: unknown,
): OptimizerUnlockAmendment | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.unitId !== "string") return undefined;
  if (typeof value.field !== "string") return undefined;
  const oldValue = readAmendmentValue(value.oldValue);
  if (oldValue === undefined) return undefined;
  const newValue = readAmendmentValue(value.newValue);
  if (newValue === undefined) return undefined;
  if (typeof value.reason !== "string") return undefined;
  const status = readUnlockStatus(value.status);
  if (status === undefined) return undefined;
  return {
    unitId: value.unitId,
    field: value.field,
    oldValue,
    newValue,
    reason: value.reason,
    status,
  };
}

function readStaleFinding(value: unknown): OptimizerStaleFinding | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.unitId !== "string") return undefined;
  if (typeof value.code !== "string") return undefined;
  const severity = readOptionalString(value.severity);
  if (severity === undefined) return undefined;
  return { unitId: value.unitId, code: value.code, severity };
}

function readCapacityNotice(
  value: unknown,
): OptimizerCapacityNotice | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.hostId !== "string") return undefined;
  if (typeof value.message !== "string") return undefined;
  return { hostId: value.hostId, message: value.message };
}

function readHost(value: unknown): OptimizerHostCapacity | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.hostId !== "string") return undefined;
  const maxSlots = readCount(value.maxSlots);
  if (maxSlots === undefined) return undefined;
  const usedSlots = readCount(value.usedSlots);
  if (usedSlots === undefined) return undefined;
  return { hostId: value.hostId, maxSlots, usedSlots };
}

/**
 * Maps a complete optimizer plan to its display model.
 *
 * Every required field and every field the view reads is checked before a
 * display model is returned. A plan is never truncated into a partial panel:
 * an absent plan, a malformed entry or an oversized list is unavailable.
 */
export function mapOptimizerPlan(plan: unknown): OptimizerDisplayView {
  if (!isRecord(plan)) return { kind: "unavailable" };

  const waves = readList(plan.waves, readWave);
  const held = readStringList(plan.held);
  const blocked = readList(plan.blocked, readBlockedUnit);
  const assumedFreeSlots = readCount(plan.assumedFreeSlots);
  const conflicts = readOptionalList(plan.conflicts, readConflict);
  const unlockAmendments = readOptionalList(
    plan.unlockAmendments,
    readUnlockAmendment,
  );
  const staleFindings = readOptionalList(plan.staleFindings, readStaleFinding);
  const capacityNotices = readOptionalList(
    plan.capacityNotices,
    readCapacityNotice,
  );
  const hosts = readOptionalList(plan.hosts, readHost);

  if (
    waves === undefined ||
    held === undefined ||
    blocked === undefined ||
    assumedFreeSlots === undefined ||
    conflicts === undefined ||
    unlockAmendments === undefined ||
    staleFindings === undefined ||
    capacityNotices === undefined ||
    hosts === undefined
  ) {
    return { kind: "unavailable" };
  }

  const freeSlots = hosts.map((host) => ({
    hostId: host.hostId,
    slots: Math.max(0, host.maxSlots - host.usedSlots),
  }));

  return {
    kind: "available",
    waves,
    held,
    blocked,
    conflicts,
    unlocks: unlockAmendments,
    staleFindings,
    capacityNotices,
    freeSlots,
    assumedFreeSlots,
  };
}
