/**
 * Which briefs can be dispatched now, and why not the others. Pure: the caller reads the brief
 * folder, the records, main and the open pull requests; this module gives every unit one reason.
 *
 * It selects nothing for dispatch (`evaluateQueueCandidates` does); it explains. Whether two units
 * overlap is decided only by the admission predicate `laneRunOwnedPathsOverlap`, so a unit called
 * ready here is not turned away there for its paths. What cannot be known is `unknown`, never ready.
 */
import { laneRunOwnedPathsOverlap } from './lane-run-packages.js';
import type { WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';

/**
 * The reasons in the order they are decided: the first that holds is the unit's reason. The lint comes
 * late, so `lint-not-run` lists exactly the units that only a lint result keeps from being ready.
 * (`unknown` is also given earlier, where a value that a check needs cannot be read.)
 */
export const READY_UNIT_REASONS = [
  'merged',
  'in-progress',
  'held',
  'notes-missing',
  'depends',
  'over-budget',
  'overlaps-run',
  'overlaps-pull-request',
  'unknown',
  'lint-refused',
  'lint-not-run',
  'overlaps-ready-unit',
  'ready',
] as const;
export type ReadyUnitReason = (typeof READY_UNIT_REASONS)[number];

/** The dispatch script's required keys, and DEPENDS: without it nobody can say what must merge first. */
const REQUIRED_KEYS = ['TIER', 'OWNED', 'ALLOWED', 'GATE', 'VERIFY', 'DEPENDS'] as const;
const NOTE_LINE = /^([A-Z_]+):(.*)$/;
const UNIT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NEW_MARK = /\(new\)$/i;
const NO_DEPENDENCY = new Set(['none', '-', '—']);

export interface ReadyUnitNotes {
  readonly missingKeys: readonly string[];
  readonly tier: number | null;
  readonly ownedPaths: readonly string[];
  /** The owned paths the brief marks `(new)`: a file it creates. */
  readonly newPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly prTitle: string | null;
  /** The key whose value could not be read, else null. */
  readonly unreadableKey: string | null;
}

function noteValues(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = NOTE_LINE.exec(line);
    if (match !== null && !values.has(match[1])) {
      values.set(match[1], match[2].trim());
    }
  }
  return values;
}

const splitList = (value: string, separator: RegExp): string[] =>
  value.split(separator).map((item) => item.trim()).filter((item) => item !== '');

/** Reads one `<unit>.notes.md`: `KEY: value` lines, the first of a key counts. A remark in brackets is no dependency. */
export function parseReadyUnitNotes(text: string): ReadyUnitNotes {
  const values = noteValues(text);
  const tier = /^[012](?!\d)/.exec(values.get('TIER') ?? '');
  const owned = splitList((values.get('OWNED') ?? '').replaceAll('`', ''), /,/).map((item) => ({
    path: item.replace(NEW_MARK, '').trim(),
    isNew: NEW_MARK.test(item),
  }));
  const dependsOn = splitList((values.get('DEPENDS') ?? '').replace(/\([^()]*\)/g, ' ').replaceAll('`', ''), /[\s,]+/)
    .filter((item) => !NO_DEPENDENCY.has(item.toLowerCase()));
  let unreadableKey: string | null = null;
  if (values.has('TIER') && tier === null) {
    unreadableKey = 'TIER';
  } else if (values.has('OWNED') && (owned.length === 0 || owned.some(({ path }) => /[\s{}]/.test(path)))) {
    unreadableKey = 'OWNED';
  } else if (dependsOn.some((item) => !UNIT_ID.test(item))) {
    unreadableKey = 'DEPENDS';
  }
  return {
    missingKeys: REQUIRED_KEYS.filter((key) => !values.has(key)),
    tier: tier === null ? null : Number(tier[0]),
    ownedPaths: owned.map(({ path }) => path),
    newPaths: owned.filter(({ isNew }) => isNew).map(({ path }) => path),
    dependsOn,
    prTitle: values.get('PR_TITLE')?.replace(/^`|`$/g, '').trim() || null,
    unreadableKey,
  };
}

export type ReadyUnitLint = 'clean' | 'refused' | 'not-run' | 'older-than-brief';

export interface ReadyUnitBrief {
  readonly unitId: string;
  /** Null: the unit has no notes file. */
  readonly notes: ReadyUnitNotes | null;
  /** The name of the hold marker beside the brief, else null. */
  readonly holdFile: string | null;
  readonly lint: ReadyUnitLint;
}

export interface ReadyUnitWorkOrder {
  readonly workOrderId: string;
  readonly laneId: string;
  readonly state: WorkOrderStateValue;
  readonly ownedPaths: readonly string[];
}

export interface ReadyUnitPullRequest {
  readonly number: number;
  readonly headRef: string;
}

export interface ReadyUnitFacts {
  readonly briefs: readonly ReadyUnitBrief[];
  readonly workOrders: readonly ReadyUnitWorkOrder[];
  /** What the attempts of a lane cost, by lane id; `unmeasured` counts the attempts without a reading. */
  readonly spendByLane: ReadonlyMap<string, { readonly usd: number; readonly unmeasured: number }>;
  readonly unitBudgetUsd: number | null;
  /** The subjects on main, and the title line of each merge commit. */
  readonly mainSubjects: readonly string[];
  readonly mainPaths: ReadonlySet<string>;
  /** Pull requests merged into main; null when they could not be read. */
  readonly mergedPullRequests: readonly ReadyUnitPullRequest[] | null;
  /** Open pull requests; null when they could not be listed, `files` null when a list could not be read in full. */
  readonly openPullRequests: readonly (ReadyUnitPullRequest & { readonly files: readonly string[] | null })[] | null;
}

export interface ReadyUnit {
  readonly unitId: string;
  readonly tier: number | null;
  readonly reason: ReadyUnitReason;
  /** What the reason names: the hold file, the missing dependency, the other run, the path. */
  readonly detail: string;
  /** How many units that are not merged wait for this one, directly or through another. */
  readonly unblocks: number;
  readonly spentUsd: number;
  readonly unmeasuredAttempts: number;
}

export interface ReadyUnitsReport {
  readonly counts: Readonly<Record<ReadyUnitReason, number>>;
  /** Ready units first, then the others; each part by most unblocked, then the lower tier, then the id. */
  readonly units: readonly ReadyUnit[];
}

const isActive = (order: ReadyUnitWorkOrder): boolean => order.state !== 'merged' && order.state !== 'stopped';
const laneOf = (unitId: string): string => `lane-${unitId.toLowerCase()}`;
const compareText = (left: string, right: string): number => Number(left > right) - Number(left < right);
const withoutNumber = (title: string): string => title.replace(/\(#\d+\)$/, '').trim();
/** A `helper/<unit>` branch names its unit exactly; a suffix could be another unit's name, so none is cut off. */
const branchUnit = (headRef: string): string | null => /^helper\/(.+)$/.exec(headRef)?.[1]?.toLowerCase() ?? null;

/** The unit ids that a subject names: `ID: …`, `… (ID)` or `… [ID]`. */
function subjectTags(subject: string): readonly string[] {
  const lead = /^([A-Za-z0-9][\w.-]*):/.exec(subject)?.[1];
  const bracketed = [...subject.matchAll(/[([]([A-Za-z][\w.-]*)[)\]]/g)].map((match) => match[1]);
  return lead === undefined ? bracketed : [lead, ...bracketed];
}

/** The units whose `helper/<unit>` branch was merged, with the number of the pull request. */
function mergedBranches(facts: ReadyUnitFacts): ReadonlyMap<string, string> {
  const merges = facts.mainSubjects.map((subject) => /^Merge pull request (#\d+) from [^/\s]+\/(\S+)$/.exec(subject));
  const pulls = [
    ...merges.flatMap((merge) => (merge === null ? [] : [{ name: merge[1], headRef: merge[2] }])),
    ...(facts.mergedPullRequests ?? []).map(({ number, headRef }) => ({ name: `#${number}`, headRef })),
  ];
  const branches = new Map<string, string>();
  for (const { name, headRef } of pulls) {
    const unit = branchUnit(headRef);
    if (unit !== null) {
      branches.set(unit, name);
    }
  }
  return branches;
}

/** Says what proves that a unit merged, or null: no proof found is not a proof that it did not merge. */
function mergeEvidence(facts: ReadyUnitFacts): (unitId: string, prTitle: string | null) => string | null {
  const orders = new Map<string, string>();
  for (const order of facts.workOrders) {
    if (order.state === 'merged') {
      orders.set(order.laneId.toLowerCase(), order.workOrderId);
    }
  }
  const subjects = facts.mainSubjects.filter((subject) => !/^Revert\b/i.test(subject));
  const tags = new Set(subjects.flatMap(subjectTags));
  const titles = new Set(subjects.map(withoutNumber));
  const branches = mergedBranches(facts);
  return (unitId, prTitle) =>
    orders.get(laneOf(unitId)) ??
    branches.get(unitId.toLowerCase()) ??
    (tags.has(unitId) || (prTitle !== null && titles.has(withoutNumber(prTitle))) ? 'named by a commit on main' : null);
}

/** For each unit the number of listed units that wait for it, directly or through another. */
function unblockCounts(dependsOn: ReadonlyMap<string, readonly string[]>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const unit of dependsOn.keys()) {
    const seen = new Set<string>([unit]);
    const open = [...(dependsOn.get(unit) ?? [])];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      if (!seen.has(next)) {
        seen.add(next);
        counts.set(next, (counts.get(next) ?? 0) + 1);
        open.push(...(dependsOn.get(next) ?? []));
      }
    }
  }
  return counts;
}

interface Verdict {
  readonly reason: ReadyUnitReason;
  readonly detail: string;
}

/** The first owned path that contends with the other side, or null; the repository is one and the same. */
function firstOverlap(owned: readonly string[], other: readonly string[]): string | null {
  const contends = (path: string): boolean =>
    laneRunOwnedPathsOverlap({ repository: '', ownedPaths: [path] }, { repository: '', ownedPaths: other });
  return other.length === 0 ? null : (owned.find(contends) ?? null);
}

function overlapVerdict(owned: readonly string[], facts: ReadyUnitFacts): Verdict | null {
  for (const order of facts.workOrders) {
    const path = isActive(order) ? firstOverlap(owned, order.ownedPaths) : null;
    if (path !== null) {
      return { reason: 'overlaps-run', detail: `${order.workOrderId}: ${path}` };
    }
  }
  for (const pull of facts.openPullRequests ?? []) {
    const path = firstOverlap(owned, pull.files ?? []);
    if (path !== null) {
      return { reason: 'overlaps-pull-request', detail: `#${pull.number}: ${path}` };
    }
  }
  return null;
}

/** What keeps an otherwise ready unit from being called ready, or null. */
function unknownVerdict(notes: ReadyUnitNotes, facts: ReadyUnitFacts, topFolders: ReadonlySet<string>): Verdict | null {
  const present = notes.newPaths.find((path) => facts.mainPaths.has(path));
  const foreign = notes.ownedPaths.find((path) => path.includes('/') && !topFolders.has(path.split('/')[0]));
  const unreadPull = facts.openPullRequests?.find((pull) => pull.files === null);
  let detail: string | null = null;
  if (present !== undefined) {
    detail = `may be merged already: main has the new file ${present}`;
  } else if (foreign !== undefined) {
    detail = `may belong to another repository: main has no top folder for ${foreign}`;
  } else if (facts.mergedPullRequests === null) {
    detail = 'the merged pull requests could not be read';
  } else if (facts.openPullRequests === null) {
    detail = 'the open pull requests could not be read';
  } else if (unreadPull !== undefined) {
    detail = `the files of #${unreadPull.number} could not be read in full`;
  }
  return detail === null ? null : { reason: 'unknown', detail };
}

function lintVerdict(lint: ReadyUnitLint): Verdict | null {
  switch (lint) {
    case 'clean':
      return null;
    case 'refused':
      return { reason: 'lint-refused', detail: 'brief-lint refused it' };
    case 'older-than-brief':
      return { reason: 'lint-not-run', detail: 'the brief changed after the lint result' };
    case 'not-run':
      return { reason: 'lint-not-run', detail: 'no lint result' };
  }
}

/** Gives every brief exactly one reason. The order of the checks is `READY_UNIT_REASONS`. */
export function listReadyUnits(facts: ReadyUnitFacts): ReadyUnitsReport {
  const evidenceOf = mergeEvidence(facts);
  const topFolders = new Set([...facts.mainPaths].map((path) => path.split('/')[0]));
  const briefOf = new Map(facts.briefs.map((brief) => [brief.unitId.toLowerCase(), brief]));
  const repeated = new Set(facts.briefs.filter((brief) => briefOf.get(brief.unitId.toLowerCase()) !== brief).map((brief) => brief.unitId.toLowerCase()));
  const evidence = new Map(
    facts.briefs.map((brief) => [brief.unitId, evidenceOf(brief.unitId, brief.notes?.prTitle ?? null)]),
  );
  const canonical = (unitId: string): string => briefOf.get(unitId.toLowerCase())?.unitId ?? unitId;
  const dependencyMerged = (unitId: string): boolean =>
    (evidence.get(canonical(unitId)) ?? evidenceOf(canonical(unitId), null)) !== null;
  const unblocks = unblockCounts(
    new Map(
      facts.briefs
        .filter((brief) => evidence.get(brief.unitId) === null)
        .map((brief) => [brief.unitId, (brief.notes?.dependsOn ?? []).map(canonical)]),
    ),
  );
  const spendOf = (unitId: string) => facts.spendByLane.get(laneOf(unitId)) ?? { usd: 0, unmeasured: 0 };

  const progressVerdict = (unitId: string): Verdict | null => {
    const order = facts.workOrders.find((item) => isActive(item) && item.laneId.toLowerCase() === laneOf(unitId));
    const pull = facts.openPullRequests?.find((item) => branchUnit(item.headRef) === unitId.toLowerCase());
    const detail = order?.workOrderId ?? (pull === undefined ? null : `#${pull.number} is open`);
    return detail === null ? null : { reason: 'in-progress', detail };
  };
  const dependsVerdict = (notes: ReadyUnitNotes): Verdict | null => {
    const open = notes.dependsOn.filter((unitId) => !dependencyMerged(unitId));
    if (open.length === 0) {
      return null;
    }
    const names = open.map((unitId) => (briefOf.has(unitId.toLowerCase()) ? unitId : `${unitId} (no brief)`)).join(', ');
    return facts.mergedPullRequests === null
      ? { reason: 'unknown', detail: `the merged pull requests could not be read; depends on ${names}` }
      : { reason: 'depends', detail: `no proof of a merge: ${names}` };
  };
  // As the conductor's escalation cost cap: at the budget is over it, and an unknown cost is never within it.
  const budgetVerdict = (unitId: string): Verdict | null => {
    const { usd, unmeasured } = spendOf(unitId);
    if (facts.unitBudgetUsd === null || (usd < facts.unitBudgetUsd && unmeasured === 0)) {
      return null;
    }
    const spent = `${usd.toFixed(2)} of ${facts.unitBudgetUsd} USD spent`;
    return usd >= facts.unitBudgetUsd
      ? { reason: 'over-budget', detail: spent }
      : { reason: 'unknown', detail: `${spent}, attempts without a known cost: ${unmeasured}` };
  };
  const verdictOf = (brief: ReadyUnitBrief): Verdict => {
    const { unitId, notes } = brief;
    if (repeated.has(unitId.toLowerCase())) {
      return { reason: 'unknown', detail: 'two briefs have this id in different letter case' };
    }
    const merged = evidence.get(unitId) ?? null;
    if (merged !== null) {
      return { reason: 'merged', detail: merged };
    }
    const early = progressVerdict(unitId) ?? (brief.holdFile === null ? null : { reason: 'held' as const, detail: brief.holdFile });
    if (early !== null) {
      return early;
    }
    if (notes === null || notes.missingKeys.length > 0) {
      return { reason: 'notes-missing', detail: notes === null ? 'no notes file' : notes.missingKeys.join(', ') };
    }
    if (notes.unreadableKey !== null) {
      return { reason: 'unknown', detail: `cannot read ${notes.unreadableKey} in the notes` };
    }
    return (
      dependsVerdict(notes) ??
      budgetVerdict(unitId) ??
      overlapVerdict(notes.ownedPaths, facts) ??
      unknownVerdict(notes, facts, topFolders) ??
      lintVerdict(brief.lint) ?? { reason: 'ready', detail: '' }
    );
  };

  const ordered = facts.briefs
    .map((brief): ReadyUnit => {
      const spend = spendOf(brief.unitId);
      return {
        unitId: brief.unitId,
        tier: brief.notes?.tier ?? null,
        ...verdictOf(brief),
        unblocks: unblocks.get(brief.unitId) ?? 0,
        spentUsd: Number(spend.usd.toFixed(2)),
        unmeasuredAttempts: spend.unmeasured,
      };
    })
    .sort(
      (left, right) =>
        right.unblocks - left.unblocks || (left.tier ?? 3) - (right.tier ?? 3) || compareText(left.unitId, right.unitId),
    );
  // A ready unit claims its paths, so the next one in the order that needs them waits for it.
  const claimed: { readonly unitId: string; readonly ownedPaths: readonly string[] }[] = [];
  const units = ordered.map((unit): ReadyUnit => {
    if (unit.reason !== 'ready') {
      return unit;
    }
    const ownedPaths = briefOf.get(unit.unitId.toLowerCase())?.notes?.ownedPaths ?? [];
    for (const other of claimed) {
      const path = firstOverlap(ownedPaths, other.ownedPaths);
      if (path !== null) {
        return { ...unit, reason: 'overlaps-ready-unit', detail: `${other.unitId}: ${path}` };
      }
    }
    claimed.push({ unitId: unit.unitId, ownedPaths });
    return unit;
  });
  const counts = Object.fromEntries(READY_UNIT_REASONS.map((reason) => [reason, 0])) as Record<ReadyUnitReason, number>;
  for (const unit of units) {
    counts[unit.reason] += 1;
  }
  const isReady = (unit: ReadyUnit): boolean => unit.reason === 'ready';
  return { counts, units: [...units.filter(isReady), ...units.filter((unit) => !isReady(unit))] };
}
