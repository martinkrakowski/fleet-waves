/**
 * The reconcile paths that read a pull request back from the forge accept it
 * only at the full 40-hex head, from this repository and on the run's base branch. In-memory fakes only.
 */

import { describe, expect, it } from 'vitest';

import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { reconcileMerge, reconcilePrPush } from '../merge.js';
import { reconcileInterruptedForgeIntent } from '../reconcile-uncertain-intent.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../step-context.js';

const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
/** Shares the first 12 hex characters with HEAD and names another commit. */
const SAME_PREFIX = 'a'.repeat(12) + 'b'.repeat(28);
const KEY = 'step-key';

const NOT_SAME_REPOSITORY: readonly (readonly [string, unknown])[] = [
  ['true', true],
  ['undefined', undefined],
  ["the string 'false'", 'false'],
  ['null', null],
];

const NOT_FULL_SHA: readonly (readonly [string, unknown])[] = [
  ['absent', undefined],
  ['null', null],
  ['the 12-hex prefix', HEAD.slice(0, 12)],
  ['non-hex', 'z'.repeat(40)],
];

const UNREADABLE_BASE: readonly (readonly [string, unknown])[] = [
  ['absent', undefined],
  ['null', null],
  ['empty', ''],
  ['a number', 7],
];

interface Scenario {
  readonly state?: 'open' | 'merged';
  readonly prHead?: unknown;
  readonly collectedHead?: unknown;
  readonly isCrossRepository?: unknown;
  readonly baseRef?: unknown;
}

function setup(scenario: Scenario) {
  const pick = (key: keyof Scenario, fallback: unknown): unknown => (key in scenario ? scenario[key] : fallback);
  const appended: LaneRunJournalEntryRecord[] = [];
  const saved: LaneRunRecord[] = [];
  let ulid = 0;
  const pullRequest = {
    number: 7,
    state: scenario.state ?? 'open',
    headSha: pick('prHead', HEAD),
    isCrossRepository: pick('isCrossRepository', false),
    baseRef: pick('baseRef', 'main'),
  };
  const ctx = {
    deps: {
      forgeRead: { readPullRequest: async () => ({ outcome: 'found', pullRequest }) },
      mergeQueue: { listMergeEntries: async () => [] },
      forgeRepository: { owner: 'acme', repo: 'app' },
      newUlid: () => '01JB' + String((ulid += 1)).padStart(22, '0'),
      runJournal: {
        append: async (entry: LaneRunJournalEntryRecord) => {
          appended.push(entry);
          return { outcome: 'appended', entry };
        },
        listForKey: async () => [],
      },
      runRepo: {
        save: async (record: LaneRunRecord) => {
          saved.push(record);
          return { outcome: 'saved', record };
        },
      },
    },
  } as unknown as AdvanceStepContext;
  const record = { runId: 'run-example', prNumber: null, revision: 1 } as unknown as LaneRunRecord;
  const gathered = {
    facts: { head12: HEAD.slice(0, 12), headSha: pick('collectedHead', HEAD) },
    latestAttempt: { worktreePath: '/lanes/wt-example', artifacts: { headCommit: HEAD } },
  } as unknown as GatheredLaneRunFacts;
  const request = {
    runId: 'run-example',
    lease: { holderId: 'driver', fence: 1 },
    halted: false,
    nowIso: NOW,
  };
  return { ctx, record, gathered, request, appended, saved };
}

type Decision = Parameters<typeof reconcileMerge>[3];

function decision(step: string): Decision {
  return { kind: 'reconcile', step, key: KEY } as unknown as Decision;
}

function acted(step: string, result: string, reasonCode: string) {
  return { outcome: 'acted', step, key: KEY, result, reasonCode };
}

async function openPr(scenario: Scenario) {
  const s = setup(scenario);
  const outcome = await reconcilePrPush(s.ctx, s.record, s.gathered, decision('open-pr'), s.request);
  return { ...s, outcome };
}

async function merge(scenario: Scenario) {
  const s = setup(scenario);
  const outcome = await reconcileMerge(s.ctx, s.record, s.gathered, decision('merge'), s.request);
  return { ...s, outcome };
}

async function interrupted(step: 'push' | 'merge-enqueue', scenario: Scenario) {
  const s = setup(scenario);
  const outcome = await reconcileInterruptedForgeIntent(s.ctx, s.record, s.gathered, decision(step), s.request);
  return { ...s, outcome };
}

describe('reconcilePrPush', () => {
  it('reconcilePrPush records a same-repository open PR at the full head and saves its number', async () => {
    const run = await openPr({});
    expect(run.outcome).toEqual(acted('open-pr', 'reconciled', 'pr-opened'));
    expect(run.saved.map((record) => record.prNumber)).toEqual([7]);
  });

  it('reconcilePrPush refuses a PR whose headSha only matches the 12-hex prefix', async () => {
    const run = await openPr({ prHead: SAME_PREFIX });
    expect(run.outcome).toEqual(acted('open-pr', 'refused', 'forge-refused'));
    expect(run.saved).toEqual([]);
  });

  it.each(NOT_FULL_SHA)('reconcilePrPush marks ambiguous when headSha is absent or non-hex: PR head %s', async (_name, prHead) => {
    const run = await openPr({ prHead });
    expect(run.outcome).toEqual(acted('open-pr', 'ambiguous', 'forge-ambiguous'));
    expect(run.saved).toEqual([]);
  });

  it.each(NOT_FULL_SHA)(
    'reconcilePrPush marks ambiguous when headSha is absent or non-hex: collected head %s',
    async (_name, collectedHead) => {
      const run = await openPr({ collectedHead });
      expect(run.outcome).toEqual(acted('open-pr', 'ambiguous', 'forge-ambiguous'));
      expect(run.saved).toEqual([]);
    },
  );

  it.each(NOT_SAME_REPOSITORY)(
    'reconcilePrPush marks ambiguous when the PR is cross-repository: flag %s',
    async (_name, isCrossRepository) => {
      const run = await openPr({ isCrossRepository });
      expect(run.outcome).toEqual(acted('open-pr', 'ambiguous', 'forge-ambiguous'));
      expect(run.saved).toEqual([]);
    },
  );

  it.each(UNREADABLE_BASE)('reconcilePrPush marks ambiguous when the PR base is %s', async (_name, baseRef) => {
    for (const state of ['open', 'merged'] as const) {
      const run = await openPr({ state, baseRef });
      expect(run.outcome).toEqual(acted('open-pr', 'ambiguous', 'forge-ambiguous'));
      expect(run.saved).toEqual([]);
    }
  });
});

describe('reconcileMerge', () => {
  it('reconcileMerge completes a merged same-repository PR at the full head', async () => {
    expect((await merge({ state: 'merged' })).outcome).toEqual(acted('merge', 'completed', 'merged'));
  });

  it('reconcileMerge refuses an open same-repository PR at the full head', async () => {
    expect((await merge({})).outcome).toEqual(acted('merge', 'refused', 'merge-not-merged'));
  });

  it.each(['merged', 'open'] as const)('reconcileMerge marks ambiguous on a 12-hex prefix collision: %s PR', async (state) => {
    const run = await merge({ state, prHead: SAME_PREFIX });
    expect(run.outcome).toEqual(acted('merge', 'ambiguous', 'forge-ambiguous'));
  });

  it.each(NOT_FULL_SHA)('reconcileMerge marks ambiguous when the PR head is %s', async (_name, prHead) => {
    const run = await merge({ state: 'merged', prHead });
    expect(run.outcome).toEqual(acted('merge', 'ambiguous', 'forge-ambiguous'));
  });

  it.each(NOT_FULL_SHA)('reconcileMerge marks ambiguous when the collected head is %s', async (_name, collectedHead) => {
    const run = await merge({ state: 'merged', collectedHead });
    expect(run.outcome).toEqual(acted('merge', 'ambiguous', 'forge-ambiguous'));
  });

  it.each(NOT_SAME_REPOSITORY)(
    'reconcileMerge marks ambiguous when the PR is cross-repository: flag %s',
    async (_name, isCrossRepository) => {
      for (const state of ['merged', 'open'] as const) {
        const run = await merge({ state, isCrossRepository });
        expect(run.outcome).toEqual(acted('merge', 'ambiguous', 'forge-ambiguous'));
      }
    },
  );

  it.each([['another branch', 'chain/other'] as const, ...UNREADABLE_BASE])(
    'reconcileMerge marks ambiguous when the PR base is %s',
    async (_name, baseRef) => {
      for (const state of ['merged', 'open'] as const) {
        const run = await merge({ state, baseRef });
        expect(run.outcome).toEqual(acted('merge', 'ambiguous', 'forge-ambiguous'));
      }
    },
  );
});

describe('reconcileInterruptedForgeIntent', () => {
  it('reconcileInterruptedForgeIntent reconciles push for a same-repository PR at the head', async () => {
    const run = await interrupted('push', {});
    expect(run.outcome).toEqual(acted('push', 'reconciled', 'observed-done'));
  });

  it.each([
    // The head is on the pull request, so the journal does not say that the push is not done.
    ['push', 'open', 'unobservable'],
    ['merge-enqueue', 'merged', 'observed-not-done'],
  ] as const)(
    'reconcileInterruptedForgeIntent does not take a PR on another base as proof of %s',
    async (step, state, reasonCode) => {
      const run = await interrupted(step, { state, baseRef: 'chain/other' });
      expect(run.outcome).toEqual(acted(step, 'uncertain', reasonCode));
      expect(run.appended.map((entry) => entry.outcome)).toEqual(['uncertain']);
    },
  );

  it('reconcileInterruptedForgeIntent records a push as not done when a PR on another base is at another head', async () => {
    const run = await interrupted('push', { prHead: 'f'.repeat(40), baseRef: 'chain/other' });
    expect(run.outcome).toEqual(acted('push', 'uncertain', 'observed-not-done'));
  });

  it.each(UNREADABLE_BASE)(
    'reconcileInterruptedForgeIntent keeps push and merge-enqueue uncertain when the PR base is %s',
    async (_name, baseRef) => {
      for (const [step, state] of [['push', 'open'], ['merge-enqueue', 'merged']] as const) {
        const run = await interrupted(step, { state, baseRef });
        expect(run.outcome).toEqual(acted(step, 'uncertain', 'unobservable'));
        expect(run.appended.map((entry) => entry.outcome)).toEqual(['uncertain']);
      }
    },
  );

  it.each(NOT_SAME_REPOSITORY)(
    'reconcileInterruptedForgeIntent keeps push uncertain for a cross-repository or malformed-flag PR: flag %s',
    async (_name, isCrossRepository) => {
      const run = await interrupted('push', { isCrossRepository });
      expect(run.outcome).toEqual(acted('push', 'uncertain', 'unobservable'));
      expect(run.appended.map((entry) => entry.outcome)).toEqual(['uncertain']);
    },
  );

  it('reconcileInterruptedForgeIntent reconciles merge-enqueue for a same-repository PR merged at the head', async () => {
    const run = await interrupted('merge-enqueue', { state: 'merged' });
    expect(run.outcome).toEqual(acted('merge-enqueue', 'reconciled', 'observed-done'));
  });

  it.each(NOT_SAME_REPOSITORY)(
    'reconcileInterruptedForgeIntent keeps merge-enqueue uncertain for a cross-repository PR: flag %s',
    async (_name, isCrossRepository) => {
      const run = await interrupted('merge-enqueue', { state: 'merged', isCrossRepository });
      expect(run.outcome).toEqual(acted('merge-enqueue', 'uncertain', 'unobservable'));
      expect(run.appended.map((entry) => entry.outcome)).toEqual(['uncertain']);
    },
  );
});
