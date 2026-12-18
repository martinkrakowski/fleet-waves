// @generated outbound contract scaffold — refined for lane WUO6p.
/**
 * WorkUnitFactsPort reads the facts the optimizer's domain functions need. It
 * is read-only: it never edits a brief, a run or a config, and it never
 * carries a credential, a token or client content.
 *
 * The optimizer is suggest-only, and this port is part of that: it reads what
 * the suggestions are derived from, and it writes nothing.
 *
 * A failed read is `{ ok: false, reason }`: never an empty facts object, never
 * a partial read presented as a whole and never a pass. The facts are raw, as
 * read; the domain validates them, and facts the domain refuses make the plan
 * a refusal rather than an empty plan.
 */

/** One raw unit of the inventory, as read: the nine keys the domain validates. */
export interface WorkUnitFactsUnit {
  readonly id: string;
  readonly repository: string;
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly tier: number;
  readonly venue: string;
  readonly seatHints: readonly string[];
  readonly status: string;
  readonly briefFile: string;
}

/** One raw score of the wave planner: `{ unitId, score }`. */
export interface WorkUnitFactsScore {
  readonly unitId: string;
  readonly score: number;
}

/** One raw merged-evidence entry of the stale detector: `{ unitId, source }`. */
export interface WorkUnitFactsMergedEvidence {
  readonly unitId: string;
  readonly source: string;
}

/** One raw split of the stale detector: `{ parent, parts }`. */
export interface WorkUnitFactsSplit {
  readonly parent: string;
  readonly parts: readonly string[];
}

/** One raw brief read as facts: `{ unitId, venue, tier, acceptanceTitles, ownedPaths, dependsOn }`. */
export interface WorkUnitFactsBrief {
  readonly unitId: string;
  readonly venue: string;
  readonly tier: number;
  readonly acceptanceTitles: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
}

/** One raw generated-file companion: `{ source, companion }`. */
export interface WorkUnitFactsGeneratedCompanion {
  readonly source: string;
  readonly companion: string;
}

/** The raw limits the brief lint applies: `{ maxOwnedFiles }`. */
export interface WorkUnitFactsLimits {
  readonly maxOwnedFiles: number;
}

/** One raw host of a capacity snapshot: `{ name, eligible, maxLanes }`. */
export interface WorkUnitFactsHost {
  readonly name: string;
  readonly eligible: boolean;
  readonly maxLanes: number;
}

/** One raw capacity snapshot: `{ hosts }`. */
export interface WorkUnitFactsCapacity {
  readonly hosts: readonly WorkUnitFactsHost[];
}

/** One raw no-op fix of the seat suggestions: `{ seat, count }`. */
export interface WorkUnitFactsNoOpFix {
  readonly seat: string;
  readonly count: number;
}

/** One raw history entry of the seat suggestions: `{ unitId, parkCount, noOpFixes }`. */
export interface WorkUnitFactsHistory {
  readonly unitId: string;
  readonly parkCount: number;
  readonly noOpFixes: readonly WorkUnitFactsNoOpFix[];
}

/**
 * The raw envelopes the optimizer's domain functions read. Every part is as
 * read from its store, unvalidated; the domain decides what is usable.
 */
export interface WorkUnitFacts {
  /** The work units of the inventory. */
  readonly units: readonly WorkUnitFactsUnit[];
  /** The free slots the plan may assume. */
  readonly freeSlots: number;
  /** The unit scores the wave planner ranks by. */
  readonly scores: readonly WorkUnitFactsScore[];
  /** The evidence that a unit is already merged. */
  readonly mergedEvidence: readonly WorkUnitFactsMergedEvidence[];
  /** The splits: the parent a unit was replaced by, and its parts. */
  readonly splits: readonly WorkUnitFactsSplit[];
  /** The briefs, read as facts. */
  readonly briefs: readonly WorkUnitFactsBrief[];
  /** The ids of every known unit. */
  readonly knownUnitIds: readonly string[];
  /** The ids of the merged units. */
  readonly mergedUnitIds: readonly string[];
  /** The source-to-companion paths the brief lint checks. */
  readonly generatedCompanions: readonly WorkUnitFactsGeneratedCompanion[];
  /** The limits the brief lint applies. */
  readonly limits: WorkUnitFactsLimits;
  /** The capacity the last plan assumed. */
  readonly previousCapacity: WorkUnitFactsCapacity;
  /** The capacity now. */
  readonly currentCapacity: WorkUnitFactsCapacity;
  /** The run history of the units: parks and no-op fix rounds. */
  readonly history: readonly WorkUnitFactsHistory[];
}

export type WorkUnitFactsRefusal = 'facts-unreadable' | 'facts-partial';

export type WorkUnitFactsResult =
  | { readonly ok: true; readonly facts: WorkUnitFacts }
  | { readonly ok: false; readonly reason: WorkUnitFactsRefusal };

export interface WorkUnitFactsPort {
  /** Reads the facts of every store the optimizer reads; a failed read is a refusal. */
  readFacts(): Promise<WorkUnitFactsResult>;
}
