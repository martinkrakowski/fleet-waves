import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

// Imported from the package root on purpose: PV2 must be reachable from
// `@fleet/work-execution` (root barrel re-exports `./domain/index.js`).
import { deriveFeatureProgress, FEATURE_PROGRESS_LIMITS } from '@fleet/work-execution';
import { snapshotPlainData } from '@fleet/shared';
import type {
  BoardFacts,
  BoardPlanFact,
  BoardRunFact,
  BoardWorkOrderFact,
  SourceReading,
} from '@fleet/work-execution';

const NOW = '2026-10-27T10:00:00.000Z';
const READ_AT = '2026-10-27T09:50:00.000Z';
const PROJECT_ID = 'example-project';
const PLAN_ID = '2026-10-27_example';
const REPO = 'example-org/example-repo';
const OTHER_REPO = 'other-org/other-repo';
const WEB = { id: 'web', title: 'Web UI' } as const;

function lane(
  laneId: string,
  overrides: Partial<Extract<BoardPlanFact['lanes'][number], unknown>> = {},
): BoardPlanFact['lanes'][number] {
  return {
    laneId,
    aliases: [],
    status: 'planned',
    scope: 'scope-' + laneId,
    packages: [],
    sharedFiles: [],
    tier: 2,
    after: [],
    decisions: [],
    brief: null,
    ...overrides,
  };
}

function plan(featureSet: { id: string; title: string } | null = WEB): BoardPlanFact {
  return {
    projectId: PROJECT_ID,
    planId: PLAN_ID,
    revision: 1,
    ...(featureSet === null ? {} : { featureSet }),
    lanes: [lane('A1'), lane('A2'), lane('A3'), lane('A4')],
    decisions: [],
    exclusiveOrder: [],
  };
}

const ALL_SOURCE_NAMES = [
  'plans', 'work-orders', 'attempts', 'runs', 'declarations', 'pr-links', 'link-conflicts',
  'merge-records', 'forge-observation', 'owner-items', 'questions', 'attention', 'review-evidence',
  'reservations', 'project-profiles', 'brief-reads', 'installation',
] as const satisfies readonly SourceReading['source'][];

function allReadSources(): SourceReading[] {
  return ALL_SOURCE_NAMES.map((source) => ({ source, repository: null, readAtIso: READ_AT, status: 'read' as const }));
}

function facts(overrides: Partial<BoardFacts> = {}): BoardFacts {
  return {
    sources: allReadSources(),
    projects: [
      { projectId: PROJECT_ID, repository: REPO, maxConcurrentLanes: 4, status: 'active' },
      { projectId: 'other-project', repository: OTHER_REPO, maxConcurrentLanes: 4, status: 'active' },
    ],
    plans: [plan()],
    workOrders: [],
    attempts: [],
    runs: [],
    declarations: [],
    links: [],
    linkConflicts: [],
    merges: [],
    mergeIntegrity: [],
    forgeObservations: [],
    ownerItems: [],
    questions: [],
    reviewCounts: [],
    reservations: [],
    briefReads: [],
    slotBudget: 4,
    ...overrides,
  };
}

let mergeCounter = 0;
function mergedLaneFacts(laneIds: string[]): { links: BoardFacts['links']; merges: BoardFacts['merges'] } {
  return {
    links: laneIds.map((laneId) => ({
      repository: REPO,
      number: (mergeCounter += 1),
      lane: { kind: 'plan', projectId: PROJECT_ID, planId: PLAN_ID, laneId } as const,
      linkedAtIso: READ_AT,
    })),
    merges: laneIds.map((_, index) => ({
      repository: REPO,
      number: index + 1 + mergeCounter - laneIds.length,
      headSha: 'sha-' + String(index),
      mergedAtIso: '2026-10-27T09:00:00.000Z',
      firstSeenAtIso: '2026-10-27T09:00:00.000Z',
      merger: 'fleet' as const,
    })),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function reasonOf(result: unknown): string | undefined {
  return (result as { reason?: string }).reason;
}

function derive(
  input: BoardFacts | unknown,
  opts: {
    now?: string;
    isProxy?: unknown;
    policy?: Parameters<typeof deriveFeatureProgress>[3];
    options?: Parameters<typeof deriveFeatureProgress>[4];
  } = {},
) {
  return deriveFeatureProgress(
    deepFreeze(input) as BoardFacts,
    opts.now ?? NOW,
    ('isProxy' in opts ? opts.isProxy : types.isProxy) as (value: unknown) => boolean,
    opts.policy,
    opts.options,
  );
}

function rowOf(result: Extract<ReturnType<typeof derive>, { ok: true }>['progress']['featureSets'], id: string | null) {
  const row = result.find((r) => r.featureSetId === id);
  expect(row, 'expected a row for feature set ' + String(id)).toBeDefined();
  return row as NonNullable<typeof row>;
}

describe('deriveFeatureProgress', () => {
  it('is reachable from the package root and derives a ready row with counts and a floored percentage', () => {
    const result = derive(facts(mergedLaneFacts(['A1'])));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.status).toBe('ready');
    expect(web.counts).toEqual({
      merged: 1, inFlight: 0, parked: 0, queued: 3, excluded: 0, rollup: 0, totalCounted: 4,
    });
    expect(web.percentDone).toBe(25);
    expect(web.planIds).toEqual([PROJECT_ID + '/' + PLAN_ID]);
    expect(web.notRead).toEqual([]);
  });

  // --- Hostile input -------------------------------------------------------

  it('refuses null and undefined facts with hostile-facts', () => {
    expect(reasonOf(derive(null))).toBe('hostile-facts');
    expect(reasonOf(derive(undefined))).toBe('hostile-facts');
  });

  it('refuses wrong primitives, array-likes, and sparse array holes', () => {
    // wrong primitives where an array is expected
    expect(reasonOf(derive(facts({ plans: 42 as unknown as BoardFacts['plans'] })))).toBe('hostile-facts');
    expect(reasonOf(derive(facts({ plans: 'x' as unknown as BoardFacts['plans'] })))).toBe('hostile-facts');
    expect(reasonOf(derive(facts({ merges: true as unknown as BoardFacts['merges'] })))).toBe('hostile-facts');
    // array-like object
    expect(reasonOf(derive(facts({ plans: { length: 1 } as unknown as BoardFacts['plans'] })))).toBe('hostile-facts');
    // sparse array hole
    const sparse: BoardPlanFact[] = [plan()];
    sparse.length = 2;
    expect(reasonOf(derive(facts({ plans: sparse })))).toBe('hostile-facts');
  });

  it('refuses facts past the array bound', () => {
    // array longer than FEATURE_PROGRESS_LIMITS.maxArrayLength
    const oversized = new Array<number>(FEATURE_PROGRESS_LIMITS.maxArrayLength + 1).fill(0);
    expect(reasonOf(derive(facts({ plans: oversized as unknown as BoardFacts['plans'] })))).toBe('hostile-facts');
  }, 30_000);

  it('refuses facts past the node bound', () => {
    // Each row of the shared 4,096-item chunk costs 4,097 snapshot nodes
    // (the row array itself plus its items), so one row more than
    // maxNodes / 4096 crosses the node bound while every single array,
    // including the plans array itself, stays inside maxArrayLength.
    const chunk = new Array<number>(4096).fill(1);
    const rows = new Array(Math.floor(FEATURE_PROGRESS_LIMITS.maxNodes / 4096) + 1).fill(chunk);
    const many = facts({ plans: rows as unknown as BoardFacts['plans'] });
    const snapshot = snapshotPlainData(many, types.isProxy, FEATURE_PROGRESS_LIMITS);
    expect(snapshot.ok).toBe(false);
    if (!snapshot.ok) expect(snapshot.reason).toBe('too-many-nodes');
    // Called directly, not through the `derive` helper, which would
    // deep-freeze every row again before the derivation sees them.
    expect(reasonOf(deriveFeatureProgress(many, NOW, types.isProxy))).toBe('hostile-facts');
  }, 30_000);

  it('refuses getters without invoking them, Proxies, and prototype-polluting keys', () => {
    let getterCalls = 0;
    const withGetter = facts();
    Object.defineProperty(withGetter, 'plans', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return [plan()];
      },
    });
    // Note: `derive` deep-freezes its input, which itself reads every
    // property, so the raw facts go straight to the implementation here.
    const got = deriveFeatureProgress(withGetter as BoardFacts, NOW, types.isProxy);
    expect(reasonOf(got)).toBe('hostile-facts');
    expect(getterCalls).toBe(0);

    const proxied = new Proxy(facts(), {});
    expect(reasonOf(derive(proxied))).toBe('hostile-facts');

    const pollutedPlan = plan();
    Object.defineProperty(pollutedPlan, '__proto__', {
      value: { id: 'evil' },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(reasonOf(derive(facts({ plans: [pollutedPlan] })))).toBe('hostile-facts');

    const pollutedFacts = facts();
    Object.defineProperty(pollutedFacts, 'constructor', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(reasonOf(derive(pollutedFacts))).toBe('hostile-facts');
  });

  it('refuses prototype-polluting keys in policy and options with hostile-facts', () => {
    // A polluting key in the policy object is boundary input too.
    const pollutedPolicy = {
      forgeStaleMinutes: 15,
      declarationTtlMinutes: 90,
      doneWindowDays: 14,
    };
    Object.defineProperty(pollutedPolicy, 'prototype', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(reasonOf(derive(facts(), { policy: pollutedPolicy }))).toBe('hostile-facts');

    // A polluting key nested inside options is refused the same way.
    const pollutedOptions = { sinceIso: READ_AT };
    Object.defineProperty(pollutedOptions, 'constructor', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(reasonOf(derive(facts(), { options: pollutedOptions }))).toBe('hostile-facts');
  });

  it('refuses non-function isProxy detector with invalid-detector', () => {
    expect(reasonOf(derive(facts(), { isProxy: undefined }))).toBe('invalid-detector');
    expect(reasonOf(derive(facts(), { isProxy: 'types.isProxy' }))).toBe('invalid-detector');
  });

  it('refuses unparseable nowIso with invalid-now', () => {
    expect(reasonOf(derive(facts(), { now: '' }))).toBe('invalid-now');
    expect(reasonOf(derive(facts(), { now: 'not-a-date' }))).toBe('invalid-now');
  });

  it('refuses out-of-range policy with invalid-policy', () => {
    expect(reasonOf(derive(facts(), { policy: { forgeStaleMinutes: 0, declarationTtlMinutes: 90, doneWindowDays: 14 } })))
      .toBe('invalid-policy');
    expect(reasonOf(derive(facts(), { policy: { forgeStaleMinutes: 15, declarationTtlMinutes: 1.5, doneWindowDays: 14 } })))
      .toBe('invalid-policy');
  });

  it('refuses invalid sinceIso with invalid-since', () => {
    expect(reasonOf(derive(facts(), { options: { sinceIso: 'yesterday' } }))).toBe('invalid-since');
  });

  it('refuses a scalar, array or null options value with hostile-facts', () => {
    expect(reasonOf(derive(facts(), { options: 'x' as never }))).toBe('hostile-facts');
    expect(reasonOf(derive(facts(), { options: [] as never }))).toBe('hostile-facts');
    expect(reasonOf(derive(facts(), { options: null as never }))).toBe('hostile-facts');
  });

  it('refuses a non-string sinceIso and a scalar policy with hostile-facts', () => {
    expect(reasonOf(derive(facts(), { options: { sinceIso: 5 } as never }))).toBe('hostile-facts');
    expect(reasonOf(derive(facts(), { policy: 'x' as never }))).toBe('hostile-facts');
  });

  it('refuses a plan whose featureSet is a string or lacks a string id and title with hostile-facts', () => {
    const base = plan();
    expect(reasonOf(derive(facts({ plans: [{ ...base, featureSet: 'web' } as never] })))).toBe('hostile-facts');
    expect(reasonOf(derive(facts({ plans: [{ ...base, featureSet: { id: 'web' } } as never] })))).toBe('hostile-facts');
    expect(reasonOf(derive(facts({ plans: [{ ...base, featureSet: { id: 1, title: 'Web' } } as never] })))).toBe('hostile-facts');
    expect(reasonOf(derive(facts({ plans: [{ ...base, projectId: 7 } as never] })))).toBe('hostile-facts');
  });

  it('keeps a feature set whose id looks like the ungrouped key separate from Ungrouped', () => {
    const odd = { id: '\u0000ungrouped', title: 'Odd' };
    const second = { ...plan(null), planId: 'second-plan' };
    const result = derive(facts({ plans: [plan(odd), second] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.progress.featureSets.map((r) => r.featureSetId)).toEqual(['\u0000ungrouped', null]);
  });

  // --- Honesty fields ------------------------------------------------------

  it('marks feature sets not-read with null percentage when any required source is unread', () => {
    const notRead = (source: string) =>
      expect.objectContaining({ source, status: 'not-read' });

    const unreadPlans = derive(facts({
      sources: allReadSources().map((r) => (r.source === 'plans' ? { ...r, status: 'not-read' as const, reason: 'unavailable' as const } : r)),
    }));
    expect(unreadPlans.ok).toBe(true);
    if (!unreadPlans.ok) return;
    for (const row of unreadPlans.progress.featureSets) {
      expect(row.status).toBe('not-read');
      expect(row.percentDone).toBeNull();
      expect(row.counts).toBeNull();
      expect(row.unlinkedMergedCount).toBeNull();
      expect(row.notRead).toHaveLength(1);
      expect(row.notRead[0]).toEqual(notRead('plans'));
    }

    // A required source absent from `sources` is as unread as one marked not-read.
    const absent = derive(facts({
      sources: allReadSources().filter((r) => r.source !== 'project-profiles'),
    }));
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    for (const row of absent.progress.featureSets) {
      expect(row.status).toBe('not-read');
      expect(row.notRead.map((r) => r.source)).toEqual(['project-profiles']);
    }
    expect(absent.progress.complete).toBe(false);
  });

  it('marks feature sets not-read when a required source has an unexpected status other than read', () => {
    // An unexpected runtime status such as `unknown` is not `read`, so no
    // percentage may be computed from the possibly partial facts.
    const unknownStatus = derive(facts({
      sources: allReadSources().map((r) =>
        r.source === 'plans' ? { ...r, status: 'unknown' as unknown as 'read' } : r,
      ),
    }));
    expect(unknownStatus.ok).toBe(true);
    if (!unknownStatus.ok) return;
    expect(unknownStatus.progress.complete).toBe(false);
    for (const row of unknownStatus.progress.featureSets) {
      expect(row.status).toBe('not-read');
      expect(row.percentDone).toBeNull();
      expect(row.counts).toBeNull();
      expect(row.unlinkedMergedCount).toBeNull();
      expect(row.notRead.map((r) => r.source)).toEqual(['plans']);
    }
  });

  it('returns no-units and null percentDone when a feature set has no counted lanes', () => {
    const rollupOnly: BoardPlanFact = { ...plan(), lanes: [lane('R', { rollupOf: true })] };
    const result = derive(facts({ plans: [rollupOnly] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.status).toBe('no-units');
    expect(web.percentDone).toBeNull();
    expect(web.counts).toEqual({
      merged: 0, inFlight: 0, parked: 0, queued: 0, excluded: 0, rollup: 1, totalCounted: 0,
    });
  });

  // --- Counting rules ------------------------------------------------------

  it('counts done cards with via work-order as merged', () => {
    const workOrder: BoardWorkOrderFact = {
      id: 'wo-1',
      projectId: PROJECT_ID,
      laneId: 'A1',
      state: 'merged',
      ownedPaths: [],
      planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
      updatedAtIso: READ_AT,
    };
    const result = derive(facts({ workOrders: [workOrder] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.counts?.merged).toBe(1);
    expect(web.percentDone).toBe(25);
  });

  it('counts an in-flight lane with a parked run as parked', () => {
    const workOrder: BoardWorkOrderFact = {
      id: 'wo-2',
      projectId: PROJECT_ID,
      laneId: 'A1',
      state: 'implementing',
      ownedPaths: [],
      planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
      updatedAtIso: READ_AT,
    };
    const run: BoardRunFact = {
      runId: 'run-1',
      workOrderId: 'wo-2',
      state: 'parked',
      round: 1,
      seatRole: null,
      model: null,
      parkReason: 'owner-merge',
      prNumber: null,
      updatedAtIso: READ_AT,
    };
    const result = derive(facts({ workOrders: [workOrder], runs: [run] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.counts?.parked).toBe(1);
    expect(web.counts?.inFlight).toBe(0);
    expect(web.counts?.totalCounted).toBe(4);
  });

  it('excludes dropped and deferred lanes from the denominator and counts rollups via the card ref', () => {
    // A3 dropped, A4 deferred in the default fixture; R rollup joins through card.ref kind 'plan'.
    const p: BoardPlanFact = { ...plan(), lanes: [lane('A1'), lane('A2'), lane('A3', { status: 'dropped' as const }), lane('A4', { status: 'deferred' as const }), lane('R', { rollupOf: true })] };
    const result = derive(facts({ plans: [p], ...mergedLaneFacts(['A1']) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.counts).toEqual({
      merged: 1, inFlight: 0, parked: 0, queued: 1, excluded: 2, rollup: 1, totalCounted: 2,
    });
    expect(web.percentDone).toBe(50);
  });

  it('excludes a dropped or deferred lane that was already started or merged even when its placement is in-flight or done', () => {
    // A3 is dropped but started (its work order is implementing), A4 is
    // dropped and merged: both carry an in-flight or done board placement,
    // yet the plan status still excludes them from the denominator.
    const startedDropped: BoardWorkOrderFact = {
      id: 'wo-dropped',
      projectId: PROJECT_ID,
      laneId: 'A3',
      state: 'implementing',
      ownedPaths: [],
      planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A3' },
      updatedAtIso: READ_AT,
    };
    const p: BoardPlanFact = {
      ...plan(),
      lanes: [lane('A1'), lane('A2'), lane('A3', { status: 'dropped' as const }), lane('A4', { status: 'dropped' as const })],
    };
    const result = derive(facts({ plans: [p], workOrders: [startedDropped], ...mergedLaneFacts(['A4']) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.counts).toEqual({
      merged: 0, inFlight: 0, parked: 0, queued: 2, excluded: 2, rollup: 0, totalCounted: 2,
    });
    expect(web.percentDone).toBe(0);
  });

  it('rounds percentDone down: two of three merged is 66', () => {
    const p: BoardPlanFact = { ...plan(), lanes: [lane('A1'), lane('A2'), lane('A3')] };
    const result = derive(facts({ plans: [p], ...mergedLaneFacts(['A1', 'A2']) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rowOf(result.progress.featureSets, 'web').percentDone).toBe(66);
  });

  it('keeps 99 of 100 merged at 99 percent', () => {
    const laneIds: string[] = [];
    for (let i = 1; i <= 100; i += 1) laneIds.push('L' + String(i));
    const p: BoardPlanFact = { ...plan(), lanes: laneIds.map((id) => lane(id)) };
    const merged = laneIds.slice(0, 99);
    const result = derive(facts({ plans: [p], ...mergedLaneFacts(merged) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    expect(web.counts?.merged).toBe(99);
    expect(web.counts?.totalCounted).toBe(100);
    expect(web.percentDone).toBe(99);
  });

  it('shows 100 percent only when every counted lane has merged', () => {
    const p: BoardPlanFact = { ...plan(), lanes: [lane('A1')] };
    const result = derive(facts({ plans: [p], ...mergedLaneFacts(['A1']) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rowOf(result.progress.featureSets, 'web').percentDone).toBe(100);
  });

  // --- Grouping ------------------------------------------------------------

  it('groups plans without a featureSet and work-order cards under Ungrouped, sorted last', () => {
    const ungroupedPlan = plan(null);
    const orphanWorkOrder: BoardWorkOrderFact = {
      id: 'wo-orphan',
      projectId: PROJECT_ID,
      laneId: 'orphan',
      state: 'implementing',
      ownedPaths: [],
      planRef: null,
      updatedAtIso: READ_AT,
    };
    const result = derive(facts({ plans: [plan(), ungroupedPlan], workOrders: [orphanWorkOrder] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sets = result.progress.featureSets;
    expect(sets).toHaveLength(2);
    const ungrouped = sets[sets.length - 1];
    expect(ungrouped.featureSetId).toBeNull();
    expect(ungrouped.title).toBe('Ungrouped');
    // two ungrouped plans plus the orphan work-order card's lane.
    expect(ungrouped.counts?.totalCounted).toBe(5);
    expect(sets[sets.length - 1]).toBe(ungrouped);
    expect(sets.find((r) => r.featureSetId === 'web')).toBeDefined();
  });

  it('counts unlinked merged PRs in unlinkedMergedCount without inflating percentDone', () => {
    const linked = mergedLaneFacts(['A1']);
    const result = derive(facts({
      ...linked,
      merges: [
        ...linked.merges,
        { repository: REPO, number: 999, headSha: 'sha-x', mergedAtIso: '2026-10-27T09:00:00.000Z', firstSeenAtIso: '2026-10-27T09:00:00.000Z', merger: 'unknown' as const },
        { repository: OTHER_REPO, number: 1000, headSha: 'sha-y', mergedAtIso: '2026-10-27T09:00:00.000Z', firstSeenAtIso: '2026-10-27T09:00:00.000Z', merger: 'unknown' as const },
      ],
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = rowOf(result.progress.featureSets, 'web');
    // One linked merge counts in merged; the unlinked merge in the feature's
    // repository counts only in unlinkedMergedCount; the merge in a repository
    // no plan of the feature set references counts towards nothing.
    expect(web.counts?.merged).toBe(1);
    expect(web.percentDone).toBe(25);
    expect(web.unlinkedMergedCount).toBe(1);
  });

  it('sorts named feature sets by title then id', () => {
    const alpha = { id: 'alpha', title: 'Alpha' } as const;
    const betaSameTitle = { id: 'beta', title: 'Alpha' } as const;
    const zebra = { id: 'z', title: 'Zebra' } as const;
    const p1 = plan(alpha);
    const p2 = plan(betaSameTitle);
    const p3 = plan(zebra);
    const result = derive(facts({ plans: [p3, p1, p2] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.progress.featureSets.map((r) => r.featureSetId)).toEqual(['alpha', 'beta', 'z']);
  });

  it('shows only the selected projects, every project for null, and no row for an empty selection', () => {
    const merged = mergedLaneFacts(['A1']);
    const input = facts({
      ...merged,
      plans: [
        plan(),
        { ...plan({ id: 'other', title: 'Other' }), projectId: 'other-project', lanes: [lane('B1'), lane('B2')] },
      ],
    });
    const rowsFor = (options: Parameters<typeof deriveFeatureProgress>[4]) => {
      const result = derive(input, { options });
      if (!result.ok) throw new Error('unexpected refusal: ' + result.reason);
      return {
        complete: result.progress.complete,
        rows: result.progress.featureSets.map(({ featureSetId, status, percentDone, counts }) => ({
          featureSetId,
          status,
          percentDone,
          counts,
        })),
      };
    };
    const webRow = {
      featureSetId: 'web',
      status: 'ready',
      percentDone: 25,
      counts: { merged: 1, inFlight: 0, parked: 0, queued: 3, excluded: 0, rollup: 0, totalCounted: 4 },
    };
    const otherRow = {
      featureSetId: 'other',
      status: 'ready',
      percentDone: 0,
      counts: { merged: 0, inFlight: 0, parked: 0, queued: 2, excluded: 0, rollup: 0, totalCounted: 2 },
    };
    expect(rowsFor({})).toEqual({ complete: true, rows: [otherRow, webRow] });
    expect(rowsFor({ projectIds: null })).toEqual({ complete: true, rows: [otherRow, webRow] });
    expect(rowsFor({ projectIds: ['other-project'] })).toEqual({ complete: true, rows: [otherRow] });
    expect(rowsFor({ projectIds: [] })).toEqual({ complete: true, rows: [] });
  });

  it('refuses a project selection that is not a list of strings with hostile-facts', () => {
    for (const projectIds of ['example-project', 5, { 0: PROJECT_ID, length: 1 }, [PROJECT_ID, 7], [null]]) {
      const options = { projectIds } as unknown as Parameters<typeof deriveFeatureProgress>[4];
      expect(reasonOf(derive(facts(), { options }))).toBe('hostile-facts');
    }
  });
});
