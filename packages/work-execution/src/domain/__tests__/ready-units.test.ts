import { describe, expect, it } from 'vitest';

import {
  READY_UNIT_REASONS,
  listReadyUnits,
  parseReadyUnitNotes,
  type ReadyUnit,
  type ReadyUnitBrief,
  type ReadyUnitFacts,
} from '../ready-units.js';

const file = (name: string): string => `packages/work-execution/src/domain/${name}.ts`;

function notesText(values: Partial<Record<string, string>> = {}): string {
  const lines = { TIER: '2', OWNED: file('own'), ALLOWED: 'packages/', GATE: 'yarn build', VERIFY: 'yarn test', DEPENDS: 'none', ...values };
  return Object.entries(lines).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join('\n');
}

function brief(unitId: string, values: Partial<Record<string, string>> = {}, over: Partial<ReadyUnitBrief> = {}): ReadyUnitBrief {
  const notes = parseReadyUnitNotes(notesText({ OWNED: file(unitId), ...values }));
  return { unitId, notes, holdFile: null, lint: 'clean', ...over };
}

function report(briefs: readonly ReadyUnitBrief[], over: Partial<ReadyUnitFacts> = {}) {
  return listReadyUnits({
    briefs,
    workOrders: [],
    spendByLane: new Map(),
    unitBudgetUsd: null,
    mainSubjects: [],
    mainPaths: new Set(['packages/a.ts', '.architecture/manifest.yaml']),
    mergedPullRequests: [],
    openPullRequests: [],
    ...over,
  });
}

const only = (one: ReadyUnitBrief, over: Partial<ReadyUnitFacts> = {}): ReadyUnit => report([one], over).units[0];
const order = (unit: string, state: 'approved' | 'reviewing' | 'merged' | 'stopped', ownedPaths = [file('other')]) => ({
  workOrderId: `wo-fleet-v2-${unit.toLowerCase()}-1221a`,
  laneId: `lane-${unit.toLowerCase()}`,
  state,
  ownedPaths,
});

describe('parseReadyUnitNotes', () => {
  it('reads the first value of a key, marks, back quotes and remarks in brackets', () => {
    const notes = parseReadyUnitNotes(
      notesText({ TIER: '1', OWNED: `\`${file('a')}\` (new), ${file('b')}`, DEPENDS: 'AB1 (merged, #12), CD-2 EF3', PR_TITLE: '`feat(x): y`' }) + '\nTIER: 2',
    );
    expect(notes).toEqual({
      missingKeys: [],
      tier: 1,
      ownedPaths: [file('a'), file('b')],
      newPaths: [file('a')],
      dependsOn: ['AB1', 'CD-2', 'EF3'],
      prTitle: 'feat(x): y',
      unreadableKey: null,
    });
  });

  it.each([
    ['TIER', { TIER: 'two' }],
    ['OWNED', { OWNED: 'packages/{a,b}/x.ts' }],
    ['OWNED', { OWNED: '' }],
    ['DEPENDS', { DEPENDS: 'AB1 (merged' }],
  ])('names %s when its value cannot be read', (key, values) => {
    expect(parseReadyUnitNotes(notesText(values)).unreadableKey).toBe(key);
  });
});

describe('listReadyUnits', () => {
  it('calls a unit ready only when nothing stands against it', () => {
    expect(only(brief('AB1'))).toEqual({
      unitId: 'AB1', tier: 2, reason: 'ready', detail: '', unblocks: 0, spentUsd: 0, unmeasuredAttempts: 0,
    });
  });

  it.each<[string, Partial<ReadyUnitFacts>, string]>([
    ['a merged work order', { workOrders: [order('AB1', 'merged')] }, 'wo-fleet-v2-ab1-1221a'],
    ['a merged helper branch, any letter case', { mergedPullRequests: [{ number: 7, headRef: 'helper/ab1' }] }, '#7'],
    ['a merge commit of its branch', { mainSubjects: ['Merge pull request #8 from someone/helper/ab1'] }, '#8'],
    ['its id before a colon', { mainSubjects: ['AB1: do it (#9)'] }, 'named by a commit on main'],
    ['its id in brackets', { mainSubjects: ['feat(cli): do it (AB1)'] }, 'named by a commit on main'],
    ['its pull request title', { mainSubjects: ['feat(cli): the title (#9)'] }, 'named by a commit on main'],
  ])('takes %s as proof of a merge', (_name, facts, detail) => {
    expect(only(brief('AB1', { PR_TITLE: '`feat(cli): the title`' }), facts)).toMatchObject({ reason: 'merged', detail });
  });

  it.each([
    ['another unit whose id starts the same', { mergedPullRequests: [{ number: 7, headRef: 'helper/ab1-2' }] }],
    ['the id inside a longer word', { mainSubjects: ['feat(cli): do it (AB12)', 'ab1: lower case'] }],
    ['a revert', { mainSubjects: ['Revert "feat(cli): do it (AB1)"'] }],
    ['a stopped work order', { workOrders: [order('AB1', 'stopped')] }],
  ])('does not take %s as proof of a merge', (_name, facts) => {
    expect(only(brief('AB1'), facts).reason).toBe('ready');
  });

  it.each<[string, ReadyUnitBrief, Partial<ReadyUnitFacts>, string, string]>([
    ['its own unfinished order', brief('AB1'), { workOrders: [order('AB1', 'reviewing')] }, 'in-progress', 'wo-fleet-v2-ab1-1221a'],
    ['its own open pull request', brief('AB1'), { openPullRequests: [{ number: 5, headRef: 'helper/ab1', files: [] }] }, 'in-progress', '#5 is open'],
    ['a hold file', brief('AB1', {}, { holdFile: 'AB1.HOLD-owner' }), {}, 'held', 'AB1.HOLD-owner'],
    ['no notes file', brief('AB1', {}, { notes: null }), {}, 'notes-missing', 'no notes file'],
    ['missing keys', brief('AB1', { GATE: undefined, DEPENDS: undefined }), {}, 'notes-missing', 'GATE, DEPENDS'],
    ['an unreadable value', brief('AB1', { TIER: 'x' }), {}, 'unknown', 'cannot read TIER in the notes'],
    ['a dependency without a brief', brief('AB1', { DEPENDS: 'ZZ9' }), {}, 'depends', 'no proof of a merge: ZZ9 (no brief)'],
    ['its cost', brief('AB1'), { unitBudgetUsd: 2, spendByLane: new Map([['lane-ab1', { usd: 2, unmeasured: 1 }]]) }, 'over-budget', '2.00 of 2 USD spent'],
    ['a cost that is not fully known', brief('AB1'), { unitBudgetUsd: 2, spendByLane: new Map([['lane-ab1', { usd: 1, unmeasured: 1 }]]) }, 'unknown', '1.00 of 2 USD spent, attempts without a known cost: 1'],
    ['a refused lint', brief('AB1', {}, { lint: 'refused' }), {}, 'lint-refused', 'brief-lint refused it'],
    ['no lint result', brief('AB1', {}, { lint: 'not-run' }), {}, 'lint-not-run', 'no lint result'],
    ['an old lint result', brief('AB1', {}, { lint: 'older-than-brief' }), {}, 'lint-not-run', 'the brief changed after the lint result'],
    ['an unfinished run on its path', brief('AB1'), { workOrders: [order('CD2', 'approved', [file('AB1')])] }, 'overlaps-run', `wo-fleet-v2-cd2-1221a: ${file('AB1')}`],
    ['an open pull request on its path', brief('AB1'), { openPullRequests: [{ number: 5, headRef: 'x', files: [file('AB1')] }] }, 'overlaps-pull-request', `#5: ${file('AB1')}`],
    ['a new file that main has', brief('AB1', { OWNED: `${file('n')} (new)` }), { mainPaths: new Set([file('n')]) }, 'unknown', `may be merged already: main has the new file ${file('n')}`],
    ['a path whose top folder main lacks', brief('AB1', { OWNED: `${file('AB1')}, tools/x.sh (new)` }), {}, 'unknown', 'may belong to another repository: main has no top folder for tools/x.sh'],
    ['merged pull requests not read', brief('AB1'), { mergedPullRequests: null }, 'unknown', 'the merged pull requests could not be read'],
    ['open pull requests not read', brief('AB1'), { openPullRequests: null }, 'unknown', 'the open pull requests could not be read'],
    ['the files of one not read', brief('AB1'), { openPullRequests: [{ number: 5, headRef: 'x', files: null }] }, 'unknown', 'the files of #5 could not be read in full'],
  ])('is not ready because of %s', (_name, one, facts, reason, detail) => {
    const result = report([one], facts);
    expect(result.units[0]).toMatchObject({ reason, detail });
    expect(result.counts).toMatchObject({ ready: 0, [reason]: 1 });
  });

  it.each<[string, number | null, number]>([
    ['the cost is known and below the budget', 2, 0],
    ['no budget is given, whatever is known of the cost', null, 1],
  ])('is ready when %s', (_name, unitBudgetUsd, unmeasured) => {
    const spendByLane = new Map([['lane-ab1', { usd: 1, unmeasured }]]);
    expect(only(brief('AB1'), { unitBudgetUsd, spendByLane })).toMatchObject({
      reason: 'ready', spentUsd: 1, unmeasuredAttempts: unmeasured,
    });
  });

  it('does not say that a dependency is unmerged when the merged pull requests were not read', () => {
    expect(only(brief('AB1', { DEPENDS: 'ZZ9' }), { mergedPullRequests: null }).reason).toBe('unknown');
  });

  it('accepts a merged dependency in any letter case, with or without a brief', () => {
    const facts = { mergedPullRequests: [{ number: 7, headRef: 'helper/cd2' }, { number: 8, headRef: 'helper/gone1' }] };
    const units = report([brief('AB1', { DEPENDS: 'cd2, GONE1' }), brief('CD2')], facts).units;
    expect(units.map(({ unitId, reason }) => [unitId, reason])).toEqual([['AB1', 'ready'], ['CD2', 'merged']]);
  });

  it('does not count generated barrels and the manifest as an overlap', () => {
    const shared = 'packages/work-execution/src/domain/index.ts, .architecture/manifest.yaml';
    const facts = { workOrders: [order('CD2', 'approved', shared.split(', '))] };
    expect(only(brief('AB1', { OWNED: `${file('AB1')}, ${shared}` }), facts).reason).toBe('ready');
  });

  it('puts the unit that unblocks most first, then Tier 1, and lets it claim its paths', () => {
    const shared = { OWNED: file('shared') };
    const result = report([
      brief('A2'),
      brief('B1', { TIER: '1', ...shared }),
      brief('C2', shared),
      brief('D2', { DEPENDS: 'C2' }),
      brief('E2', { DEPENDS: 'D2' }),
      brief('F1', { TIER: '1' }),
    ]);
    expect(result.units.map(({ unitId, reason, unblocks }) => [unitId, reason, unblocks])).toEqual([
      ['C2', 'ready', 2],
      ['F1', 'ready', 0],
      ['A2', 'ready', 0],
      ['D2', 'depends', 1],
      ['B1', 'overlaps-ready-unit', 0],
      ['E2', 'depends', 0],
    ]);
    expect(result.units[4].detail).toBe(`C2: ${file('shared')}`);
  });

  it('ends on a dependency cycle and calls neither unit ready', () => {
    const units = report([brief('A1', { DEPENDS: 'B1' }), brief('B1', { DEPENDS: 'A1' })]).units;
    expect(units.map(({ reason, unblocks }) => [reason, unblocks])).toEqual([['depends', 1], ['depends', 1]]);
  });

  it('calls two briefs that differ only in letter case unknown', () => {
    const result = report([brief('AB1'), brief('ab1')]);
    expect(result.counts).toMatchObject({ unknown: 2, ready: 0 });
  });

  it('counts every reason, also the ones that no unit has', () => {
    expect(Object.keys(report([]).counts)).toEqual([...READY_UNIT_REASONS]);
  });
});
