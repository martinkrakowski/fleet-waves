// ForgeReadAdapter.listPullRequests: two read-only paginated graphql queries, one
// for every open pull request and one for those merged or closed since a cutoff,
// between two one-page reads of the most recently updated pull requests.
// Anything partial, oversized, failed or malformed is unavailable with a fixed
// reason code, never a shorter list.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  ForgeReadAdapter,
  LIST_CLOSED_PULL_REQUESTS_QUERY,
  LIST_OPEN_PULL_REQUESTS_QUERY,
  LIST_RECENTLY_UPDATED_QUERY,
  MAX_LIST_PULL_REQUESTS_PAGES,
  parseListPullRequestsPage,
  WITHHELD_TITLE,
  type ForgeReadAdapterOptions,
} from '../ForgeReadAdapter.adapter.js';
import {
  MAX_MERGED_PULL_REQUESTS,
  type ForgeListedPullRequest,
  type ListPullRequestsResult,
} from '../../../application/ports/out/ForgeReadPort.out-port.js';
import { MAX_PULL_REQUEST_NUMBER } from '../../../domain/held-work-order.js';

// Assembled at runtime so no credential-shaped literal is ever committed.
const GH_SAMPLE = 'ghp_' + 'ABCDEFGHIJKLMNOPQRST';

const NOW_ISO = '2026-12-05T00:00:00.000Z';
const SINCE_ISO = '2026-11-01T10:00:00.000Z';
const SINCE_MS = Date.parse(SINCE_ISO);
const HOUR_MS = 3_600_000;

type Node = Record<string, unknown>;

function isoAt(offsetMs: number): string {
  return new Date(SINCE_MS + offsetMs).toISOString();
}

function oid(seed: number): string {
  return seed.toString(16).padStart(40, '0');
}

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function openNode(number: number, overrides: Node = {}): Node {
  return {
    number,
    state: 'OPEN',
    headRefOid: oid(number),
    headRefName: `topic-${number}`,
    baseRefName: 'main',
    title: `Change ${number}`,
    mergedAt: null,
    closedAt: null,
    updatedAt: isoAt(HOUR_MS),
    statusCheckRollup: null,
    ...overrides,
  };
}

function mergedNode(number: number, overrides: Node = {}): Node {
  return openNode(number, { state: 'MERGED', mergedAt: isoAt(HOUR_MS), closedAt: isoAt(HOUR_MS), ...overrides });
}

function closedNode(number: number, overrides: Node = {}): Node {
  return openNode(number, { state: 'CLOSED', closedAt: isoAt(HOUR_MS), ...overrides });
}

function checkRun(status: unknown, conclusion: unknown): Node {
  return { __typename: 'CheckRun', status, conclusion };
}

function statusContext(state: unknown): Node {
  return { __typename: 'StatusContext', state };
}

function rollup(nodes: unknown, hasNextPage = false): Node {
  return { contexts: { pageInfo: { hasNextPage, endCursor: hasNextPage ? 'c1' : null }, nodes } };
}

function pageJson(nodes: unknown, next: string | null = null): string {
  const pageInfo = { hasNextPage: next !== null, endCursor: next };
  return JSON.stringify({ data: { repository: { pullRequests: { pageInfo, nodes } } } });
}

/** The fields the recently-updated query asks for: a full node without its CI state. */
function recent(node: Node): Node {
  const fields = { ...node };
  delete fields.statusCheckRollup;
  return fields;
}

function isRecentQuery(args: readonly string[]): boolean {
  return args.includes(`query=${LIST_RECENTLY_UPDATED_QUERY}`);
}

/**
 * A fake forge: page `i` of each query is answered by the `i`th string. `recents`
 * answers the recently-updated reads before and after the listing; `calls` holds
 * the listing requests only, `recentCalls` the others.
 */
function forge(
  open: readonly string[] = [pageJson([])],
  closed: readonly string[] = [pageJson([])],
  options: Partial<ForgeReadAdapterOptions> = {},
  recents: readonly string[] = [pageJson([]), pageJson([])],
): { adapter: ForgeReadAdapter; calls: (readonly string[])[]; recentCalls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const recentCalls: (readonly string[])[] = [];
  let openIndex = 0;
  let closedIndex = 0;
  const adapter = new ForgeReadAdapter({
    owner: 'fleet',
    repo: 'sample',
    runGh: async (args) => {
      if (isRecentQuery(args)) {
        recentCalls.push(args);
        return ok(recents[recentCalls.length - 1] ?? '');
      }
      calls.push(args);
      const isOpen = args.includes(`query=${LIST_OPEN_PULL_REQUESTS_QUERY}`);
      return ok((isOpen ? open[openIndex++] : closed[closedIndex++]) ?? '');
    },
    ...options,
  });
  return { adapter, calls, recentCalls };
}

function read(adapter: ForgeReadAdapter, request: unknown = { mergedSince: SINCE_ISO }): Promise<ListPullRequestsResult> {
  return adapter.listPullRequests(request as Parameters<ForgeReadAdapter['listPullRequests']>[0]);
}

function unavailable(reason: string): ListPullRequestsResult {
  return { outcome: 'unavailable', reason } as ListPullRequestsResult;
}

async function listed(adapter: ForgeReadAdapter, request?: unknown): Promise<readonly ForgeListedPullRequest[]> {
  const result = await read(adapter, request);
  if (result.outcome !== 'listed') throw new Error(`expected listed, got ${result.reason}`);
  return result.pullRequests;
}

async function ciStateOf(statusCheckRollup: unknown): Promise<string> {
  const [entry] = await listed(forge([pageJson([openNode(1, { statusCheckRollup })])]).adapter);
  return entry!.ciState;
}

async function numbers(adapter: ForgeReadAdapter, request?: unknown): Promise<number[]> {
  return (await listed(adapter, request)).map((entry) => entry.number);
}

const UNREADABLE = unavailable('unreadable-pull-requests');
const PARTIAL = unavailable('partial-pull-requests');
const INVALID = unavailable('invalid-request');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW_ISO));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('listPullRequests: listed answers', () => {
  it('lists open, merged and closed pull requests with every field, ordered by number, from two read-only queries', async () => {
    const { adapter, calls } = forge(
      [pageJson([openNode(3)])],
      [pageJson([mergedNode(2, { baseRefName: 'release' }), closedNode(1)])],
    );
    expect(await read(adapter)).toEqual({
      outcome: 'listed',
      pullRequests: [
        { number: 1, state: 'closed', headSha: oid(1), headRef: 'topic-1', baseRef: 'main', title: 'Change 1', mergedAtIso: null, closedAtIso: isoAt(HOUR_MS), ciState: 'unknown' },
        { number: 2, state: 'merged', headSha: oid(2), headRef: 'topic-2', baseRef: 'release', title: 'Change 2', mergedAtIso: isoAt(HOUR_MS), closedAtIso: isoAt(HOUR_MS), ciState: 'unknown' },
        { number: 3, state: 'open', headSha: oid(3), headRef: 'topic-3', baseRef: 'main', title: 'Change 3', mergedAtIso: null, closedAtIso: null, ciState: 'unknown' },
      ],
    });
    expect(calls.map((args) => args.slice(0, 2))).toEqual([['api', 'graphql'], ['api', 'graphql']]);
    expect(calls[0]).toContain(`query=${LIST_OPEN_PULL_REQUESTS_QUERY}`);
    expect(calls[1]).toContain(`query=${LIST_CLOSED_PULL_REQUESTS_QUERY}`);
    expect(calls[0]).toContain('owner=fleet');
    expect(calls[0]).toContain('repo=sample');
  });

  it('asks for open pull requests, and for merged and closed ones ordered by last update', () => {
    expect(LIST_OPEN_PULL_REQUESTS_QUERY).toContain('states: OPEN, first: 100');
    expect(LIST_CLOSED_PULL_REQUESTS_QUERY).toContain('states: [MERGED, CLOSED], first: 100');
    expect(LIST_CLOSED_PULL_REQUESTS_QUERY).toContain('orderBy: {field: UPDATED_AT, direction: DESC}');
    expect(LIST_OPEN_PULL_REQUESTS_QUERY).toContain('contexts(first: 100)');
  });

  it('reads the repository named by the request and follows each cursor', async () => {
    const { adapter, calls } = forge([pageJson([openNode(1)], 'next'), pageJson([openNode(2)])]);
    expect(await numbers(adapter, { mergedSince: SINCE_ISO, repository: { owner: 'other', repo: 'thing' } })).toEqual([1, 2]);
    expect(calls[0]).toContain('owner=other');
    expect(calls[0]).toContain('repo=thing');
    expect(calls[0]?.join(' ')).not.toContain('after=');
    expect(calls[1]).toContain('after=next');
  });

  it('includes merged and closed pull requests at the cutoff and leaves out those 1ms before it', async () => {
    const { adapter } = forge(undefined, [
      pageJson([
        mergedNode(1, { mergedAt: isoAt(0) }),
        mergedNode(2, { mergedAt: isoAt(-1) }),
        closedNode(3, { closedAt: isoAt(0) }),
        closedNode(4, { closedAt: isoAt(-1) }),
      ]),
    ]);
    expect(await numbers(adapter)).toEqual([1, 3]);
  });

  it('lists an old open pull request even when the closed pages are old', async () => {
    const old = isoAt(-100 * HOUR_MS);
    const { adapter, calls } = forge(
      [pageJson([openNode(9, { updatedAt: old })], 'more'), pageJson([openNode(10, { updatedAt: old })])],
      [pageJson([closedNode(1, { closedAt: old, updatedAt: old })], 'next')],
    );
    expect(await numbers(adapter)).toEqual([9, 10]);
    expect(calls).toHaveLength(3);
  });

  it('leaves out a merged pull request updated after but merged before the cutoff, and reads on', async () => {
    const { adapter } = forge(undefined, [
      pageJson([mergedNode(1, { mergedAt: isoAt(-HOUR_MS), updatedAt: isoAt(HOUR_MS) })], 'next'),
      pageJson([mergedNode(2)]),
    ]);
    expect(await numbers(adapter)).toEqual([2]);
  });

  it('reads on past a page on which only some pull requests were updated before the cutoff', async () => {
    const stale = isoAt(-HOUR_MS);
    const { adapter } = forge(undefined, [
      pageJson([mergedNode(1), closedNode(2, { closedAt: stale, updatedAt: stale })], 'next'),
      pageJson([mergedNode(3)]),
    ]);
    expect(await numbers(adapter)).toEqual([1, 3]);
  });

  it('keeps the merged entry, once, for a number both queries answer', async () => {
    const { adapter } = forge([pageJson([openNode(5)])], [pageJson([mergedNode(5)])]);
    const entries = await listed(adapter, { mergedSince: SINCE_ISO, limit: 1 });
    expect(entries.map((entry) => [entry.number, entry.state])).toEqual([[5, 'merged']]);
  });

  it('withholds a secret-shaped title', async () => {
    const { adapter } = forge([pageJson([openNode(1, { title: `rotate ${GH_SAMPLE}` })])]);
    expect((await listed(adapter))[0]?.title).toBe(WITHHELD_TITLE);
  });

  it.each([
    ['keeps a title of exactly 200 bytes', 'é'.repeat(100), 'é'.repeat(100)],
    // Byte 200 falls inside the 66th three-byte sign, which is dropped whole.
    ['cuts before a character that crosses the bound', `ab ${'€'.repeat(80)}`, `ab ${'€'.repeat(65)}`],
    ['drops the word the bound falls in', `${'é'.repeat(95)} ${'ü'.repeat(20)}`, `${'é'.repeat(95)} `],
    ['leaves nothing of a single word over the bound', 'é'.repeat(150), ''],
  ])('%s', async (_name, title, expected) => {
    expect((await listed(forge([pageJson([openNode(1, { title })])]).adapter))[0]?.title).toBe(expected);
  });
});

describe('listPullRequests: changes during the read', () => {
  const newest = mergedNode(1, { updatedAt: isoAt(2 * HOUR_MS) });
  const before = recent(newest);
  const during = isoAt(3 * HOUR_MS);
  const old = isoAt(-HOUR_MS);

  /** Lists open 3 and merged 1, 2 on two closed pages, with `after` as the final recently-updated page. */
  function changed(after: readonly Node[], next: string | null = null): ReturnType<typeof forge> {
    return forge(
      [pageJson([openNode(3)])],
      [pageJson([newest], 'next'), pageJson([mergedNode(2)])],
      {},
      [pageJson([before], 'older'), pageJson(after, next)],
    );
  }

  it('reads the recently updated pull requests of every state once before and once after the listing', async () => {
    const { adapter, calls, recentCalls } = changed([before]);
    expect(await numbers(adapter)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(3);
    expect(recentCalls).toHaveLength(2);
    expect(recentCalls[1]?.join(' ')).not.toContain('after=');
    expect(LIST_RECENTLY_UPDATED_QUERY).toContain('states: [OPEN, MERGED, CLOSED], first: 100');
    expect(LIST_RECENTLY_UPDATED_QUERY).toContain('orderBy: {field: UPDATED_AT, direction: DESC}');
  });

  it.each([
    ['a merged one updated on an unread page', mergedNode(7, { updatedAt: during })],
    ['a closed one updated on an unread page', closedNode(7, { updatedAt: during })],
    ['an old one closed, then reopened between the two queries', openNode(7, { updatedAt: during })],
    ['one updated in the same second as the newest before the read', mergedNode(7, { updatedAt: isoAt(2 * HOUR_MS) })],
  ])('is partial when the listing missed %s', async (_name, node) => {
    expect(await read(changed([recent(node), before]).adapter)).toEqual(PARTIAL);
  });

  it.each([
    ['merged', mergedNode(3, { updatedAt: during })],
    ['closed', closedNode(3, { updatedAt: during })],
    ['reopened', openNode(2, { updatedAt: during })],
    ['given a new head', openNode(3, { headRefOid: oid(99), updatedAt: during })],
    ['only updated', openNode(3, { updatedAt: during })],
    ['merged within the second of its last update', mergedNode(3)],
    ['closed within the second of its last update', closedNode(3)],
    ['reopened within the second of its last update', openNode(2)],
    ['given a new head within the second of its last update', openNode(3, { headRefOid: oid(99) })],
    ['given a new head ref within the second of its last update', openNode(3, { headRefName: 'other' })],
    ['given a new base within the second of its last update', openNode(3, { baseRefName: 'release' })],
    ['given a new title within the second of its last update', openNode(3, { title: 'Other' })],
    ['given another merge time', mergedNode(2, { mergedAt: isoAt(2 * HOUR_MS) })],
    ['given another close time', mergedNode(2, { closedAt: isoAt(2 * HOUR_MS) })],
  ])('is partial when a listed pull request was %s before the final read', async (_name, node) => {
    expect(await read(changed([recent(node), before]).adapter)).toEqual(PARTIAL);
  });

  it('is partial when a listed open pull request ended before a cutoff slightly in the future', async () => {
    const ended = Date.parse(NOW_ISO) + 1_000;
    const times = { closedAt: new Date(ended).toISOString(), updatedAt: new Date(ended).toISOString() };
    const { adapter } = forge([pageJson([openNode(3)])], undefined, {}, [pageJson([]), pageJson([recent(closedNode(3, times))])]);
    expect(await read(adapter, { mergedSince: new Date(ended + 30_000).toISOString() })).toEqual(PARTIAL);
  });

  it('still lists when every listed pull request is unchanged and the others ended before the cutoff', async () => {
    const after = [
      recent(closedNode(8, { closedAt: old, updatedAt: during })),
      recent(mergedNode(9, { mergedAt: old, closedAt: old, updatedAt: during })),
      before,
      recent(mergedNode(2)),
      recent(openNode(3)),
    ];
    expect(await numbers(changed(after).adapter)).toEqual([1, 2, 3]);
  });

  it('is partial when more changed than one page shows, up to a tie with the newest before the read', async () => {
    const newer = recent(closedNode(8, { closedAt: old, updatedAt: during }));
    expect(await read(changed([newer], 'more').adapter)).toEqual(PARTIAL);
    expect(await read(changed([newer, before], 'more').adapter)).toEqual(PARTIAL);
    expect(await numbers(changed([newer, before, recent(mergedNode(2))], 'more').adapter)).toEqual([1, 2, 3]);
  });

  it('is partial when a repository empty before the read has more than one page after it', async () => {
    const after = pageJson([recent(openNode(1))], 'more');
    const { adapter } = forge([pageJson([openNode(1)])], undefined, {}, [pageJson([]), after]);
    expect(await read(adapter)).toEqual(PARTIAL);
  });

  it.each<[string, unknown]>([
    ['an unknown key', { ...before, extra: 1 }],
    ['a zero number', { ...before, number: 0 }],
    ['a null update time', { ...before, updatedAt: null }],
    ['a short head commit', { ...before, headRefOid: 'abc' }],
    ['a state that disagrees with its times', { ...before, state: 'OPEN' }],
    ['a null node', null],
  ])('is unavailable for a recently updated pull request with %s, before or after the listing', async (_name, node) => {
    const bad = pageJson([before, node]);
    expect(await read(forge(undefined, undefined, {}, [bad, pageJson([])]).adapter)).toEqual(UNREADABLE);
    expect(await read(forge(undefined, undefined, {}, [pageJson([]), bad]).adapter)).toEqual(UNREADABLE);
  });
});

describe('listPullRequests: CI state', () => {
  it.each([
    ['an absent rollup', null],
    ['a rollup with no contexts', rollup([])],
  ])('reads %s as unknown', async (_name, value) => {
    expect(await ciStateOf(value)).toBe('unknown');
  });

  it.each(['SUCCESS', 'NEUTRAL', 'SKIPPED'])('reads a completed %s check run as passed', async (conclusion) => {
    expect(await ciStateOf(rollup([checkRun('COMPLETED', conclusion)]))).toBe('passed');
  });

  it.each(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])(
    'reads a completed %s check run as failed',
    async (conclusion) => {
      expect(await ciStateOf(rollup([checkRun('COMPLETED', conclusion)]))).toBe('failed');
    },
  );

  it.each(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED'])(
    'reads a %s check run without a conclusion as pending',
    async (status) => {
      expect(await ciStateOf(rollup([checkRun(status, null)]))).toBe('pending');
    },
  );

  it.each([
    ['SUCCESS', 'passed'],
    ['FAILURE', 'failed'],
    ['ERROR', 'failed'],
    ['PENDING', 'pending'],
    ['EXPECTED', 'pending'],
  ])('reads a %s status context as %s', async (state, expected) => {
    expect(await ciStateOf(rollup([statusContext(state)]))).toBe(expected);
  });

  const passed = checkRun('COMPLETED', 'SUCCESS');
  const failed = checkRun('COMPLETED', 'FAILURE');
  const pending = checkRun('QUEUED', null);
  const stale = checkRun('COMPLETED', 'STALE');

  it.each([
    ['failed over pending', [pending, failed], 'failed'],
    ['pending over passed', [passed, pending], 'pending'],
    ['STALE alone as unknown', [stale], 'unknown'],
    ['STALE with passed and pending as unknown', [passed, stale, pending], 'unknown'],
    ['STALE with a failure as failed', [stale, failed], 'failed'],
  ])('folds %s', async (_name, nodes, expected) => {
    expect(await ciStateOf(rollup(nodes))).toBe(expected);
  });

  it('reads a context list with more than one page as unknown, never passed', async () => {
    expect(await ciStateOf(rollup([passed], true))).toBe('unknown');
  });

  it.each([
    ['an unknown check run status', checkRun('PAUSED', null)],
    ['an in-flight check run with a conclusion', checkRun('QUEUED', 'SUCCESS')],
    ['a completed check run with a null conclusion', checkRun('COMPLETED', null)],
    ['an unlisted conclusion', checkRun('COMPLETED', 'MYSTERY')],
    ['a non-string status', checkRun(1, null)],
    ['an unknown status context state', statusContext('MYSTERY')],
    ['a non-string status context state', statusContext(null)],
    ['an unknown typename', { __typename: 'Other', state: 'SUCCESS' }],
    ['a check run with an extra key', { ...passed, extra: 1 }],
    ['a status context with an extra key', { ...statusContext('SUCCESS'), extra: 1 }],
    ['a check run missing its conclusion', { __typename: 'CheckRun', status: 'QUEUED' }],
    ['a null context node', null],
    ['an array context node', []],
  ])('is unavailable for %s, also beside a failed check and a further page', async (_name, node) => {
    const { adapter } = forge([pageJson([openNode(1, { statusCheckRollup: rollup([failed, node], true) })])]);
    expect(await read(adapter)).toEqual(UNREADABLE);
  });
});

describe('listPullRequests: unreadable forge output', () => {
  const good = rollup([checkRun('COMPLETED', 'SUCCESS')]);
  const contexts = good.contexts as Node;

  it.each<[string, unknown]>([
    ['an unknown key in a pull request', openNode(1, { extra: true })],
    ['a constructor key in a pull request', openNode(1, { constructor: 'x' })],
    ['a prototype key in a pull request', openNode(1, { prototype: 'x' })],
    ['an unknown key in a rollup', openNode(1, { statusCheckRollup: { ...good, extra: 1 } })],
    ['an unknown key in the contexts', openNode(1, { statusCheckRollup: { contexts: { ...contexts, extra: 1 } } })],
    ['a rollup that is a string', openNode(1, { statusCheckRollup: 'SUCCESS' })],
    ['null contexts', openNode(1, { statusCheckRollup: { contexts: null } })],
    ['array-like context nodes', openNode(1, { statusCheckRollup: rollup({ length: 1, 0: null }) })],
    ['a broken context cursor', openNode(1, { statusCheckRollup: { contexts: { ...contexts, pageInfo: {} } } })],
    ['a null pull request', null],
    ['a number of zero', openNode(0)],
    ['a number over the maximum', openNode(MAX_PULL_REQUEST_NUMBER + 1)],
    ['a short head commit', openNode(1, { headRefOid: 'abc' })],
    ['a secret-shaped head ref', openNode(1, { headRefName: GH_SAMPLE })],
    ['an oversized base ref', openNode(1, { baseRefName: 'b'.repeat(257) })],
    ['a base ref with a control character', openNode(1, { baseRefName: 'main\n' })],
    ['a title with a control character', openNode(1, { title: 'a\u0007b' })],
    ['a null title', openNode(1, { title: null })],
    ['an unknown state', openNode(1, { state: 'DRAFT' })],
    ['an open pull request with a merge time', openNode(1, { mergedAt: isoAt(0) })],
    ['an open pull request with a close time', openNode(1, { closedAt: isoAt(0) })],
    ['a null update time', openNode(1, { updatedAt: null })],
    ['a numeric update time', openNode(1, { updatedAt: 1 })],
  ])('is unavailable for %s, never a shorter list', async (_name, node) => {
    const { adapter } = forge([pageJson([openNode(2), node])]);
    expect(await read(adapter)).toEqual(UNREADABLE);
  });

  it.each([
    ['a merged pull request without a merge time', mergedNode(1, { mergedAt: null })],
    ['a merged pull request with an empty close time', mergedNode(1, { closedAt: '' })],
    ['a closed pull request without a close time', closedNode(1, { closedAt: null })],
    ['a closed pull request with a merge time', closedNode(1, { mergedAt: isoAt(0) })],
    ['an open pull request answered by the closed query', openNode(1)],
  ])('is unavailable for %s', async (_name, node) => {
    expect(await read(forge(undefined, [pageJson([node])]).adapter)).toEqual(UNREADABLE);
  });

  it('is unavailable for a merged pull request answered by the open query', async () => {
    expect(await read(forge([pageJson([mergedNode(1)])]).adapter)).toEqual(UNREADABLE);
  });

  it.each(Object.keys(openNode(1)))('is unavailable for a pull request missing %s', async (key) => {
    const node = openNode(1);
    delete node[key];
    expect(await read(forge([pageJson([node])]).adapter)).toEqual(UNREADABLE);
  });

  it('refuses an own __proto__ key in a pull request', async () => {
    const text = pageJson([openNode(1)]).replace('"number":1', '"__proto__":{},"number":1');
    expect(await read(forge([text]).adapter)).toEqual(UNREADABLE);
  });

  it.each([
    ['empty output', ''],
    ['text that is not JSON', 'nope'],
    ['graphql errors', JSON.stringify({ errors: [{ message: 'x' }] })],
    ['a null repository', JSON.stringify({ data: { repository: null } })],
    ['array-like pull request nodes', pageJson({ length: 1e9 })],
    ['a reserved key beside the connection', '{"data":{"repository":{"constructor":1,"pullRequests":{}}}}'],
  ])('is unavailable for %s', async (_name, text) => {
    expect(await read(forge([text]).adapter)).toEqual(UNREADABLE);
  });

  it('ignores an extra key in the outer layers of a page', () => {
    const pageInfo = { hasNextPage: false, endCursor: null, extra: 1 };
    const text = JSON.stringify({ extra: 1, data: { extra: 1, repository: { extra: 1, pullRequests: { extra: 1, pageInfo, nodes: [] } } } });
    expect(parseListPullRequestsPage(text)).toEqual({ kind: 'page', pullRequests: [], maxUpdatedAtMs: null, hasMore: false, endCursor: null });
  });

  it('is unavailable for a number repeated within one query', async () => {
    expect(await read(forge([pageJson([openNode(1)], 'next'), pageJson([openNode(1)])]).adapter)).toEqual(UNREADABLE);
    expect(await read(forge(undefined, [pageJson([mergedNode(1), mergedNode(1)])]).adapter)).toEqual(UNREADABLE);
  });
});

describe('listPullRequests: budgets and transport', () => {
  function openPages(count: number, last: string | null): string[] {
    return Array.from({ length: count }, (_, i) => pageJson([openNode(i + 1)], i + 1 === count ? last : `c${i}`));
  }

  it('lists a read that ends on the last allowed page', async () => {
    const { adapter } = forge(openPages(MAX_LIST_PULL_REQUESTS_PAGES, null));
    expect(await numbers(adapter)).toEqual([1, 2, 3, 4, 5]);
  });

  it('is partial when the open query has more after the page budget', async () => {
    const { adapter, calls } = forge(openPages(MAX_LIST_PULL_REQUESTS_PAGES, 'more'));
    expect(await read(adapter)).toEqual(PARTIAL);
    expect(calls).toHaveLength(MAX_LIST_PULL_REQUESTS_PAGES);
  });

  it('is partial when the closed query has more after the page budget', async () => {
    const pages = Array.from({ length: MAX_LIST_PULL_REQUESTS_PAGES }, (_, i) => pageJson([mergedNode(i + 1)], `c${i}`));
    const { adapter, calls } = forge(undefined, pages);
    expect(await read(adapter)).toEqual(PARTIAL);
    expect(calls).toHaveLength(MAX_LIST_PULL_REQUESTS_PAGES + 1);
  });

  it('is partial when both queries together pass the limit, and lists exactly the limit', async () => {
    const build = () => forge([pageJson([openNode(1)])], [pageJson([mergedNode(2)])]).adapter;
    expect(await read(build(), { mergedSince: SINCE_ISO, limit: 1 })).toEqual(PARTIAL);
    expect(await numbers(build(), { mergedSince: SINCE_ISO, limit: 2 })).toEqual([1, 2]);
  });

  it('caps an absent limit at the port maximum', async () => {
    const pages = (total: number): string[] =>
      Array.from({ length: Math.ceil(total / 100) }, (_, p) => {
        const size = Math.min(100, total - p * 100);
        const nodes = Array.from({ length: size }, (__, i) => openNode(p * 100 + i + 1));
        return pageJson(nodes, p + 1 === Math.ceil(total / 100) ? null : `c${p}`);
      });
    expect(await numbers(forge(pages(MAX_MERGED_PULL_REQUESTS)).adapter)).toHaveLength(MAX_MERGED_PULL_REQUESTS);
    const over = forge(pages(MAX_MERGED_PULL_REQUESTS), [pageJson([mergedNode(9_999)])]);
    expect(await read(over.adapter)).toEqual(PARTIAL);
  });

  it('is unavailable when a later query fails, never the open half alone', async () => {
    let calls = 0;
    const { adapter } = forge([], [], {
      runGh: async (args) => {
        if (isRecentQuery(args)) return ok(pageJson([]));
        calls += 1;
        return calls === 1 ? ok(pageJson([openNode(1)])) : { exitCode: 1, stdout: '', stderr: GH_SAMPLE };
      },
    });
    expect(await read(adapter)).toEqual(unavailable('forge-failed'));
  });

  it('is forge-failed when the runner throws', async () => {
    const { adapter } = forge([], [], {
      runGh: async () => {
        throw new Error('boom');
      },
    });
    expect(await read(adapter)).toEqual(unavailable('forge-failed'));
  });

  it('is too-large for output over one mebibyte, even when it would parse', async () => {
    const text = pageJson([]) + ' '.repeat(1_048_576);
    expect(await read(forge([text]).adapter)).toEqual(unavailable('too-large'));
  });

  it('covers every query with one deadline', async () => {
    let calls = 0;
    const { adapter } = forge([], [], {
      runGh: async () => {
        calls += 1;
        vi.setSystemTime(Date.now() + 1_000);
        return ok(pageJson([]));
      },
    });
    expect(await read(adapter, { mergedSince: SINCE_ISO, timeoutMs: 3_000 })).toEqual(unavailable('timed-out'));
    expect(calls).toBe(3);
    expect(await read(adapter, { mergedSince: SINCE_ISO, timeoutMs: 4_000 })).toEqual({ outcome: 'listed', pullRequests: [] });
  });

  it('is timed-out for a non-positive timeout, without a request', async () => {
    const { adapter, calls, recentCalls } = forge();
    expect(await read(adapter, { mergedSince: SINCE_ISO, timeoutMs: 0 })).toEqual(unavailable('timed-out'));
    expect([...calls, ...recentCalls]).toHaveLength(0);
  });

  it('is forge-not-configured without a runner', async () => {
    const adapter = new ForgeReadAdapter({ owner: 'fleet', repo: 'sample' });
    expect(await read(adapter)).toEqual(unavailable('forge-not-configured'));
  });
});

describe('listPullRequests: the request', () => {
  async function refused(request: unknown, expected: ListPullRequestsResult = INVALID): Promise<void> {
    const { adapter, calls, recentCalls } = forge();
    // Called directly: the helper's default would replace an `undefined` request.
    expect(await adapter.listPullRequests(request as Parameters<typeof adapter.listPullRequests>[0])).toEqual(expected);
    expect([...calls, ...recentCalls]).toHaveLength(0);
  }

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a number', 7],
    ['a string', SINCE_ISO],
    ['an array', [SINCE_ISO]],
    ['an array with a hole', Object.assign(new Array(2), { 1: SINCE_ISO })],
    ['an array-like with an enormous length', { length: 2 ** 40, mergedSince: SINCE_ISO }],
    ['an unknown key', { mergedSince: SINCE_ISO, extra: 1 }],
    ['an own __proto__ key', JSON.parse(`{"mergedSince":"${SINCE_ISO}","__proto__":{}}`)],
    ['a constructor key', { mergedSince: SINCE_ISO, constructor: 1 }],
    ['no mergedSince', {}],
    ['a numeric mergedSince', { mergedSince: SINCE_MS }],
    ['a malformed mergedSince', { mergedSince: '2026-11-01' }],
    ['an impossible mergedSince', { mergedSince: '2026-02-31T00:00:00Z' }],
    ['a future mergedSince', { mergedSince: '2026-12-05T00:01:00.001Z' }],
    ['a zero limit', { mergedSince: SINCE_ISO, limit: 0 }],
    ['a fractional limit', { mergedSince: SINCE_ISO, limit: 1.5 }],
    ['a limit over the maximum', { mergedSince: SINCE_ISO, limit: MAX_MERGED_PULL_REQUESTS + 1 }],
    ['a string timeout', { mergedSince: SINCE_ISO, timeoutMs: '5' }],
    ['a NaN timeout', { mergedSince: SINCE_ISO, timeoutMs: Number.NaN }],
    ['an infinite timeout', { mergedSince: SINCE_ISO, timeoutMs: Number.POSITIVE_INFINITY }],
    ['a negative infinite timeout', { mergedSince: SINCE_ISO, timeoutMs: Number.NEGATIVE_INFINITY }],
    ['a null repository', { mergedSince: SINCE_ISO, repository: null }],
    ['a repository with an extra key', { mergedSince: SINCE_ISO, repository: { owner: 'a', repo: 'b', extra: 1 } }],
    ['a non-iterable record as mergedSince', { mergedSince: {} }],
  ])('is invalid-request for %s, without a request', async (_name, request) => {
    await refused(request);
  });

  it('is invalid-repository for a repository name the forge cannot carry', async () => {
    await refused({ mergedSince: SINCE_ISO, repository: { owner: 'a/b', repo: 'c' } }, unavailable('invalid-repository'));
  });

  it('runs no trap of a Proxy request or a Proxy repository', async () => {
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get: () => void (traps += 1),
      ownKeys: () => ((traps += 1), []),
      getPrototypeOf: () => ((traps += 1), Object.prototype),
      getOwnPropertyDescriptor: () => void (traps += 1),
    };
    await refused(new Proxy({ mergedSince: SINCE_ISO }, handler));
    await refused({ mergedSince: SINCE_ISO, repository: new Proxy({ owner: 'a', repo: 'b' }, handler) });
    expect(traps).toBe(0);
  });

  it('does not run a getter', async () => {
    let runs = 0;
    const getter = {
      enumerable: true,
      get: () => {
        runs += 1;
        return SINCE_ISO;
      },
    };
    await refused(Object.defineProperty({}, 'mergedSince', getter));
    await refused({ mergedSince: SINCE_ISO, repository: Object.defineProperty({ repo: 'b' }, 'owner', getter) });
    expect(runs).toBe(0);
  });
});
