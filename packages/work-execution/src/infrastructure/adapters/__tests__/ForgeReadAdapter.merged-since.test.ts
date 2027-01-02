// ForgeReadAdapter.listMergedPullRequestsSince (PRL1a): one read-only paginated
// graphql query for the pull requests merged at or after a strict UTC cutoff;
// a request that is not plain data, a thrown, partial, oversized, failed,
// malformed or unconfigured answer is unavailable with a fixed reason code,
// never a truncated list and never an echoed secret.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  ForgeReadAdapter,
  MAX_MERGE_RECORD_BACKFILL_PAGES,
  MAX_MERGED_PULL_REQUESTS_SINCE_PAGES,
  MERGED_PULL_REQUESTS_SINCE_QUERY,
  type ForgeReadAdapterOptions,
} from '../ForgeReadAdapter.adapter.js';
import {
  MAX_MERGE_RECORD_BACKFILL,
  MAX_MERGED_PULL_REQUESTS_SINCE,
  type ListMergedPullRequestsSinceResult,
} from '../../../application/ports/out/ForgeReadPort.out-port.js';

// Assembled at runtime so no credential-shaped literal is ever committed.
const GH_SAMPLE = 'ghp_' + 'ABCDEFGHIJKLMNOPQRST';

const NOW_ISO = '2026-12-05T00:00:00.000Z';
const SINCE_ISO = '2026-11-01T10:00:00.000Z';
const SINCE_MS = Date.parse(SINCE_ISO);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function isoAt(offsetMs: number): string {
  return new Date(SINCE_MS + offsetMs).toISOString();
}

function oid(seed: number): string {
  return seed.toString(16).padStart(40, '0');
}

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function makeAdapter(options: Partial<ForgeReadAdapterOptions> = {}): ForgeReadAdapter {
  return new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2', runGh: async () => ok(''), ...options });
}

function prNode(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const mergedAt = overrides.mergedAt ?? isoAt(HOUR_MS);
  return {
    number,
    headRefName: `PV${number}`,
    headRefOid: oid(number),
    baseRefName: 'main',
    mergedAt,
    updatedAt: mergedAt,
    ...overrides,
  };
}

function pageJson(
  nodes: unknown,
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null },
): string {
  return JSON.stringify({ data: { repository: { pullRequests: { pageInfo, nodes } } } });
}

function read(adapter: ForgeReadAdapter, request: unknown): Promise<ListMergedPullRequestsSinceResult> {
  return adapter.listMergedPullRequestsSince(request as Parameters<ForgeReadAdapter['listMergedPullRequestsSince']>[0]);
}

function unavailable(reason: string): ListMergedPullRequestsSinceResult {
  return { outcome: 'unavailable', reason } as ListMergedPullRequestsSinceResult;
}

function countingAdapter(stdout: string): { adapter: ForgeReadAdapter; calls: () => number } {
  let calls = 0;
  const adapter = makeAdapter({
    runGh: async () => {
      calls += 1;
      return ok(stdout);
    },
  });
  return { adapter, calls: () => calls };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW_ISO));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('listMergedPullRequestsSince: listed answers', () => {
  it('lists the merged pull requests with head commit and base branch, reading one read-only graphql query', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(pageJson([prNode(3, { baseRefName: 'release' })]));
      },
    });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(result).toEqual({
      outcome: 'listed',
      pullRequests: [
        { number: 3, headRef: 'PV3', headRefOid: oid(3), baseRefName: 'release', mergedAtIso: isoAt(HOUR_MS) },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(calls.join(' ')).toContain(`query=${MERGED_PULL_REQUESTS_SINCE_QUERY}`);
    expect(calls.join(' ')).toContain('owner=fleet');
    expect(calls.join(' ')).toContain('repo=fleet-v2');
    expect(calls.join(' ')).not.toMatch(/-H|--create|--edit|--delete|--merge/);
  });

  it('includes a PR merged exactly at sinceIso and excludes one merged 1ms before', async () => {
    const adapter = makeAdapter({
      runGh: async () =>
        ok(pageJson([prNode(1, { mergedAt: isoAt(0) }), prNode(2, { mergedAt: isoAt(-1) })])),
    });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([1]);
  });

  it('accepts a sinceIso without fractional seconds', async () => {
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson([prNode(1, { mergedAt: '2026-11-01T10:00:00Z' })])),
    });
    const result = await read(adapter, { sinceIso: '2026-11-01T10:00:00Z' });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests).toHaveLength(1);
  });

  it('orders results by mergedAtIso ascending then number ascending', async () => {
    const adapter = makeAdapter({
      runGh: async () =>
        ok(
          pageJson([
            prNode(9, { mergedAt: isoAt(3 * HOUR_MS) }),
            prNode(5, { mergedAt: isoAt(2 * HOUR_MS) }),
            prNode(4, { mergedAt: isoAt(2 * HOUR_MS) }),
            prNode(20, { mergedAt: isoAt(HOUR_MS) }),
          ]),
        ),
    });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([20, 4, 5, 9]);
  });

  it('continues past a page containing an older PR updated after sinceIso and stops after a full page last updated older than sinceIso minus margin', async () => {
    const pages = [
      pageJson(
        [
          prNode(1, { mergedAt: isoAt(HOUR_MS) }),
          prNode(2, { mergedAt: isoAt(-2 * HOUR_MS), updatedAt: isoAt(HOUR_MS) }),
        ],
        {
          hasNextPage: true,
          endCursor: 'c1',
        },
      ),
      pageJson([prNode(3, { mergedAt: isoAt(2 * HOUR_MS) })], { hasNextPage: true, endCursor: 'c2' }),
      pageJson(
        [
          prNode(4, { mergedAt: isoAt(-DAY_MS - HOUR_MS), updatedAt: isoAt(-DAY_MS - HOUR_MS) }),
          prNode(5, { mergedAt: isoAt(-3 * DAY_MS), updatedAt: isoAt(-3 * DAY_MS) }),
        ],
        {
          hasNextPage: true,
          endCursor: 'c3',
        },
      ),
      pageJson([prNode(6, { mergedAt: isoAt(HOUR_MS) })]),
    ];
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => ok(pages[calls++] ?? pageJson([])),
    });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(calls).toBe(3);
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 3]);
  });

  it('does not stop on a page whose oldest update is within the margin below sinceIso', async () => {
    const pages = [
      pageJson(
        [
          prNode(1, { mergedAt: isoAt(-DAY_MS), updatedAt: isoAt(-HOUR_MS) }),
          prNode(2, { mergedAt: isoAt(-3 * DAY_MS), updatedAt: isoAt(-2 * HOUR_MS) }),
        ],
        {
          hasNextPage: true,
          endCursor: 'c1',
        },
      ),
      pageJson([prNode(3, { mergedAt: isoAt(HOUR_MS) })]),
    ];
    let calls = 0;
    const adapter = makeAdapter({ runGh: async () => ok(pages[calls++] ?? pageJson([])) });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(calls).toBe(2);
    expect(result.outcome === 'listed' && result.pullRequests.map((entry) => entry.number)).toEqual([3]);
  });

  it('does not stop on a page of old merged PRs edited recently and still lists a newer merge on a later page', async () => {
    const pages = [
      pageJson(
        [
          prNode(1, { mergedAt: isoAt(-3 * DAY_MS), updatedAt: isoAt(HOUR_MS) }),
          prNode(2, { mergedAt: isoAt(-4 * DAY_MS), updatedAt: isoAt(-HOUR_MS) }),
        ],
        { hasNextPage: true, endCursor: 'c1' },
      ),
      pageJson([prNode(3, { mergedAt: isoAt(2 * HOUR_MS) })]),
    ];
    let calls = 0;
    const adapter = makeAdapter({ runGh: async () => ok(pages[calls++] ?? pageJson([])) });
    const result = await read(adapter, { sinceIso: SINCE_ISO });
    expect(calls).toBe(2);
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([3]);
  });

  it('lists an empty answer when no PR merged since the cutoff', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(pageJson([])) });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual({ outcome: 'listed', pullRequests: [] });
  });

  it('reflects a newly merged PR on the very next call with no caching', async () => {
    let answer = pageJson([prNode(1)]);
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok(answer);
      },
    });
    const first = await read(adapter, { sinceIso: SINCE_ISO });
    expect(first.outcome === 'listed' && first.pullRequests.map((entry) => entry.number)).toEqual([1]);
    answer = pageJson([prNode(2, { mergedAt: isoAt(2 * HOUR_MS) }), prNode(1)]);
    const second = await read(adapter, { sinceIso: SINCE_ISO });
    expect(second.outcome === 'listed' && second.pullRequests.map((entry) => entry.number)).toEqual([1, 2]);
    expect(calls).toBe(2);
  });

  it('lists a result that reaches exactly the limit', async () => {
    const nodes = Array.from({ length: 3 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({ runGh: async () => ok(pageJson(nodes)) });
    const result = await read(adapter, { sinceIso: SINCE_ISO, limit: 3 });
    expect(result.outcome === 'listed' && result.pullRequests).toHaveLength(3);
  });

  it('accepts an explicit repository override and a sinceIso within the future skew', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(pageJson([]));
      },
    });
    const result = await read(adapter, {
      sinceIso: new Date(Date.now() + 30_000).toISOString(),
      repository: { owner: 'other', repo: 'repo-x' },
    });
    expect(result.outcome).toBe('listed');
    expect(calls.join(' ')).toContain('owner=other');
    expect(calls.join(' ')).toContain('repo=repo-x');
  });
});

describe('listMergedPullRequestsSince: refusal paths', () => {
  it('refuses empty sinceIso with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    expect(await read(adapter, { sinceIso: '' })).toEqual(unavailable('invalid-request'));
    expect(calls()).toBe(0);
  });

  it('refuses non-string sinceIso with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    for (const sinceIso of [Date.parse(SINCE_ISO), null, {}, undefined]) {
      expect(await read(adapter, { sinceIso })).toEqual(unavailable('invalid-request'));
    }
    expect(calls()).toBe(0);
  });

  it('refuses date-only or non-UTC sinceIso with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    for (const sinceIso of [
      '2026-11-01',
      '2026-11-01T10:00:00+01:00',
      '2026-11-01T10:00:00',
      '2026-11-01T10:00:00.1234Z',
      '2026-02-30T00:00:00Z',
      '2026-11-01T25:00:00Z',
      ' 2026-11-01T10:00:00Z',
    ]) {
      expect(await read(adapter, { sinceIso })).toEqual(unavailable('invalid-request'));
    }
    expect(calls()).toBe(0);
  });

  it('refuses future sinceIso beyond skew with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    expect(await read(adapter, { sinceIso: new Date(Date.now() + 61_000).toISOString() })).toEqual(
      unavailable('invalid-request'),
    );
    expect(calls()).toBe(0);
  });

  it('refuses hostile Proxy request with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    expect(await read(adapter, new Proxy({ sinceIso: SINCE_ISO }, {}))).toEqual(unavailable('invalid-request'));
    const throwing = new Proxy(
      { sinceIso: SINCE_ISO },
      {
        ownKeys() {
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
        get() {
          throw new Error('trap');
        },
      },
    );
    expect(await read(adapter, throwing)).toEqual(unavailable('invalid-request'));
    const revocable = Proxy.revocable({ sinceIso: SINCE_ISO }, {});
    revocable.revoke();
    expect(await read(adapter, revocable.proxy)).toEqual(unavailable('invalid-request'));
    expect(await read(adapter, { sinceIso: SINCE_ISO, repository: new Proxy({ owner: 'a', repo: 'b' }, {}) })).toEqual(
      unavailable('invalid-request'),
    );
    expect(calls()).toBe(0);
  });

  it('refuses getter-bearing request with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    const plainGetter = {
      get sinceIso() {
        return SINCE_ISO;
      },
    };
    expect(await read(adapter, plainGetter)).toEqual(unavailable('invalid-request'));
    const throwingGetter = {
      sinceIso: SINCE_ISO,
      get limit(): number {
        throw new Error('getter ran');
      },
    };
    expect(await read(adapter, throwingGetter)).toEqual(unavailable('invalid-request'));
    const getterRepository = {
      sinceIso: SINCE_ISO,
      repository: {
        owner: 'a',
        get repo() {
          return 'b';
        },
      },
    };
    expect(await read(adapter, getterRepository)).toEqual(unavailable('invalid-request'));
    expect(calls()).toBe(0);
  });

  it('refuses an unknown request key and a non-plain request with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    expect(await read(adapter, { sinceIso: SINCE_ISO, extra: 1 })).toEqual(unavailable('invalid-request'));
    expect(await read(adapter, null)).toEqual(unavailable('invalid-request'));
    expect(await read(adapter, [SINCE_ISO])).toEqual(unavailable('invalid-request'));
    expect(calls()).toBe(0);
  });

  it('refuses invalid limit with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    for (const limit of [0, -1, 1.5, MAX_MERGE_RECORD_BACKFILL + 1, Number.NaN, '5', null]) {
      expect(await read(adapter, { sinceIso: SINCE_ISO, limit })).toEqual(unavailable('invalid-request'));
    }
    expect(calls()).toBe(0);
  });

  it('refuses a non-finite timeoutMs and a malformed repository with invalid-request', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      expect(await read(adapter, { sinceIso: SINCE_ISO, timeoutMs })).toEqual(unavailable('invalid-request'));
    }
    expect(await read(adapter, { sinceIso: SINCE_ISO, repository: { owner: 'a', repo: 'b', extra: 1 } })).toEqual(
      unavailable('invalid-request'),
    );
    expect(calls()).toBe(0);
  });

  it('refuses missing runGh with forge-not-configured', async () => {
    const adapter = new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2' });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('forge-not-configured'));
  });

  it('refuses unconfigured or invalid repository with invalid-repository', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    const unconfigured = new ForgeReadAdapter({ runGh: async () => ok(pageJson([])) });
    expect(await read(unconfigured, { sinceIso: SINCE_ISO })).toEqual(unavailable('invalid-repository'));
    expect(await read(adapter, { sinceIso: SINCE_ISO, repository: { owner: 'bad owner', repo: 'x' } })).toEqual(
      unavailable('invalid-repository'),
    );
    expect(await read(adapter, { sinceIso: SINCE_ISO, repository: { owner: 'a', repo: 5 } })).toEqual(
      unavailable('invalid-repository'),
    );
    expect(calls()).toBe(0);
  });

  it('refuses expired timeoutMs and deadline-exceeded read with timed-out', async () => {
    const { adapter, calls } = countingAdapter(pageJson([]));
    expect(await read(adapter, { sinceIso: SINCE_ISO, timeoutMs: 0 })).toEqual(unavailable('timed-out'));
    expect(await read(adapter, { sinceIso: SINCE_ISO, timeoutMs: -5 })).toEqual(unavailable('timed-out'));
    expect(calls()).toBe(0);
    const slow = makeAdapter({
      timeoutMs: 20,
      runGh: () => new Promise<GhInvocationResult>(() => undefined),
    });
    expect(await read(slow, { sinceIso: SINCE_ISO })).toEqual(unavailable('timed-out'));
  });

  it('refuses non-zero gh exit and rejecting runGh with forge-failed', async () => {
    const failing = makeAdapter({ runGh: async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }) });
    expect(await read(failing, { sinceIso: SINCE_ISO })).toEqual(unavailable('forge-failed'));
    const rejecting = makeAdapter({
      runGh: async () => {
        throw new Error('transport broke');
      },
    });
    expect(await read(rejecting, { sinceIso: SINCE_ISO })).toEqual(unavailable('forge-failed'));
  });

  it('refuses oversized stdout with too-large', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(`x${'y'.repeat(1_048_576)}`) });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('too-large'));
  });

  it('refuses malformed JSON page and GraphQL errors with unreadable-pull-requests', async () => {
    const malformed = makeAdapter({ runGh: async () => ok('{not json') });
    expect(await read(malformed, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
    const graphqlErrors = makeAdapter({
      runGh: async () => ok(JSON.stringify({ errors: [{ message: 'nope' }], data: null })),
    });
    expect(await read(graphqlErrors, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
    const missingPageInfo = makeAdapter({
      runGh: async () => ok(JSON.stringify({ data: { repository: { pullRequests: { nodes: [prNode(1)] } } } })),
    });
    expect(await read(missingPageInfo, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
  });

  it('refuses non-array nodes field with unreadable-pull-requests', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(pageJson('nope')) });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
  });

  it('refuses node with missing or invalid headRefOid with unreadable-pull-requests', async () => {
    const withoutOid = prNode(1);
    delete withoutOid.headRefOid;
    const cases: unknown[] = [
      withoutOid,
      prNode(1, { headRefOid: null }),
      prNode(1, { headRefOid: 'abc123' }),
      prNode(1, { headRefOid: oid(0xabc).toUpperCase() }),
      prNode(1, { headRefOid: `${oid(1)}0` }),
      prNode(1, { headRefOid: 12 }),
    ];
    for (const node of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(pageJson([node])) });
      expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
    }
  });

  it('refuses malformed or secret-shaped ref or unparseable mergedAt with unreadable-pull-requests', async () => {
    const cases: unknown[] = [
      prNode(1, { baseRefName: null }),
      prNode(1, { baseRefName: '' }),
      prNode(1, { baseRefName: GH_SAMPLE }),
      prNode(1, { baseRefName: `x${'y'.repeat(256)}` }),
      prNode(1, { baseRefName: 'ma\nin' }),
      prNode(1, { headRefName: GH_SAMPLE }),
      prNode(1, { headRefName: `x${'y'.repeat(256)}` }),
      prNode(1, { headRefName: 7 }),
      prNode(1, { mergedAt: null }),
      prNode(1, { mergedAt: 'not a time' }),
      prNode(1, { updatedAt: null }),
      prNode(1, { updatedAt: 'not a time' }),
      prNode(1, { number: 'seven' }),
      'not a record',
    ];
    for (const node of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(pageJson([node])) });
      expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
    }
  });

  it('refuses duplicate PR numbers with unreadable-pull-requests', async () => {
    const sameBatch = makeAdapter({ runGh: async () => ok(pageJson([prNode(7), prNode(7)])) });
    expect(await read(sameBatch, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
    const acrossPages = makeAdapter({
      runGh: async (args) => {
        const first = !args.some((entry) => entry.startsWith('after='));
        return ok(
          pageJson(first ? [prNode(7)] : [prNode(7), prNode(8)], {
            hasNextPage: first,
            endCursor: first ? 'c1' : null,
          }),
        );
      },
    });
    expect(await read(acrossPages, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
  });

  it('refuses hasNextPage true with null endCursor with unreadable-pull-requests', async () => {
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson([prNode(1)], { hasNextPage: true, endCursor: null })),
    });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('unreadable-pull-requests'));
  });

  it('refuses more matching results than limit with partial-pull-requests', async () => {
    const nodes = Array.from({ length: 4 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({ runGh: async () => ok(pageJson(nodes)) });
    expect(await read(adapter, { sinceIso: SINCE_ISO, limit: 3 })).toEqual(unavailable('partial-pull-requests'));
  });

  it('does not count PRs merged before sinceIso against the limit', async () => {
    const nodes = [prNode(1), prNode(2, { mergedAt: isoAt(-HOUR_MS) }), prNode(3, { mergedAt: isoAt(-HOUR_MS) })];
    const adapter = makeAdapter({ runGh: async () => ok(pageJson(nodes)) });
    const result = await read(adapter, { sinceIso: SINCE_ISO, limit: 1 });
    expect(result.outcome === 'listed' && result.pullRequests.map((entry) => entry.number)).toEqual([1]);
  });

  it('refuses exhausted page budget when hasNextPage remains true with partial-pull-requests', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok(pageJson([prNode(calls)], { hasNextPage: true, endCursor: `c${calls}` }));
      },
    });
    expect(await read(adapter, { sinceIso: SINCE_ISO })).toEqual(unavailable('partial-pull-requests'));
    expect(calls).toBe(MAX_MERGED_PULL_REQUESTS_SINCE_PAGES);
    expect(MAX_MERGED_PULL_REQUESTS_SINCE_PAGES).toBe(10);
  });

  it('refuses a limit above the backfill bound', async () => {
    const { adapter, calls } = countingAdapter(pageJson([prNode(1)]));
    expect(await read(adapter, { sinceIso: SINCE_ISO, limit: MAX_MERGE_RECORD_BACKFILL + 1 })).toEqual(unavailable('invalid-request'));
    expect(calls()).toBe(0);
    const result = await read(adapter, { sinceIso: SINCE_ISO, limit: MAX_MERGE_RECORD_BACKFILL });
    expect(result).toEqual({
      outcome: 'listed',
      pullRequests: [{ number: 1, headRef: 'PV1', headRefOid: oid(1), baseRefName: 'main', mergedAtIso: isoAt(HOUR_MS) }],
    });
    expect(calls()).toBe(1);
    expect(MAX_MERGE_RECORD_BACKFILL).toBe(2500);
  });

  it.each([
    [MAX_MERGED_PULL_REQUESTS_SINCE, MAX_MERGED_PULL_REQUESTS_SINCE_PAGES],
    [MAX_MERGED_PULL_REQUESTS_SINCE + 1, MAX_MERGE_RECORD_BACKFILL_PAGES],
  ] as const)('reads for a limit of %i at most %i pages', async (limit, maxPages) => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok(pageJson([prNode(calls)], { hasNextPage: true, endCursor: `c${calls}` }));
      },
    });
    expect(await read(adapter, { sinceIso: SINCE_ISO, limit })).toEqual(unavailable('partial-pull-requests'));
    expect(calls).toBe(maxPages);
  });
  it('records the backfill page bound as 30', () => {
    expect(MAX_MERGE_RECORD_BACKFILL_PAGES).toBe(30);
  });
});
