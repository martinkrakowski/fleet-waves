// The merge read for a caller who asks for every check and the exact merge state.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { GhForgeMergeReadAdapter } from '../GhForgeMergeReadAdapter.adapter.js';

const HEAD = '3dd5d90509461e3d2154b52da28671aeffa84130';
const NOW_ISO = '2026-11-01T12:00:00.000Z';
const T1 = '2026-11-01T09:00:00Z';
const T2 = '2026-11-01T09:30:00Z';
const T3 = '2026-11-01T10:00:00Z';

const REQUEST = {
  repository: { owner: 'example-owner', repo: 'example-repo' },
  pullRequestNumber: 202,
  headSha: HEAD,
  requiredContexts: ['gate'],
  nowIso: NOW_ISO,
  deadlineIso: '2026-11-01T12:01:00.000Z',
};
const ASKING = { ...REQUEST, withAllChecks: true as const };

type Node = Record<string, unknown>;

interface PageParts {
  readonly nodes?: unknown;
  readonly next?: string;
  readonly threads?: readonly unknown[];
  readonly threadsNext?: string;
  readonly mergeStateStatus?: unknown;
}

function page(parts: PageParts = {}): string {
  const pageInfo = (cursor?: string) => ({ hasNextPage: cursor !== undefined, endCursor: cursor ?? null });
  const pullRequest = {
    state: 'OPEN',
    headRefOid: HEAD,
    mergeStateStatus: 'mergeStateStatus' in parts ? parts.mergeStateStatus : 'CLEAN',
    baseRefName: 'main',
    mergedAt: null,
    mergeCommit: null,
    statusCheckRollup: { contexts: { pageInfo: pageInfo(parts.next), nodes: parts.nodes ?? [] } },
    reviewThreads: { pageInfo: pageInfo(parts.threadsNext), nodes: parts.threads ?? [] },
  };
  return JSON.stringify({ data: { repository: { pullRequest } } });
}

const run = (fields: Node = {}): Node => ({
  __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: T3, startedAt: T1, ...fields,
});
const status = (fields: Node = {}): Node => ({
  __typename: 'StatusContext', context: 'review', state: 'SUCCESS', createdAt: T2, creator: null, ...fields,
});
const without = (node: Node, key: string): Node => Object.fromEntries(Object.entries(node).filter(([name]) => name !== key));

const answer = (stdout: string): GhInvocationResult => ({ exitCode: 0, stdout, stderr: '' });

/** An adapter whose calls take the given steps in turn; a call beyond the last step fails. */
function adapterOf(...steps: ReadonlyArray<() => Promise<GhInvocationResult>>) {
  const calls: string[][] = [];
  const clock = { ms: Date.parse(NOW_ISO) };
  const adapter = new GhForgeMergeReadAdapter({
    now: () => clock.ms,
    runGh: (args) => {
      calls.push([...args]);
      return steps[calls.length - 1]?.() ?? Promise.reject(new Error('one call too many'));
    },
  });
  return { adapter, calls, clock };
}
const adapterOfPages = (...pages: readonly string[]) => adapterOf(...pages.map((stdout) => async () => answer(stdout)));
const queryOf = (args: readonly string[] | undefined): string | undefined => args?.find((arg) => arg.startsWith('query='));

/** The whole answer for a clean pull request without threads. */
const okAnswer = (gate: Node, more: Node = {}): Node => ({
  outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', baseRef: 'main', mergedAtIso: null, mergeCommitOid: null,
  contexts: [{ name: 'gate', creatorLogin: null, createdAtIso: null, isGreen: false, ...gate }],
  unresolvedThreads: 0,
  ...more,
});
const GREEN_GATE = { state: 'SUCCESS', isGreen: true, createdAtIso: T3 };
const GATE_CHECK = { name: 'gate', conclusion: 'success', startedAtIso: T1 };
const ONE_CHECK = okAnswer(GREEN_GATE, { mergeStateDetail: 'clean', allChecks: [GATE_CHECK] });

const unavailable = (code: string, reason: string) => ({ outcome: 'unavailable', code, reason });
const MALFORMED = unavailable('unknown', 'a context node is malformed');

async function checksOf(...nodes: readonly Node[]): Promise<unknown> {
  const result = await adapterOfPages(page({ nodes })).adapter.readForgeMerge(ASKING);
  return result.outcome === 'ok' ? result.allChecks : result;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GhForgeMergeReadAdapter with all checks', () => {
  it('gives every check of all pages when asked', async () => {
    const { adapter, calls } = adapterOfPages(
      page({ nodes: [run(), run({ conclusion: 'FAILURE', startedAt: T2 })], next: 'c1' }),
      page({ nodes: [status()] }),
    );
    expect(await adapter.readForgeMerge(ASKING)).toEqual(okAnswer({ state: 'FAILURE', createdAtIso: T3 }, {
      mergeStateDetail: 'clean',
      allChecks: [GATE_CHECK, { name: 'gate', conclusion: 'failure', startedAtIso: T2 }, { name: 'review', conclusion: 'success', startedAtIso: T2 }],
    }));
    expect(calls).toHaveLength(2);
    expect(calls.map((args) => queryOf(args)?.match(/startedAt/g)?.length)).toEqual([1, 1]);
    expect(calls[1]).toContain('contextsAfter=c1');
  });

  it('gives an empty list for a pull request without checks', async () => {
    const noRollup = page().replace(/"statusCheckRollup":\{.*?\]\}\}/, '"statusCheckRollup":null');
    expect(noRollup).toContain('"statusCheckRollup":null');
    for (const stdout of [page(), noRollup]) {
      expect(await adapterOfPages(stdout).adapter.readForgeMerge(ASKING)).toEqual(
        okAnswer({ state: 'missing' }, { mergeStateDetail: 'clean', allChecks: [] }),
      );
    }
  });

  it('counts no check twice while only the threads have more pages', async () => {
    const open = { isResolved: false };
    const { adapter, calls } = adapterOfPages(
      page({ nodes: [run()], next: 'c1', threads: [open], threadsNext: 't1' }),
      page({ nodes: [status()], threads: [open], threadsNext: 't2' }),
      page({ nodes: [run()], next: 'c1', threads: [open], threadsNext: 't3' }),
      page({ nodes: [run()], next: 'c1', threads: [open] }),
    );
    expect(await adapter.readForgeMerge(ASKING)).toEqual({
      ...ONE_CHECK, allChecks: [GATE_CHECK, { name: 'review', conclusion: 'success', startedAtIso: T2 }], unresolvedThreads: 4,
    });
    expect(calls).toHaveLength(4);
  });

  it('refuses a repeated page on which only the start of a check changed', async () => {
    const running = { status: 'IN_PROGRESS', conclusion: null, completedAt: null };
    const pages = [
      page({ nodes: [run({ ...running, startedAt: T1 })], threadsNext: 't1' }),
      page({ nodes: [run({ ...running, startedAt: T2 })] }),
    ];
    expect(await adapterOfPages(...pages).adapter.readForgeMerge(ASKING)).toEqual(
      unavailable('unknown', 'a finished connection changed between pages'),
    );
    expect(await adapterOfPages(...pages).adapter.readForgeMerge(REQUEST)).toEqual(okAnswer({ state: 'IN_PROGRESS' }));
  });

  it('tells a conflict from a failed other check', async () => {
    const rows = [
      ['CLEAN', 'clean', 'clean'],
      ['HAS_HOOKS', 'unknown', 'clean'],
      ['BEHIND', 'behind', 'behind'],
      ['BLOCKED', 'blocked', 'blocked'],
      ['DRAFT', 'unknown', 'blocked'],
      ['DIRTY', 'blocked', 'dirty'],
      ['UNSTABLE', 'blocked', 'unstable'],
      ['UNKNOWN', 'unknown', 'unknown'],
      ['A_NEW_WORD', 'unknown', 'unknown'],
      ['constructor', 'unknown', 'unknown'],
      [null, 'unknown', 'unknown'],
    ] as const;
    for (const [mergeStateStatus, mergeState, mergeStateDetail] of rows) {
      const { adapter } = adapterOfPages(page({ nodes: [run()], mergeStateStatus }));
      expect(await adapter.readForgeMerge(ASKING), `${mergeStateStatus}`).toEqual({ ...ONE_CHECK, mergeState, mergeStateDetail });
    }
  });

  it('gives each conclusion its word', async () => {
    const runWords = [
      ['SUCCESS', 'success'], ['FAILURE', 'failure'], ['CANCELLED', 'cancelled'], ['SKIPPED', 'skipped'], ['TIMED_OUT', 'timed-out'],
      ['ACTION_REQUIRED', 'action-required'], ['NEUTRAL', 'neutral'], ['STALE', 'stale'], ['STARTUP_FAILURE', 'failure'],
      ['A_NEW_WORD', 'other'], ['constructor', 'other'], ['__proto__', 'other'], [null, 'other'],
    ] as const;
    for (const [conclusion, word] of runWords) {
      expect(await checksOf(run({ conclusion })), `run ${conclusion}`).toEqual([{ ...GATE_CHECK, conclusion: word }]);
    }
    for (const state of ['IN_PROGRESS', 'QUEUED', 'WAITING', 'A_NEW_WORD']) {
      for (const conclusion of ['SUCCESS', 'FAILURE', null, undefined]) {
        expect(await checksOf(run({ status: state, conclusion, startedAt: null })), `${state} ${conclusion}`).toEqual([
          { name: 'gate', conclusion: 'pending', startedAtIso: null },
        ]);
      }
    }
    const statusWords = [
      ['SUCCESS', 'success'], ['FAILURE', 'failure'], ['ERROR', 'failure'], ['PENDING', 'pending'], ['EXPECTED', 'pending'],
      ['A_NEW_WORD', 'other'], ['constructor', 'other'],
    ] as const;
    for (const [state, word] of statusWords) {
      expect(await checksOf(status({ state })), `status ${state}`).toEqual([{ name: 'review', conclusion: word, startedAtIso: T2 }]);
    }
  });

  it('gives the start of a check and null without one', async () => {
    const running = run({ status: 'IN_PROGRESS', conclusion: null });
    const rows: ReadonlyArray<readonly [string, Node, string | null]> = [
      ['running', running, T1],
      ['completed', run(), T1],
      ['queued', { ...running, status: 'QUEUED' }, null],
      ['waiting', { ...running, status: 'WAITING' }, null],
      ['running without a time', without(running, 'startedAt'), null],
      ['a time that cannot be read', { ...running, startedAt: 'soon' }, null],
      ['a time of the wrong type', { ...running, startedAt: 7 }, null],
      ['a status', status(), T2],
      ['a status without a time', status({ createdAt: null }), null],
    ];
    for (const [title, node, startedAtIso] of rows) {
      expect(await checksOf(node), title).toEqual([expect.objectContaining({ startedAtIso })]);
    }
  });

  it('answers as before when nobody asks', async () => {
    const { adapter, calls } = adapterOfPages(page({ nodes: [run(), run()], next: 'c1' }), page({ nodes: [status()] }));
    const result = await adapter.readForgeMerge(REQUEST);
    expect(result).toEqual(okAnswer(GREEN_GATE));
    expect(Object.keys(result)).toEqual([
      'outcome', 'prState', 'liveHeadSha', 'mergeState', 'baseRef', 'mergedAtIso', 'mergeCommitOid', 'contexts', 'unresolvedThreads',
    ]);
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(queryOf(args)).toContain('completedAt');
      expect(queryOf(args)).not.toContain('startedAt');
    }

    // Every form of a check run keeps its answer of before, also where a caller who asks is refused.
    const open = { completedAt: null };
    const rows: ReadonlyArray<readonly [string, Node, string | null]> = [
      ['queued', run({ ...open, status: 'QUEUED', conclusion: null }), 'QUEUED'],
      ['running', run({ ...open, status: 'IN_PROGRESS', conclusion: null }), 'IN_PROGRESS'],
      ['running without the field', without(run({ ...open, status: 'IN_PROGRESS' }), 'conclusion'), 'IN_PROGRESS'],
      ['running with an old conclusion', run({ ...open, status: 'IN_PROGRESS', conclusion: 'FAILURE' }), 'FAILURE'],
      ['completed with null', run({ ...open, conclusion: null }), 'COMPLETED'],
      ['completed without the field', without(run(open), 'conclusion'), 'COMPLETED'],
      ['conclusion of the wrong type', run({ ...open, conclusion: 1 }), 'COMPLETED'],
      ['no status', without(run({ ...open, conclusion: 'FAILURE' }), 'status'), 'FAILURE'],
      ['status of the wrong type', run({ ...open, status: 1, conclusion: 'FAILURE' }), 'FAILURE'],
      ['neither status nor conclusion', run({ ...open, status: null, conclusion: null }), null],
      ['an empty conclusion', run({ ...open, conclusion: '' }), null],
    ];
    for (const [title, node, state] of rows) {
      const answered = await adapterOfPages(page({ nodes: [node] })).adapter.readForgeMerge(REQUEST);
      expect(answered, title).toEqual(state === null ? MALFORMED : okAnswer({ state }));
    }
  });

  // After every row the SAME adapter reads once more and must give exactly the new answer.
  it('gives no check of a read that did not end', async () => {
    const firstPage = async () => answer(page({ nodes: [status()], next: 'c1' }));
    const lastPage = async () => answer(page({ nodes: [run()] }));

    // The budget is used up before the first page or before the second one.
    for (const usedMs of [58_001, 0]) {
      const slowPage = async () => {
        budget.clock.ms += 58_001;
        return firstPage();
      };
      const budget = adapterOf(...(usedMs === 0 ? [slowPage] : []), lastPage);
      budget.clock.ms += usedMs;
      expect(await budget.adapter.readForgeMerge(ASKING)).toEqual({ outcome: 'budget-exhausted' });
      expect(budget.calls).toHaveLength(usedMs === 0 ? 1 : 0);
      budget.clock.ms = Date.parse(NOW_ISO);
      expect(await budget.adapter.readForgeMerge(ASKING)).toEqual(ONE_CHECK);
    }

    // A command fails on page one or on page two.
    const failures: ReadonlyArray<readonly [() => Promise<GhInvocationResult>, string]> = [
      [async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }), 'gh api graphql failed (exit 1)'],
      [() => Promise.reject(new Error('boom')), 'gh api graphql could not complete'],
    ];
    for (const [fail, reason] of failures) {
      for (const before of [[], [firstPage]]) {
        const { adapter, calls } = adapterOf(...before, fail, lastPage);
        expect(await adapter.readForgeMerge(ASKING)).toEqual(unavailable('forge-error', reason));
        expect(await adapter.readForgeMerge(ASKING)).toEqual(ONE_CHECK);
        expect(calls).toHaveLength(before.length + 2);
        expect(calls.at(-1)?.some((arg) => arg.startsWith('contextsAfter='))).toBe(false);
      }
    }

    // Page two answers or rejects after the limit, or never.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const kind of ['late answer', 'late error', 'never']) {
        let settle = (): void => undefined;
        const latePage = () =>
          new Promise<GhInvocationResult>((resolve, reject) => {
            if (kind === 'late answer') {
              settle = () => resolve(answer(page({ nodes: [status()] })));
            } else if (kind === 'late error') {
              settle = () => reject(new Error('late failure'));
            }
          });
        const { adapter, calls } = adapterOf(firstPage, latePage, lastPage);
        const pending = adapter.readForgeMerge(ASKING);
        await vi.advanceTimersByTimeAsync(30_000);
        const first = await pending;
        settle();
        // Node reports an unhandled rejection before the next round of the event loop.
        await new Promise((resolve) => setImmediate(resolve));
        expect(first, kind).toEqual(unavailable('forge-error', 'gh api graphql timed out'));
        expect(await adapter.readForgeMerge(ASKING), kind).toEqual(ONE_CHECK);
        expect(calls).toHaveLength(3);
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('gives no answer for a malformed check', async () => {
    const unreadablePage = unavailable('unreadable', 'gh api graphql returned an unreadable contexts page');
    const own = (key: string): Node => JSON.parse(`{ ${JSON.stringify(key)}: { "name": "gate" } }`) as Node;
    const nameless = without(run(), 'name');
    const rows: ReadonlyArray<readonly [string, string, unknown]> = [
      ['text that does not parse', '{not json', unavailable('unreadable', 'gh api graphql returned an unreadable answer')],
      ['empty text', '', unavailable('forge-error', 'gh api graphql returned no output')],
      ['text above the bound', page({ nodes: [run()] }).padEnd(1_048_577), unavailable('forge-error', 'gh api graphql output too large')],
      ['an array-like object', page({ nodes: { 0: run(), length: 1 } }), unreadablePage],
      ...([
        ['no name', nameless],
        ['a null name', run({ name: null })],
        ['a name of the wrong type', run({ name: 1 })],
        ['a status without a name', without(status(), 'context')],
        ['no status', without(run(), 'status')],
        ['a null status', run({ status: null })],
        ['a status of the wrong type', run({ status: 1 })],
        ['an empty status', run({ status: '' })],
        ['a completed run without the conclusion field', without(run(), 'conclusion')],
        ['a conclusion of the wrong type', run({ conclusion: 1 })],
        ['a running one with a conclusion of the wrong type', run({ status: 'IN_PROGRESS', conclusion: {} })],
        ['a null node', null],
        ['a list as a node', [run()]],
        ['the name only under a key that is not expected', { ...nameless, title: 'gate' }],
        ...['__proto__', 'constructor', 'prototype'].map(
          (key) => [`the name only under ${key}`, Object.defineProperties({}, {
            ...Object.getOwnPropertyDescriptors(nameless), ...Object.getOwnPropertyDescriptors(own(key)),
          })] as const,
        ),
      ] as const).map(([title, node]) => [title, page({ nodes: [status(), node] }), MALFORMED] as const),
    ];
    for (const [title, stdout, expected] of rows) {
      expect(await adapterOfPages(stdout).adapter.readForgeMerge(ASKING), title).toEqual(expected);
    }
    expect(rows.filter(([, stdout]) => stdout.includes('"__proto__":{"name":"gate"}'))).toHaveLength(1);
  });

  it.each(['extra', '__proto__', 'constructor', 'prototype'])('reads a complete check past the key %s', async (key) => {
    const intruder = `{"${key}":{"name":"other","status":"QUEUED","conclusion":"FAILURE"},`;
    const stdout = page({ nodes: [run()] }).replace('{"__typename"', `${intruder}"__typename"`);
    expect(stdout).toContain(intruder);
    expect(await adapterOfPages(stdout).adapter.readForgeMerge(ASKING)).toEqual(ONE_CHECK);
  });
});
