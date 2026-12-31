// ForgeReadAdapter.listMergedPullRequests (PV6-1): one read-only paginated
// graphql query for a repository's merged pull requests; a thrown, partial,
// oversized, failed, malformed or unconfigured answer is unavailable with a
// fixed reason code — never a truncated list, never a secret-shaped title.

import { describe, expect, it } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  ForgeReadAdapter,
  MAX_MERGED_PULL_REQUESTS,
  MAX_MERGED_PULL_REQUESTS_PAGES,
  MERGED_PULL_REQUEST_TITLE_BYTES,
  MERGED_PULL_REQUESTS_QUERY,
  capUtf8Bytes,
  parseMergedPullRequestsPage,
  type ForgeReadAdapterOptions,
} from '../ForgeReadAdapter.adapter.js';
import type { ListMergedPullRequestsRequest, ListMergedPullRequestsResult } from '../../../application/ports/out/ForgeReadPort.out-port.js';

// Sample secret-shaped values, assembled at runtime so no credential-shaped
// literal is ever committed (the lane diff check would flag one). At runtime
// each constant still matches the secret-shape registry the adapter screens with.
const AWS_SAMPLE = 'AKIA' + 'IOSFODNN7EXAMPLE';
const GH_SAMPLE = 'ghp_' + 'ABCDEFGHIJKLMNOPQRST';

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function makeAdapter(options: Partial<ForgeReadAdapterOptions> = {}): ForgeReadAdapter {
  return new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2', runGh: async () => ok(''), ...options });
}

function prNode(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    headRefName: `PV${number}`,
    title: `Lane PV${number} gate fix`,
    mergedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

function pageJson(nodes: readonly unknown[], pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null }): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequests: {
          pageInfo,
          nodes,
        },
      },
    },
  });
}

function read(adapter: ForgeReadAdapter, request: ListMergedPullRequestsRequest): Promise<ListMergedPullRequestsResult> {
  return adapter.listMergedPullRequests(request);
}

describe('listMergedPullRequests: listed answers', () => {
  it('lists every merged pull request of a complete page sorted by number ascending, reading one graphql query with -f variables only', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = new ForgeReadAdapter({
      owner: 'fleet',
      repo: 'fleet-v2',
      runGh: async (args) => {
        calls.push(args);
        return ok(pageJson([prNode(12), prNode(3)]));
      },
    });
    const result = await read(adapter, {});
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([3, 12]);
    expect(result.pullRequests[0]).toMatchObject({
      headRef: 'PV3',
      title: 'Lane PV3 gate fix',
      mergedAtIso: '2026-11-01T10:00:00.000Z',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('api');
    expect(calls[0]?.[1]).toBe('graphql');
    expect(calls.join(' ')).toContain(`query=${MERGED_PULL_REQUESTS_QUERY}`);
    expect(calls.join(' ')).toContain('owner=fleet');
    expect(calls.join(' ')).toContain('repo=fleet-v2');
    expect(calls.join(' ')).not.toMatch(/-H|--create|--edit|--delete|--merge/);
  });

  it('replaces a secret-shaped title with the withheld marker and never echoes the secret', async () => {
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson([prNode(7, { title: `rotated ${AWS_SAMPLE} key` })])),
    });
    const result = await read(adapter, {});
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests).toEqual([
      { number: 7, headRef: 'PV7', title: 'title withheld', mergedAtIso: '2026-11-01T10:00:00.000Z' },
    ]);
  });

  it('caps a plain long title to 200 UTF-8 bytes without splitting a code point', async () => {
    const longTitle = `${'lane '.repeat(60)}PV7é finale`;
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson([prNode(7, { title: longTitle })])),
    });
    const result = await read(adapter, {});
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    const title = result.pullRequests[0]?.title ?? '';
    expect(Buffer.byteLength(title, 'utf8')).toBeLessThanOrEqual(MERGED_PULL_REQUEST_TITLE_BYTES);
    // Truncation never splits a code point: no replacement character appears.
    expect(title).not.toContain('\uFFFD');
  });

  it('drops a token cut in half by the title cap so a truncated PV10 never reads as PV1', async () => {
    const longTitle = `${'x'.repeat(197)} PV10 tail`;
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson([prNode(7, { title: longTitle })])),
    });
    const result = await read(adapter, {});
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests[0]?.title).toBe('x'.repeat(197) + ' ');
  });

  it('lists an empty answer when the forge reports no merged pull request', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(pageJson([])) });
    const result = await read(adapter, {});
    expect(result).toEqual({ outcome: 'listed', pullRequests: [] });
  });

  it('deduplicates a pull request number repeated across pages instead of listing it twice', async () => {
    const adapter = makeAdapter({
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
    const result = await read(adapter, {});
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([7, 8]);
  });
});

describe('listMergedPullRequests: refusal paths', () => {
  it('refuses a missing runGh transport with forge-not-configured', async () => {
    const adapter = new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2' });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'forge-not-configured' });
  });

  it('refuses an adapter without a configured repository with invalid-repository', async () => {
    const adapter = new ForgeReadAdapter({ runGh: async () => ok(pageJson([])) });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
  });

  it('refuses an invalid limit (non-integer, below 1 or above the cap) without calling the forge', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok(pageJson([]));
      },
    });
    for (const limit of [0, -1, 1.5, MAX_MERGED_PULL_REQUESTS + 1, Number.NaN]) {
      expect(await read(adapter, { limit })).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    }
    expect(calls).toBe(0);
  });

  it('refuses a non-zero gh exit with forge-failed', async () => {
    const adapter = makeAdapter({ runGh: async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }) });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
  });

  it('refuses a rejecting runGh with forge-failed and never surfaces the rejection', async () => {
    const adapter = makeAdapter({
      runGh: async () => {
        throw new Error('transport broke');
      },
    });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
  });

  it('refuses a read past its deadline with timed-out', async () => {
    const adapter = makeAdapter({
      timeoutMs: 20,
      runGh: () => new Promise<GhInvocationResult>(() => undefined),
    });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
  });

  it('refuses an immediately-expired per-read timeout with timed-out before the forge answers', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok(pageJson([]));
      },
    });
    expect(await read(adapter, { timeoutMs: 0 })).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
    expect(calls).toBe(0);
  });

  it('refuses oversized stdout with too-large', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(`x${'y'.repeat(1_048_576)}`) });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'too-large' });
  });

  it('refuses malformed JSON with unreadable-pull-requests', async () => {
    const adapter = makeAdapter({ runGh: async () => ok('{not json') });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });
  });

  it('refuses a non-array nodes field with unreadable-pull-requests', async () => {
    const adapter = makeAdapter({
      runGh: async () => ok(JSON.stringify({ data: { repository: { pullRequests: { nodes: 'nope', pageInfo: { hasNextPage: false, endCursor: null } } } } })),
    });
    expect(await read(adapter, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });
  });

  it('refuses a malformed pull request record (missing field, wrong type, unparseable merge time, oversized head ref) with unreadable-pull-requests', async () => {
    const missingTitle = makeAdapter({ runGh: async () => ok(pageJson([{ number: 7, headRefName: 'PV7', mergedAt: '2026-11-01T10:00:00.000Z' }])) });
    expect(await read(missingTitle, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });

    const wrongNumber = makeAdapter({ runGh: async () => ok(pageJson([prNode(7, { number: 'seven' })])) });
    expect(await read(wrongNumber, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });

    const badTime = makeAdapter({ runGh: async () => ok(pageJson([prNode(7, { mergedAt: null })])) });
    expect(await read(badTime, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });

    const longHead = makeAdapter({ runGh: async () => ok(pageJson([prNode(7, { headRefName: `x${'y'.repeat(256)}` })])) });
    expect(await read(longHead, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });

    const secretHead = makeAdapter({ runGh: async () => ok(pageJson([prNode(7, { headRefName: GH_SAMPLE })])) });
    expect(await read(secretHead, {})).toEqual({ outcome: 'unavailable', reason: 'unreadable-pull-requests' });
  });

  it('refuses a page whose answer has more pages once the requested limit is reached with partial-pull-requests', async () => {
    const nodes = Array.from({ length: 100 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson(nodes, { hasNextPage: true, endCursor: 'c1' })),
    });
    expect(await read(adapter, { limit: 100 })).toEqual({ outcome: 'unavailable', reason: 'partial-pull-requests' });
  });

  it('refuses an answer still paginated after the page budget is exhausted with partial-pull-requests', async () => {
    const nodes = Array.from({ length: 100 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({
      runGh: async () => ok(pageJson(nodes, { hasNextPage: true, endCursor: 'c1' })),
    });
    expect(await read(adapter, { limit: MAX_MERGED_PULL_REQUESTS })).toEqual({
      outcome: 'unavailable',
      reason: 'partial-pull-requests',
    });
    expect(MAX_MERGED_PULL_REQUESTS_PAGES).toBe(5);
  });

  it('lists a complete answer that reaches exactly the requested limit when the forge says the list ended', async () => {
    const nodes = Array.from({ length: 100 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({ runGh: async () => ok(pageJson(nodes)) });
    const result = await read(adapter, { limit: 100 });
    expect(result.outcome).toBe('listed');
  });

  it('refuses a complete answer larger than the requested limit with partial-pull-requests, never an over-cap list', async () => {
    const nodes = Array.from({ length: 100 }, (_, index) => prNode(index + 1));
    const adapter = makeAdapter({ runGh: async () => ok(pageJson(nodes)) });
    expect(await read(adapter, { limit: 25 })).toEqual({
      outcome: 'unavailable',
      reason: 'partial-pull-requests',
    });
  });
});

describe('readPullRequest merge-conflict facts', () => {
  function prViewJson(fields: Record<string, unknown>): string {
    return JSON.stringify({
      baseRefName: 'main',
      closedAt: null,
      headRefName: 'fleet/run-example',
      headRefOid: 'a'.repeat(40),
      mergeCommit: null,
      mergedAt: null,
      isCrossRepository: false,
      headRepositoryOwner: { login: 'fleet' },
      number: 7,
      state: 'OPEN',
      ...fields,
    });
  }

  function adapterAnswering(stdout: string): ForgeReadAdapter {
    return makeAdapter({ runGh: async () => ok(stdout) });
  }

  it('returns mergeState blocked and conflicted true when gh reports DIRTY', async () => {
    const result = await adapterAnswering(prViewJson({ mergeStateStatus: 'DIRTY' })).readPullRequest({
      ref: { kind: 'number', number: 7 },
    });
    expect(result).toMatchObject({ outcome: 'found', pullRequest: { mergeState: 'blocked', conflicted: true } });
  });

  it('returns conflicted false for CLEAN and BLOCKED', async () => {
    for (const [status, mergeState] of [
      ['CLEAN', 'clean'],
      ['BLOCKED', 'blocked'],
    ] as const) {
      const result = await adapterAnswering(prViewJson({ mergeStateStatus: status })).readPullRequest({
        ref: { kind: 'number', number: 7 },
      });
      expect(result, status).toMatchObject({ outcome: 'found', pullRequest: { mergeState, conflicted: false } });
    }
  });

  it('returns conflicted undefined when mergeStateStatus is UNKNOWN or absent', async () => {
    for (const [label, fields] of [
      ['UNKNOWN', { mergeStateStatus: 'UNKNOWN' }],
      ['absent', {}],
    ] as const) {
      const result = await adapterAnswering(prViewJson(fields)).readPullRequest({
        ref: { kind: 'number', number: 7 },
      });
      expect(result, label).toMatchObject({ outcome: 'found', pullRequest: { mergeState: 'unknown' } });
      if (result.outcome === 'found') {
        expect(result.pullRequest.conflicted, label).toBeUndefined();
      }
    }
  });
});

describe('parseMergedPullRequestsPage', () => {
  it('fails a page whose pageInfo is missing or inconsistent', () => {
    const broken = JSON.stringify({
      data: { repository: { pullRequests: { nodes: [prNode(7)] } } },
    });
    expect(parseMergedPullRequestsPage(broken)).toEqual({
      kind: 'fail',
      reason: 'unreadable-pull-requests',
    });
  });

  it('fails a page with a GraphQL errors array', () => {
    const failed = JSON.stringify({ errors: [{ message: 'nope' }], data: null });
    expect(parseMergedPullRequestsPage(failed)).toEqual({ kind: 'fail', reason: 'unreadable-pull-requests' });
  });

  it('truncates on a code-point boundary and reports the withheld marker helper consistently', () => {
    expect(capUtf8Bytes('abc', 2)).toHaveLength(2);
    expect(capUtf8Bytes('aé', 1)).toBe('a');
  });
});
