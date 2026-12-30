/**
 * The pure feature-progress read model (feature-progress view plan §3, §6,
 * PV2). One row per feature set, with the plan's numbers and the honesty
 * fields. Pure domain code: never throws, never performs anything; time
 * enters only through `nowIso`; untrusted input is read only through
 * `snapshotPlainData` bounded by `FEATURE_PROGRESS_LIMITS` (one
 * `Reflect.ownKeys` enumeration per object, so every check is cost-bounded),
 * and every refusal is a named reason, never a throw.
 */

import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import type {
  BoardFacts,
  BoardOptions,
  BoardPlanFact,
  BoardPlannedLaneFact,
  BoardPolicy,
  BoardProjectFact,
  LaneRef,
  SourceReading,
} from './work-board-facts.js';
import { DEFAULT_BOARD_POLICY } from './work-board-facts.js';
import { deriveWorkBoard, resolveLaneAlias } from './work-board.js';
import type { BoardLaneCard, WorkBoard } from './work-board.js';

export const FEATURE_PROGRESS_SCHEMA_VERSION = 1 as const;

/**
 * Bounds sized from realistic installation counts (plan §6, PV2): ~40 plans
 * × 15 lanes (≈ 24k nodes) plus ~1,000 work orders, attempts, runs, merges
 * and links each (≈ 110k nodes) — roughly 135k–160k nodes in total. Live
 * installations already hold several thousand attempts, so the array and
 * node bounds leave eight times the 8,192-attempt mark as headroom: a
 * store of ~9k attempts stays far inside, and only a hostile or runaway
 * installation past 65,536 array items or 2,097,152 nodes is refused.
 */
export const FEATURE_PROGRESS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 12,
  maxKeys: 64,
  maxArrayLength: 65_536,
  maxNodes: 2_097_152,
  maxStringLength: 16_384,
});

/** The sources the numbers need; a partial read never yields a percentage. */
export const FEATURE_PROGRESS_REQUIRED_SOURCES = [
  'plans',
  'work-orders',
  'attempts',
  'runs',
  'declarations',
  'pr-links',
  'merge-records',
  'owner-items',
  'questions',
  'project-profiles',
] as const satisfies readonly BoardProgressSource[];
type BoardProgressSource = SourceReading['source'];

/** `null` is "Ungrouped": a plan with no feature set is shown, never hidden. */
export type FeatureSetRef = { readonly id: string; readonly title: string } | null;

export interface FeatureProgressCounts {
  readonly merged: number;
  readonly inFlight: number;
  readonly parked: number;
  readonly queued: number;
  readonly excluded: number;
  readonly rollup: number;
  readonly totalCounted: number;
}

export type FeatureProgressRowStatus = 'ready' | 'no-units' | 'not-read';

export interface FeatureProgressRow {
  readonly featureSetId: string | null;
  readonly title: string;
  readonly status: FeatureProgressRowStatus;
  readonly percentDone: number | null;
  readonly counts: FeatureProgressCounts | null;
  readonly unlinkedMergedCount: number | null;
  readonly planIds: readonly string[];
  readonly notRead: readonly SourceReading[];
}

export interface FeatureProgressView {
  readonly schemaVersion: typeof FEATURE_PROGRESS_SCHEMA_VERSION;
  readonly readAtIso: string;
  readonly sources: readonly SourceReading[];
  readonly complete: boolean;
  readonly featureSets: readonly FeatureProgressRow[];
}

export type FeatureProgressFailureReason =
  | 'invalid-now'
  | 'invalid-policy'
  | 'invalid-since'
  | 'invalid-detector'
  | 'hostile-facts'
  | 'unreadable-facts';

export type FeatureProgressResult =
  | { readonly ok: true; readonly progress: FeatureProgressView }
  | { readonly ok: false; readonly reason: FeatureProgressFailureReason };

export interface FeatureProgressOptions extends BoardOptions {
  /**
   * The projects whose plans and lanes the rows show; null or absent shows
   * every project. The selection is applied to the derived board, never to the
   * facts: a lane can wait for a lane, or be linked against a merge, of a
   * project outside the selection, so the facts always stay complete.
   */
  readonly projectIds?: readonly string[] | null;
}

/** Plan ids in the row: `<projectId>/<planId>`, so ids never collide across projects. */
const PLAN_KEYS: readonly (keyof BoardFacts)[] = [
  'projects', 'plans', 'workOrders', 'attempts', 'runs', 'declarations', 'links',
  'linkConflicts', 'merges', 'mergeIntegrity', 'forgeObservations', 'ownerItems',
  'questions', 'reviewCounts', 'reservations', 'briefReads', 'sources',
];

/**
 * Shape guard over the snapshot facts: every array field must really be an
 * array (an array-like record or a wrong primitive is hostile), and the
 * slot budget a number or null. One pass over the fixed field list, so O(own
 * keys) with no enumeration of the values.
 */
function factsShapeIsPlain(facts: unknown): facts is BoardFacts {
  if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) return false;
  const record = facts as Record<string, unknown>;
  for (const key of PLAN_KEYS) {
    if (!Array.isArray(record[key])) return false;
  }
  if (typeof record['slotBudget'] !== 'number' && record['slotBudget'] !== null) return false;
  for (const plan of record['plans'] as readonly unknown[]) {
    if (!planShapeIsPlain(plan)) return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A plan's grouping fields must be the declared primitives: a runtime string
 * `featureSet` or a non-string id/title is refused instead of grouping a row
 * from undefined values. O(plans).
 */
function planShapeIsPlain(plan: unknown): boolean {
  if (!isPlainRecord(plan)) return false;
  if (typeof plan['projectId'] !== 'string' || typeof plan['planId'] !== 'string') return false;
  const set = plan['featureSet'];
  if (set === undefined || set === null) return true;
  return isPlainRecord(set) && typeof set['id'] === 'string' && typeof set['title'] === 'string';
}

/**
 * Policy and options must be plain records; `sinceIso` a string, null or
 * absent; `projectIds` a list of strings, null or absent. O(project ids).
 */
function optionsShapeIsPlain(policy: unknown, options: unknown): boolean {
  if (!isPlainRecord(policy) || !isPlainRecord(options)) return false;
  const projectIds = options['projectIds'];
  if (projectIds !== undefined && projectIds !== null) {
    if (!Array.isArray(projectIds) || !projectIds.every((id) => typeof id === 'string')) return false;
  }
  const since = options['sinceIso'];
  return since === undefined || since === null || typeof since === 'string';
}

/**
 * The snapshot never refuses `__proto__`/`constructor`/`prototype` own keys
 * (it copies them safely), so the prototype-polluting refusal happens here:
 * one walk over the frozen snapshot, O(nodes) with no value echo.
 */
function snapshotHasPollutingKey(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (snapshotHasPollutingKey(item, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
  }
  for (const item of Object.values(value)) {
    if (snapshotHasPollutingKey(item, seen)) return true;
  }
  return false;
}

interface Group {
  readonly id: string | null;
  title: string;
  readonly plans: BoardPlanFact[];
  readonly planIds: string[];
  readonly projectIds: Set<string>;
  readonly cards: BoardLaneCard[];
}

/** Feature sets by title (then id), Ungrouped last. */
function compareRows(a: FeatureProgressRow, b: FeatureProgressRow): number {
  if (a.featureSetId === null && b.featureSetId !== null) return 1;
  if (b.featureSetId === null && a.featureSetId !== null) return -1;
  const byTitle = a.title.localeCompare(b.title);
  if (byTitle !== 0) return byTitle;
  return (a.featureSetId ?? '').localeCompare(b.featureSetId ?? '');
}

function planLaneOf(ref: Extract<LaneRef, { kind: 'plan' }>, plan: BoardPlanFact): BoardPlannedLaneFact | null {
  const found = resolveLaneAlias(plan.lanes, ref.laneId);
  return found.outcome === 'resolved' ? found.lane : null;
}

/**
 * The board's own column rules (plan §3), per card. A dropped or deferred
 * lane is excluded by its plan status first: such a lane can already have
 * been started or merged, so its placement may be `in-flight` or `done`
 * (the board shows the lane where reality put it), but the requirement is
 * that dropped/deferred lanes leave the denominator whatever their
 * placement.
 */
function classify(card: BoardLaneCard, counts: {
  merged: number;
  inFlight: number;
  parked: number;
  queued: number;
  excluded: number;
}): void {
  if (card.planStatus === 'dropped' || card.planStatus === 'deferred') {
    counts.excluded += 1;
  } else if (card.placement === 'done') {
    counts.merged += 1;
  } else if (card.placement === 'waiting') {
    counts.parked += 1;
  } else if (card.placement === 'in-flight') {
    if (card.step !== null && card.step.kind === 'run' && card.step.state === 'parked') {
      counts.parked += 1;
    } else {
      counts.inFlight += 1;
    }
  } else if (card.placement === 'queued') {
    counts.queued += 1;
  } else {
    counts.excluded += 1;
  }
}

export function deriveFeatureProgress(
  facts: BoardFacts,
  nowIso: string,
  isProxy: IsProxy,
  policy: BoardPolicy = DEFAULT_BOARD_POLICY,
  options: FeatureProgressOptions = {},
): FeatureProgressResult {
  // The detector is trusted plumbing, so it is validated first: anything but
  // a function is a caller error, not hostile input.
  if (typeof isProxy !== 'function') return { ok: false, reason: 'invalid-detector' };

  // Every untrusted argument is read only through the snapshot; a refusal
  // (Proxy, getter, sparse hole, array-like, oversized shape, cycle) is
  // hostile-facts, never a read of the value.
  const safeFactsSnapshot = snapshotPlainData(facts, isProxy, FEATURE_PROGRESS_LIMITS);
  const safePolicySnapshot = snapshotPlainData(policy, isProxy, FEATURE_PROGRESS_LIMITS);
  const safeOptionsSnapshot = snapshotPlainData(options, isProxy, FEATURE_PROGRESS_LIMITS);
  if (!safeFactsSnapshot.ok || !safePolicySnapshot.ok || !safeOptionsSnapshot.ok) {
    return { ok: false, reason: 'hostile-facts' };
  }
  const snapshotValue: unknown = safeFactsSnapshot.value;
  const safePolicyValue: unknown = safePolicySnapshot.value;
  const safeOptionsValue: unknown = safeOptionsSnapshot.value;
  if (
    snapshotHasPollutingKey(snapshotValue, new Set<object>()) ||
    snapshotHasPollutingKey(safePolicyValue, new Set<object>()) ||
    snapshotHasPollutingKey(safeOptionsValue, new Set<object>())
  ) {
    return { ok: false, reason: 'hostile-facts' };
  }
  if (!optionsShapeIsPlain(safePolicyValue, safeOptionsValue)) {
    return { ok: false, reason: 'hostile-facts' };
  }
  if (!factsShapeIsPlain(snapshotValue)) {
    return { ok: false, reason: 'hostile-facts' };
  }
  const safeFacts = snapshotValue;
  const safePolicy = safePolicySnapshot.value as BoardPolicy;
  const safeOptions = safeOptionsSnapshot.value as FeatureProgressOptions;

  // nowIso, policy and sinceIso are validated by the board's own rules; the
  // reasons map one to one onto this view's reasons.
  const boardResult = deriveWorkBoard(safeFacts, nowIso, safePolicy, safeOptions);
  if (!boardResult.ok) return { ok: false, reason: boardResult.reason };
  const board: WorkBoard = boardResult.board;

  // The board above is the whole installation's; only its plans and cards are
  // selected here, so a selected lane reads exactly as it does on that board.
  const selectedProjects =
    safeOptions.projectIds === undefined || safeOptions.projectIds === null ? null : new Set(safeOptions.projectIds);
  const isSelected = (projectId: string): boolean => selectedProjects === null || selectedProjects.has(projectId);

  // A required source that was not read (or is absent from the readings)
  // means no number is computed at all (plan §3, honesty fields). Any status
  // other than `read` is unread: an unexpected runtime status such as
  // `unknown` never yields a percentage from a possibly partial read.
  const notReadRequired: SourceReading[] = board.sources.filter(
    (reading) =>
      reading.status !== 'read' &&
      (FEATURE_PROGRESS_REQUIRED_SOURCES as readonly string[]).includes(reading.source),
  );

  // Group imported plans by feature set. The id is the identity; the title is
  // the lexicographically smallest among the plans sharing it, so the row is
  // deterministic whatever the plan order.
  const groups = new Map<string, Group>();
  const repositoryByProject = new Map<string, string>();
  for (const project of safeFacts.projects as readonly BoardProjectFact[]) {
    repositoryByProject.set(project.projectId, project.repository);
  }
  const groupKey = (id: string | null): string => (id === null ? 'n' : 's:' + id);
  const groupFor = (id: string | null): Group => {
    const key = groupKey(id);
    let group = groups.get(key);
    if (!group) {
      group = {
        id,
        title: id === null ? 'Ungrouped' : '',
        plans: [],
        planIds: [],
        projectIds: new Set<string>(),
        cards: [],
      };
      groups.set(key, group);
    }
    return group;
  };

  const featureSetOf = (fact: BoardPlanFact): { id: string | null; title: string } =>
    fact.featureSet
      ? { id: fact.featureSet.id, title: fact.featureSet.title }
      : { id: null, title: 'Ungrouped' };

  for (const plan of safeFacts.plans as readonly BoardPlanFact[]) {
    if (!isSelected(plan.projectId)) continue;
    const set = featureSetOf(plan);
    const group = groupFor(set.id);
    if (group.title === '' || (set.id !== null && set.title.localeCompare(group.title) < 0)) {
      group.title = set.title;
    }
    group.plans.push(plan);
    group.planIds.push(plan.projectId + '/' + plan.planId);
    group.projectIds.add(plan.projectId);
  }

  // Each board card belongs to its plan's feature set; a work-order card, or
  // a plan lane whose plan was not imported, is Ungrouped.
  const planByKey = new Map<string, BoardPlanFact>();
  for (const plan of safeFacts.plans as readonly BoardPlanFact[]) {
    planByKey.set(plan.projectId + '/' + plan.planId, plan);
  }
  for (const card of board.lanes) {
    if (!isSelected(card.projectId)) continue;
    let target: Group;
    if (card.ref.kind === 'plan') {
      const plan = planByKey.get(card.ref.projectId + '/' + card.ref.planId);
      target = plan ? groupFor(featureSetOf(plan).id) : groupFor(null);
    } else {
      target = groupFor(null);
    }
    target.cards.push(card);
  }

  // Ungrouped exists only when something is in it (plan §3).
  const rows: FeatureProgressRow[] = [];
  for (const group of groups.values()) {
    if (group.id === null && group.plans.length === 0 && group.cards.length === 0) continue;
    const planIds = group.planIds.slice().sort((a, b) => a.localeCompare(b));

    if (notReadRequired.length > 0) {
      rows.push({
        featureSetId: group.id,
        title: group.title,
        status: 'not-read',
        percentDone: null,
        counts: null,
        unlinkedMergedCount: null,
        planIds,
        notRead: notReadRequired,
      });
      continue;
    }

    const counts = { merged: 0, inFlight: 0, parked: 0, queued: 0, excluded: 0, rollup: 0 };
    for (const card of group.cards) {
      if (card.ref.kind === 'plan') {
        const plan = planByKey.get(card.ref.projectId + '/' + card.ref.planId);
        const lane = plan ? planLaneOf(card.ref, plan) : null;
        if (lane !== null && lane.rollupOf === true) {
          counts.rollup += 1;
          continue;
        }
      }
      classify(card, counts);
    }
    const totalCounted = counts.merged + counts.inFlight + counts.parked + counts.queued;

    const repositories = new Set<string>();
    for (const projectId of group.projectIds) {
      const repository = repositoryByProject.get(projectId);
      if (repository !== undefined) repositories.add(repository);
    }
    const linked = new Set<string>();
    for (const link of safeFacts.links) {
      linked.add(link.repository + '#' + String(link.number));
    }
    let unlinkedMergedCount = 0;
    for (const merge of safeFacts.merges) {
      if (linked.has(merge.repository + '#' + String(merge.number))) continue;
      if (repositories.has(merge.repository)) unlinkedMergedCount += 1;
    }

    rows.push({
      featureSetId: group.id,
      title: group.title,
      status: totalCounted === 0 ? 'no-units' : 'ready',
      percentDone: totalCounted === 0 ? null : Math.floor((counts.merged * 100) / totalCounted),
      counts: { ...counts, totalCounted },
      unlinkedMergedCount,
      planIds,
      notRead: [],
    });
  }

  rows.sort(compareRows);

  return {
    ok: true,
    progress: {
      schemaVersion: FEATURE_PROGRESS_SCHEMA_VERSION,
      readAtIso: board.readAtIso,
      sources: board.sources,
      complete: notReadRequired.length === 0,
      featureSets: rows,
    },
  };
}
