// ForgeReadAdapter's read-only open-pull-request review facts and diff.
// A partial list or diff is unavailable with a fixed code; forge text never
// appears in a refusal, and a secret-shaped diff is never returned.

import { describe, expect, it } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  ForgeReadAdapter,
  MAX_OPEN_PULL_REQUEST_REVIEW_FACTS,
  MAX_PULL_REQUEST_DIFF_BYTES,
  MAX_REVIEW_FACT_PAGE_ITEMS,
  OPEN_PULL_REQUEST_REVIEW_FACTS_JQ,
  parseOpenPullRequestReviewFacts,
  type ForgeReadAdapterOptions,
} from '../ForgeReadAdapter.adapter.js';

const HEAD = '3dd5d90509461e3d2154b52da28671aeffa84130';
const OTHER_HEAD = '8e136fe0e0cc916b9d3485eaafe653e3143d9d63';
const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function makeAdapter(options: Partial<ForgeReadAdapterOptions> = {}): ForgeReadAdapter {
  return new ForgeReadAdapter({
    owner: 'fleet',
    repo: 'fleet-v2',
    runGh: async () => ok('[]'),
    ...options,
  });
}

function reviewFact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    headRefOid: HEAD,
    baseRefName: 'main',
    labels: [{ name: 'ready' }, { name: 'tier:2' }],
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'StatusContext', context: 'legacy', state: 'FAILURE' },
    ],
    isDraft: false,
    isCrossRepository: false,
    ...overrides,
  };
}

describe('ForgeReadAdapter review facts and diff', () => {
  it('lists head sha, labels and check conclusions', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(
          JSON.stringify([
            reviewFact(),
            reviewFact({
              number: 43,
              headRefOid: OTHER_HEAD,
              isCrossRepository: true,
            }),
          ]),
        );
      },
    });

    const result = await adapter.listOpenPullRequestReviewFacts({});

    expect(result).toEqual({
      outcome: 'listed',
      pullRequests: [
        {
          number: 42,
          headSha: HEAD,
          baseRef: 'main',
          labelNames: ['ready', 'tier:2'],
          checks: [
            { name: 'build', conclusion: 'success' },
            { name: 'legacy', conclusion: 'failure' },
          ],
          draft: false,
        },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining(['pr', 'list', '--repo', 'fleet/fleet-v2', '--state', 'open', '--limit', '1000']),
    );
    const jsonIndex = calls[0]?.indexOf('--json') ?? -1;
    expect(calls[0]?.[jsonIndex + 1]).toContain('headRefOid');
    expect(calls[0]?.[jsonIndex + 1]).toContain('statusCheckRollup');
    expect(calls[0]).toContain('--jq');
    expect(calls[0]?.join(' ')).not.toMatch(/-X|--method|--input|--create|--edit|--delete|--merge/);
  });

  it('keeps an unreadable check rollup visible to the parser', () => {
    expect(OPEN_PULL_REQUEST_REVIEW_FACTS_JQ).not.toContain('.statusCheckRollup[]?');
    expect(OPEN_PULL_REQUEST_REVIEW_FACTS_JQ).toContain('has("statusCheckRollup")');
    expect(OPEN_PULL_REQUEST_REVIEW_FACTS_JQ).toContain('if type == "array"');

    const missing = reviewFact();
    delete missing.statusCheckRollup;
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([missing]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(
      parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ statusCheckRollup: { malformed: true } })])),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
  });

  it('answers unavailable instead of a shorter list', async () => {
    const malformed = makeAdapter({
      runGh: async () => ok(JSON.stringify([reviewFact(), reviewFact({ number: 43, headRefOid: 'short' })])),
    });
    expect(await malformed.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    const failed = makeAdapter({
      runGh: async () => ({ exitCode: 1, stdout: JSON.stringify([reviewFact()]), stderr: `denied ${SECRET}` }),
    });
    const failedResult = await failed.listOpenPullRequestReviewFacts({});
    expect(failedResult).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
    expect(JSON.stringify(failedResult)).not.toContain(SECRET);
  });

  it('answers unavailable at the forge page limit', async () => {
    const facts = Array.from({ length: MAX_OPEN_PULL_REQUEST_REVIEW_FACTS }, (_, index) =>
      reviewFact({ number: index + 1 }),
    );
    const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify(facts)) });

    expect(await adapter.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'page-limit',
    });
  });

  it('refuses a diff over the cap', async () => {
    expect(MAX_PULL_REQUEST_DIFF_BYTES).toBe(120_000);
    const adapter = makeAdapter({ runGh: async () => ok('x'.repeat(MAX_PULL_REQUEST_DIFF_BYTES + 1)) });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'too-large',
    });
  });

  it('refuses a secret shaped diff', async () => {
    const diff = `diff --git a/config.ts b/config.ts\n+token=${SECRET}\n`;
    const adapter = makeAdapter({ runGh: async () => ok(diff) });

    const result = await adapter.readPullRequestDiff({ pullRequestNumber: 42 });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'secret-shape' });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('reads a bounded unified diff', async () => {
    const diff = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n';
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(diff);
      },
    });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({ outcome: 'found', diff });
    expect(calls[0]).toEqual(
      expect.arrayContaining(['api', '-H', 'Accept: application/vnd.github.v3.diff', 'repos/fleet/fleet-v2/pulls/42']),
    );
  });

  it('refuses an invalid number or repository before any call', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok('');
      },
    });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 0 })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(
      await adapter.readPullRequestDiff({
        pullRequestNumber: 42,
        repository: { owner: 'bad owner', repo: 'fleet-v2' },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(
      await adapter.listOpenPullRequestReviewFacts({
        repository: { owner: 'fleet', repo: 'bad repo' },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(calls).toBe(0);
  });

  it('reads an in-flight check as pending and an unknown completed check as other', async () => {
    const adapter = makeAdapter({
      runGh: async () =>
        ok(
          JSON.stringify([
            reviewFact({
              statusCheckRollup: [
                { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '' },
              ],
            }),
          ]),
        ),
    });

    const result = await adapter.listOpenPullRequestReviewFacts({});
    expect(result).toEqual({
      outcome: 'listed',
      pullRequests: [
        {
          number: 42,
          headSha: HEAD,
          baseRef: 'main',
          labelNames: ['ready', 'tier:2'],
          checks: [{ name: 'build', conclusion: 'pending' }],
          draft: false,
        },
      ],
    });

    const unknown = makeAdapter({
      runGh: async () =>
        ok(
          JSON.stringify([
            reviewFact({
              statusCheckRollup: [
                { __typename: 'CheckRun', name: 'new-check', status: 'COMPLETED', conclusion: 'NEW_CONCLUSION' },
              ],
            }),
          ]),
        ),
    });
    const unknownResult = await unknown.listOpenPullRequestReviewFacts({});
    expect(unknownResult.outcome === 'listed' && unknownResult.pullRequests[0]?.checks[0]?.conclusion).toBe('other');
  });

  it('answers unavailable when a nested forge list reaches its page limit', async () => {
    const labels = Array.from({ length: MAX_REVIEW_FACT_PAGE_ITEMS }, (_, index) => ({ name: `label-${index}` }));
    const labelLimited = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact({ labels })])) });
    expect(await labelLimited.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'page-limit',
    });

    const checks = Array.from({ length: MAX_REVIEW_FACT_PAGE_ITEMS }, (_, index) => ({
      __typename: 'CheckRun',
      name: `check-${index}`,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    }));
    const checkLimited = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact({ statusCheckRollup: checks })])) });
    expect(await checkLimited.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'page-limit',
    });
  });

  it('refuses a timeout before calling the forge and bounds a live read', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok('[]');
      },
    });

    expect(await adapter.listOpenPullRequestReviewFacts({ timeoutMs: 0 })).toEqual({
      outcome: 'unavailable',
      reason: 'timed-out',
    });
    expect(calls).toBe(0);

    const live = makeAdapter({
      timeoutMs: 10,
      runGh: () => new Promise<GhInvocationResult>(() => undefined),
    });
    expect(await live.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'timed-out',
    });
  });

  it('refuses a hostile request without calling the forge', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok('');
      },
    });

    const proxy = new Proxy({ pullRequestNumber: 42 }, {});
    expect(await adapter.readPullRequestDiff(proxy)).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(
      await adapter.readPullRequestDiff({ pullRequestNumber: 42, unexpected: true } as never),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    expect(calls).toBe(0);
  });

  it('accepts a complete rename or mode-only diff section', async () => {
    const rename =
      'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n';
    const renameAdapter = makeAdapter({ runGh: async () => ok(rename) });
    expect(await renameAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: rename,
    });

    const mode = 'diff --git a/file.ts b/file.ts\nold mode 100644\nnew mode 100755\n';
    const modeAdapter = makeAdapter({ runGh: async () => ok(mode) });
    expect(await modeAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: mode,
    });
  });

  it('accepts quoted paths and a complete binary marker but refuses cut metadata', async () => {
    const quoted =
      'diff --git "a/file with space.ts" "b/file with space.ts"\n@@ -1 +1 @@\n-old\n+new\n';
    const quotedAdapter = makeAdapter({ runGh: async () => ok(quoted) });
    expect(await quotedAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: quoted,
    });

    const binary = 'diff --git a/image.bin b/image.bin\nBinary files a/image.bin and b/image.bin differ\n';
    const binaryAdapter = makeAdapter({ runGh: async () => ok(binary) });
    expect(await binaryAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: binary,
    });

    for (const cut of [
      'diff --git a/file.ts b/file.ts\nold mode 100644\n',
      'diff --git a/old.ts b/new.ts\nrename from old.ts\n',
      'diff --git a/image.bin b/image.bin\nBinary files \n',
    ]) {
      const cutAdapter = makeAdapter({ runGh: async () => ok(cut) });
      expect(await cutAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-diff',
      });
    }
  });

  it('accepts complete empty-file sections but refuses malformed paired metadata', async () => {
    const emptyAdded =
      'diff --git a/empty.ts b/empty.ts\nnew file mode 100644\nindex 0000000..e69de29\n';
    const addedAdapter = makeAdapter({ runGh: async () => ok(emptyAdded) });
    expect(await addedAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: emptyAdded,
    });

    const emptyDeleted =
      'diff --git a/empty.ts b/empty.ts\ndeleted file mode 100644\nindex e69de29..0000000\n';
    const deletedAdapter = makeAdapter({ runGh: async () => ok(emptyDeleted) });
    expect(await deletedAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      diff: emptyDeleted,
    });

    for (const malformed of [
      'diff --git a/file.ts b/file.ts\nold mode nope\nnew mode nope\n',
      'diff --git a/old.ts b/new.ts\nrename from \nrename to new.ts\n',
      'diff --git a/file.ts b/file.ts\nindex nope\n',
      'diff --git a/file.ts b/file.ts\n--- \n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n',
      'diff --git a/file.ts b/file.ts\nsimilarity index nope\nrename from file.ts\nrename to file.ts\n',
    ]) {
      const malformedAdapter = makeAdapter({ runGh: async () => ok(malformed) });
      expect(await malformedAdapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-diff',
      });
    }
  });

  it('refuses a non-diff payload and accepts a diff at the exact cap', async () => {
    const notDiff = makeAdapter({ runGh: async () => ok('not a unified diff') });
    expect(await notDiff.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-diff',
    });

    const cut = makeAdapter({
      runGh: async () => ok('diff --git a/file.ts b/file.ts\n@@ -1 +1 @@\n-old\n'),
    });
    expect(await cut.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-diff',
    });

    const header = 'diff --git a/file.ts b/file.ts\n@@ -1 +1 @@\n';
    const diff = header + ' ' + 'x'.repeat(MAX_PULL_REQUEST_DIFF_BYTES - header.length - 2) + '\n';
    expect(Buffer.byteLength(diff, 'utf8')).toBe(MAX_PULL_REQUEST_DIFF_BYTES);
    const exact = makeAdapter({ runGh: async () => ok(diff) });
    expect(await exact.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({ outcome: 'found', diff });
  });

  it('refuses duplicate pull-request numbers and secret-shaped list text', async () => {
    const duplicate = makeAdapter({
      runGh: async () => ok(JSON.stringify([reviewFact(), reviewFact()])),
    });
    expect(await duplicate.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    const secretLabel = makeAdapter({
      runGh: async () => ok(JSON.stringify([reviewFact({ labels: [{ name: SECRET }] })])),
    });
    const result = await secretLabel.listOpenPullRequestReviewFacts({});
    expect(result).toEqual({ outcome: 'unavailable', reason: 'unreadable-review-facts' });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});
