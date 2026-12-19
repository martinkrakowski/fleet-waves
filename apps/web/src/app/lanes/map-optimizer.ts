/**
 * Pure mapping from an optimizer plan to the read-only Lanes panel.
 *
 * The mapper fails closed: an absent plan, a malformed entry or an
 * oversized list has no trustworthy display model and is reported as
 * unavailable rather than as a partial plan.
 *
 * The plan is read in the shape the repository's own optimizer produces, so
 * the panel can show what the domain already computes and never a shape of
 * its own. That shape is the `OptimizerPlan` of
 * `packages/work-execution/src/application/ports/out/OptimizerPlanPort.out-port.ts`:
 *
 * - `assumedCapacity` is `{ freeSlots, hosts }`: the free slots the plan
 *   planned against and the number of hosts it counted. The hosts themselves
 *   stay in the capacity notices, which name them.
 * - `waves` is a list of planned waves: a numeric `index` (numbered from
 *   one) beside the wave's `unitIds` and `prerequisites`.
 * - `held` lists the unit ids an active or parked unit holds.
 * - `blocked` lists the units no wave could take: the unit, its `reason` and
 *   the `blockedBy` unit when there is one.
 * - `conflicts` is a list of conflict edges: two unit ids and a reason code.
 *   The edge also carries the shared paths; the panel shows the two units
 *   and the reason they conflict.
 * - `unlockAmendments` is a list of unlock proposals: the unit, the field,
 *   the old and the new value and a reason code. A proposal carries no state
 *   of its own and stays pending until other tooling applies it.
 * - `stale` is a list of stale findings: the unit, a code and a severity.
 * - `capacityNotices` is a list of capacity notices: the host, a code and the
 *   `from` and the `to` of the change.
 *
 * The waves, the held units, the blocked units and the assumed capacity are
 * required; every other section is optional and an absent section means the
 * plan says nothing about it. A plan in the repository's shape is therefore a
 * plan the panel can show, not an unavailable one.
 */

export type OptimizerUnlockStatus = "applied" | "pending";

/** One planned wave of the wave plan. */
export interface OptimizerWave {
  readonly index: number;
  readonly unitIds: readonly string[];
  readonly prerequisites: readonly string[];
}

/** One unit the wave plan could not place, as the plan carries it. */
export interface OptimizerBlockedUnit {
  readonly unitId: string;
  readonly reason: string;
  readonly blockedBy?: string;
}

/** Two units that conflict, with the reason they conflict. */
export interface OptimizerConflict {
  readonly unitA: string;
  readonly unitB: string;
  readonly reason: string;
}

/** One proposed amendment as the plan carries it: a proposal, with no state. */
export interface OptimizerUnlockProposal {
  readonly unitId: string;
  readonly field: string;
  readonly oldValue: readonly string[] | string;
  readonly newValue: readonly string[] | string;
  readonly reason: string;
  readonly status?: OptimizerUnlockStatus;
}

/** One stale unit, as the plan carries it. */
export interface OptimizerStaleFinding {
  readonly unitId: string;
  readonly code: string;
  readonly severity?: string;
}

/** One notice about a host's capacity. */
export interface OptimizerCapacityNotice {
  readonly host: string;
  readonly code: string;
  readonly from: boolean | number | null;
  readonly to: boolean | number | null;
}

/** The capacity the plan assumed: its free slots and the hosts it counted. */
export interface OptimizerAssumedCapacity {
  readonly freeSlots: number;
  readonly hosts: number;
}

/**
 * The optimizer-plan shape the Lanes panel reads: the repository's own
 * `OptimizerPlan`, declared here as a structural type so the web package
 * needs no dependency on the work-execution package.
 */
export interface OptimizerPlanView {
  readonly generatedAt?: string;
  readonly assumedCapacity: OptimizerAssumedCapacity;
  readonly waves: readonly OptimizerWave[];
  readonly held: readonly string[];
  readonly blocked: readonly OptimizerBlockedUnit[];
  readonly conflicts?: readonly OptimizerConflict[];
  readonly unlockAmendments?: readonly OptimizerUnlockProposal[];
  readonly stale?: readonly OptimizerStaleFinding[];
  readonly capacityNotices?: readonly OptimizerCapacityNotice[];
}

/** One blocked unit as the panel shows it: the unit behind the block. */
export interface OptimizerBlocked {
  readonly unitId: string;
  readonly reason: string;
  readonly blockedBy: string | null;
}

/** One proposed amendment as the panel shows it: the proposal and its state. */
export interface OptimizerUnlockAmendment {
  readonly unitId: string;
  readonly field: string;
  readonly oldValue: readonly string[] | string;
  readonly newValue: readonly string[] | string;
  readonly reason: string;
  readonly status: OptimizerUnlockStatus;
}

/** One stale unit as the panel shows it: the code and the severity. */
export interface OptimizerStale {
  readonly unitId: string;
  readonly code: string;
  readonly severity: string | null;
}

export interface OptimizerUnavailableView {
  kind: "unavailable";
}

export interface OptimizerAvailableView {
  kind: "available";
  generatedAt: string | null;
  waves: readonly OptimizerWave[];
  held: readonly string[];
  blocked: readonly OptimizerBlocked[];
  conflicts: readonly OptimizerConflict[];
  unlocks: readonly OptimizerUnlockAmendment[];
  stale: readonly OptimizerStale[];
  capacityNotices: readonly OptimizerCapacityNotice[];
  /** The free slots the plan assumed, across the hosts it counted. */
  freeSlots: number;
  /** The hosts the plan counted. */
  hosts: number;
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

/** The capacity the plan assumed: its free slots and the hosts it counted. */
function readAssumedCapacity(
  value: unknown,
): OptimizerAssumedCapacity | undefined {
  if (!isRecord(value)) return undefined;
  const freeSlots = readCount(value.freeSlots);
  if (freeSlots === undefined) return undefined;
  const hosts = readCount(value.hosts);
  if (hosts === undefined) return undefined;
  return { freeSlots, hosts };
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

function readBlockedUnit(value: unknown): OptimizerBlocked | undefined {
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
function readAmendmentValue(
  value: unknown,
): readonly string[] | string | undefined {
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

function readStaleFinding(value: unknown): OptimizerStale | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.unitId !== "string") return undefined;
  if (typeof value.code !== "string") return undefined;
  const severity = readOptionalString(value.severity);
  if (severity === undefined) return undefined;
  return { unitId: value.unitId, code: value.code, severity };
}

/**
 * One bound of a capacity notice: the eligibility of a host for the drained
 * and undrained codes, and the lane budget for the other codes. A side a
 * host is absent from is null.
 */
function readNoticeBound(
  value: unknown,
): boolean | number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function readCapacityNotice(
  value: unknown,
): OptimizerCapacityNotice | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.host !== "string") return undefined;
  if (typeof value.code !== "string") return undefined;
  const from = readNoticeBound(value.from);
  if (from === undefined) return undefined;
  const to = readNoticeBound(value.to);
  if (to === undefined) return undefined;
  return { host: value.host, code: value.code, from, to };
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

  const assumedCapacity = readAssumedCapacity(plan.assumedCapacity);
  const waves = readList(plan.waves, readWave);
  const held = readStringList(plan.held);
  const blocked = readList(plan.blocked, readBlockedUnit);
  const conflicts = readOptionalList(plan.conflicts, readConflict);
  const unlockAmendments = readOptionalList(
    plan.unlockAmendments,
    readUnlockAmendment,
  );
  const stale = readOptionalList(plan.stale, readStaleFinding);
  const capacityNotices = readOptionalList(
    plan.capacityNotices,
    readCapacityNotice,
  );
  const generatedAt = readOptionalString(plan.generatedAt);

  if (
    assumedCapacity === undefined ||
    waves === undefined ||
    held === undefined ||
    blocked === undefined ||
    conflicts === undefined ||
    unlockAmendments === undefined ||
    stale === undefined ||
    capacityNotices === undefined ||
    generatedAt === undefined
  ) {
    return { kind: "unavailable" };
  }

  return {
    kind: "available",
    generatedAt,
    waves,
    held,
    blocked,
    conflicts,
    unlocks: unlockAmendments,
    stale,
    capacityNotices,
    freeSlots: assumedCapacity.freeSlots,
    hosts: assumedCapacity.hosts,
  };
}
