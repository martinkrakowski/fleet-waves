// ForgeReadAdapter's read-only open-pull-request review facts and unified diff.
// A partial list or diff is unavailable with a fixed code; forge text never
// appears in a refusal, and a secret-shaped diff is never returned.

import { describe, expect, it } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  ForgeReadAdapter,
  MAX_OPEN_PULL_REQUEST_REVIEW_FACTS,
  MAX_PULL_REQUEST_DIFF_BYTES,
  MAX_REVIEW_FACT_PAGE_ITEMS,
  parseOpenPullRequestReviewFacts,
  type ForgeReadAdapterOptions,
} from '../ForgeReadAdapter.adapter.js';

const HEAD = '3dd5d90509461e3d2154b52da28671aeffa84130';
const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
/** The three header lines of one well-formed file section. */
const DIFF_HEAD = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n';
const NO_NEWLINE = '\\ No newline at end of file';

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

const LISTED_FACT = {
  number: 42,
  headSha: HEAD,
  baseRef: 'main',
  labelNames: ['ready', 'tier:2'],
  checks: [
    { name: 'build', conclusion: 'success' },
    { name: 'legacy', conclusion: 'failure' },
  ],
  draft: false,
};

describe('ForgeReadAdapter review facts and diff', () => {
  it('lists head sha, labels and check conclusions', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(JSON.stringify([reviewFact()]));
      },
    });

    expect(await adapter.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'listed',
      pullRequests: [LISTED_FACT],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining(['pr', 'list', '--repo', 'fleet/fleet-v2', '--state', 'open', '--limit', '1000']),
    );
    const jsonIndex = calls[0]?.indexOf('--json') ?? -1;
    expect(calls[0]?.[jsonIndex + 1]).toContain('headRefOid');
    expect(calls[0]?.[jsonIndex + 1]).toContain('statusCheckRollup');
    // The answer is judged here, so the forge's filter never projects it: a
    // projection would drop a node's reserved keys before the validation
    // could refuse them.
    expect(calls[0]).not.toContain('--jq');
    expect(calls[0]?.join(' ')).not.toMatch(/-X|--method|--input|--create|--edit|--delete|--merge/);
  });

  it('leaves out a pull request whose head is in another repository', async () => {
    // Only isCrossRepository is read from a fork: nothing else in it is judged.
    const fork = { isCrossRepository: true, number: 'not a number', labels: 'not a list' };
    const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact(), fork])) });

    expect(await adapter.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'listed',
      pullRequests: [LISTED_FACT],
    });
  });

  it('leaves out a cross-repository pull request that carries a reserved key', async () => {
    const listed = JSON.stringify(reviewFact());
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const fork = `{"isCrossRepository":true,"${key}":{}}`;
      const adapter = makeAdapter({ runGh: async () => ok(`[${fork},${listed}]`) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ key, result }).toEqual({ key, result: { outcome: 'listed', pullRequests: [LISTED_FACT] } });
    }
  });

  it('refuses the whole list for a reserved key unless isCrossRepository itself is true', async () => {
    const fields = JSON.stringify(reviewFact({ isCrossRepository: undefined })).slice(1, -1);
    const nodes: [string, string][] = [
      ['false', `{${fields},"isCrossRepository":false,"constructor":{}}`],
      ['missing', `{${fields},"constructor":{}}`],
      ['the text true', `{${fields},"isCrossRepository":"true","constructor":{}}`],
      ['true only under __proto__', `{${fields},"__proto__":{"isCrossRepository":true}}`],
    ];
    for (const [label, node] of nodes) {
      const adapter = makeAdapter({ runGh: async () => ok(`[{"isCrossRepository":true},${node}]`) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-review-facts' },
      });
    }
  });

  it('answers unavailable instead of a shorter list', async () => {
    const malformed = makeAdapter({
      runGh: async () => ok(JSON.stringify([reviewFact(), reviewFact({ number: 43, headRefOid: 'short' })])),
    });
    expect(await malformed.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    const notJson = makeAdapter({ runGh: async () => ok('not json') });
    expect(await notJson.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    const notArray = makeAdapter({ runGh: async () => ok(JSON.stringify({ pullRequests: [] })) });
    expect(await notArray.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    const oversized = makeAdapter({ runGh: async () => ok('x'.repeat(1_048_577)) });
    expect(await oversized.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'too-large',
    });

    const failed = makeAdapter({
      runGh: async () => ({ exitCode: 1, stdout: JSON.stringify([reviewFact()]), stderr: `denied ${SECRET}` }),
    });
    const failedResult = await failed.listOpenPullRequestReviewFacts({});
    expect(failedResult).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
    expect(JSON.stringify(failedResult)).not.toContain(SECRET);
  });

  it('answers unavailable at 1000 pull requests, 100 labels or 100 checks', async () => {
    const facts = Array.from({ length: MAX_OPEN_PULL_REQUEST_REVIEW_FACTS }, (_, index) =>
      reviewFact({ number: index + 1 }),
    );
    const listLimited = makeAdapter({ runGh: async () => ok(JSON.stringify(facts)) });
    expect(await listLimited.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'page-limit',
    });

    // The bound is counted before a fork is left out: 999 same-repository
    // pull requests plus one fork are still 1000 entries in the answer.
    const withFork = [...facts.slice(1), { isCrossRepository: true }];
    const forkLimited = makeAdapter({ runGh: async () => ok(JSON.stringify(withFork)) });
    expect(await forkLimited.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'page-limit',
    });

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

  it('refuses the whole list for an unsafe label name, check name or base branch', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['label with a control character', { labels: [{ name: 'bad\u0007name' }] }],
      ['label with a format character', { labels: [{ name: 'bad\u200Bname' }] }],
      ['label with a lone surrogate', { labels: [{ name: 'bad\uD800name' }] }],
      ['label longer than 256 units', { labels: [{ name: 'l'.repeat(257) }] }],
      ['secret-shaped label', { labels: [{ name: SECRET }] }],
      [
        'check name with a line separator',
        {
          statusCheckRollup: [
            { __typename: 'CheckRun', name: 'bad\u2028name', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        },
      ],
      ['base branch with a control character', { baseRefName: 'main\u0000' }],
      ['base branch longer than 256 units', { baseRefName: 'b'.repeat(257) }],
    ];
    for (const [label, overrides] of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact(overrides)])) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-review-facts' },
      });
    }

    // The bound is inclusive: a 256-unit name is accepted.
    const accepted = makeAdapter({
      runGh: async () => ok(JSON.stringify([reviewFact({ labels: [{ name: 'l'.repeat(256) }] })])),
    });
    expect((await accepted.listOpenPullRequestReviewFacts({})).outcome).toBe('listed');
  });

  it('maps a running check to pending and an unknown conclusion to other', async () => {
    const adapter = makeAdapter({
      runGh: async () =>
        ok(
          JSON.stringify([
            reviewFact({
              statusCheckRollup: [
                { __typename: 'CheckRun', name: 'running', status: 'IN_PROGRESS', conclusion: '' },
                { __typename: 'CheckRun', name: 'unknown', status: 'COMPLETED', conclusion: 'NEW_CONCLUSION' },
              ],
            }),
          ]),
        ),
    });

    expect(await adapter.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'listed',
      pullRequests: [
        {
          ...LISTED_FACT,
          checks: [
            { name: 'running', conclusion: 'pending' },
            { name: 'unknown', conclusion: 'other' },
          ],
        },
      ],
    });
  });

  it('maps every listed check conclusion and status state', async () => {
    const completed: [unknown, string][] = [
      ['SUCCESS', 'success'],
      ['FAILURE', 'failure'],
      ['STARTUP_FAILURE', 'failure'],
      ['CANCELLED', 'cancelled'],
      ['SKIPPED', 'skipped'],
      ['TIMED_OUT', 'timed-out'],
      ['ACTION_REQUIRED', 'action-required'],
      ['NEUTRAL', 'neutral'],
      ['STALE', 'stale'],
      ['SOMETHING_NEW', 'other'],
      ['', 'other'],
      [null, 'other'],
    ];
    const runningStatuses = ['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED'];
    const contexts: [string, string][] = [
      ['SUCCESS', 'success'],
      ['FAILURE', 'failure'],
      ['ERROR', 'failure'],
      ['PENDING', 'pending'],
      ['EXPECTED', 'pending'],
      ['ODD', 'other'],
    ];
    const rollup: Record<string, unknown>[] = completed.map(([conclusion], index) => ({
      __typename: 'CheckRun',
      name: `completed-${index}`,
      status: 'COMPLETED',
      conclusion,
    }));
    for (const status of runningStatuses) {
      rollup.push({ __typename: 'CheckRun', name: `null-${status}`, status, conclusion: null });
      rollup.push({ __typename: 'CheckRun', name: `empty-${status}`, status, conclusion: '' });
    }
    for (const [state] of contexts) {
      rollup.push({ __typename: 'StatusContext', context: `context-${state}`, state });
    }
    const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact({ statusCheckRollup: rollup })])) });

    const result = await adapter.listOpenPullRequestReviewFacts({});
    if (result.outcome !== 'listed') {
      throw new Error(`expected a listed answer, got ${result.outcome}`);
    }
    expect(result.pullRequests[0]?.checks).toEqual([
      ...completed.map(([, conclusion], index) => ({ name: `completed-${index}`, conclusion })),
      ...runningStatuses.flatMap((status) => [
        { name: `null-${status}`, conclusion: 'pending' },
        { name: `empty-${status}`, conclusion: 'pending' },
      ]),
      ...contexts.map(([state, conclusion]) => ({ name: `context-${state}`, conclusion })),
    ]);
  });

  it('refuses an unreadable check run or status context', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['a completed run without a conclusion', { __typename: 'CheckRun', name: 'a', status: 'COMPLETED' }],
      [
        'a completed run with a numeric conclusion',
        { __typename: 'CheckRun', name: 'a', status: 'COMPLETED', conclusion: 5 },
      ],
      [
        'an in-flight run that already has a conclusion',
        { __typename: 'CheckRun', name: 'a', status: 'IN_PROGRESS', conclusion: 'SUCCESS' },
      ],
      ['an unknown run status', { __typename: 'CheckRun', name: 'a', status: 'MYSTERY', conclusion: null }],
      ['a status context with a numeric state', { __typename: 'StatusContext', context: 'a', state: 5 }],
      ['an unknown typename', { __typename: 'Other', name: 'a' }],
    ];
    for (const [label, check] of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact({ statusCheckRollup: [check] })])) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-review-facts' },
      });
    }
  });

  it('refuses the whole list for a duplicate pull request, label or check', async () => {
    const cases: [string, unknown][] = [
      ['pull request number', [reviewFact(), reviewFact()]],
      ['label', [reviewFact({ labels: [{ name: 'ready' }, { name: 'ready' }] })]],
      [
        'check',
        [
          reviewFact({
            statusCheckRollup: [
              { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
          }),
        ],
      ],
    ];
    for (const [label, answer] of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(JSON.stringify(answer)) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-review-facts' },
      });
    }
  });

  it('refuses the whole list for a reserved key in a pull request, label or check node', async () => {
    // The forge's answer is judged as the forge sends it: a reserved key of a
    // node makes the whole answer unreadable, never a complete list.
    const answers: [string, string][] = [
      [
        'pull request node',
        `[{"number":42,"headRefOid":"${HEAD}","baseRefName":"main","labels":[],"statusCheckRollup":[],"isDraft":false,"isCrossRepository":false,"constructor":{}}]`,
      ],
      [
        'pull request node with __proto__',
        `[{"number":42,"headRefOid":"${HEAD}","baseRefName":"main","labels":[],"statusCheckRollup":[],"isDraft":false,"isCrossRepository":false,"__proto__":{}}]`,
      ],
      [
        'label node',
        `[{"number":42,"headRefOid":"${HEAD}","baseRefName":"main","labels":[{"name":"ready","prototype":{}}],"statusCheckRollup":[],"isDraft":false,"isCrossRepository":false}]`,
      ],
      [
        'check node',
        `[{"number":42,"headRefOid":"${HEAD}","baseRefName":"main","labels":[],"statusCheckRollup":[{"__typename":"CheckRun","name":"build","status":"COMPLETED","conclusion":"SUCCESS","constructor":{}}],"isDraft":false,"isCrossRepository":false}]`,
      ],
    ];
    for (const [label, answer] of answers) {
      const adapter = makeAdapter({ runGh: async () => ok(answer) });
      const result = await adapter.listOpenPullRequestReviewFacts({});
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-review-facts' },
      });
    }

    // The same answer without a reserved key is complete.
    const complete = makeAdapter({ runGh: async () => ok(JSON.stringify([reviewFact()])) });
    expect((await complete.listOpenPullRequestReviewFacts({})).outcome).toBe('listed');
  });

  it('refuses a non-array answer instead of listing it', () => {
    expect(parseOpenPullRequestReviewFacts(JSON.stringify({ pullRequests: [] }))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(parseOpenPullRequestReviewFacts('null')).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
  });

  it('keeps an unreadable label field visible to the parser', async () => {
    // The answer is not projected before it is parsed, so a missing or null
    // label field stays visible and the whole answer refuses.
    const missing = reviewFact();
    delete missing.labels;
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([missing]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ labels: null })]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ labels: 'oops' })]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    // A pull request that genuinely carries no label is a complete answer.
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ labels: [] })]))).toEqual({
      outcome: 'listed',
      pullRequests: [{ ...LISTED_FACT, labelNames: [] }],
    });
  });

  it('keeps an unreadable check rollup visible to the parser', async () => {
    // The answer is not projected before it is parsed, so a missing or null
    // check rollup stays visible and the whole answer refuses.
    const missing = reviewFact();
    delete missing.statusCheckRollup;
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([missing]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ statusCheckRollup: null })]))).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });
    expect(
      parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ statusCheckRollup: { malformed: true } })])),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-review-facts',
    });

    // An empty rollup is a complete answer: the pull request has no check.
    expect(parseOpenPullRequestReviewFacts(JSON.stringify([reviewFact({ statusCheckRollup: [] })]))).toEqual({
      outcome: 'listed',
      pullRequests: [{ ...LISTED_FACT, checks: [] }],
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

  it('refuses a diff that ends inside a hunk', async () => {
    const adapter = makeAdapter({ runGh: async () => ok(DIFF_HEAD + '@@ -1,2 +1,2 @@\n a\n-b\n') });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-diff',
    });
  });

  it('refuses each malformed diff', async () => {
    const cases: [string, string][] = [
      ['cut inside a hunk', DIFF_HEAD + '@@ -1,2 +1,2 @@\n a\n-b\n'],
      ['more lines than announced', DIFF_HEAD + '@@ -1 +1 @@\n-a\n+b\n+c\n'],
      ['a count that is no number', DIFF_HEAD + '@@ -1 +x @@\n-a\n+b\n'],
      ['header not closed', DIFF_HEAD + '@@ -1 +1\n-a\n+b\n'],
      ['a count of ten digits', DIFF_HEAD + '@@ -1,9999999999 +1 @@\n-a\n+b\n'],
      ['both counts 0', DIFF_HEAD + '@@ -0,0 +0,0 @@\n'],
      ['unknown first character', DIFF_HEAD + '@@ -1,2 +1,2 @@\n a\nb\n'],
      ['empty line inside a hunk', DIFF_HEAD + '@@ -1,2 +1,2 @@\n a\n\n'],
      ['next file inside a hunk', DIFF_HEAD + '@@ -1,2 +1,2 @@\n a\ndiff --git a/g b/g\n'],
      ['marker before any line', DIFF_HEAD + `@@ -1 +1 @@\n${NO_NEWLINE}\n-a\n+b\n`],
      ['marker twice', DIFF_HEAD + `@@ -1 +1 @@\n-a\n+b\n${NO_NEWLINE}\n${NO_NEWLINE}\n`],
      ['another text after a backslash', DIFF_HEAD + '@@ -1 +1 @@\n-a\n+b\n\\ no newline\n'],
      ['no line break at the end', DIFF_HEAD + '@@ -1 +1 @@\n-a\n+b'],
      ['ends before its hunk', DIFF_HEAD],
      ['ends after the old name', 'diff --git a/f b/f\n--- a/f\n'],
      ['ends after a stray new name', 'diff --git a/f b/f\n+++ b/f\n'],
      ['hunk without file names', 'diff --git a/f b/f\n@@ -1 +1 @@\n-a\n+b\n'],
      ['text before the first file', 'x\n' + DIFF_HEAD + '@@ -1 +1 @@\n-a\n+b\n'],
      ['an empty answer', ''],
    ];
    for (const [label, text] of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(text) });
      const result = await adapter.readPullRequestDiff({ pullRequestNumber: 42 });
      expect({ label, result }).toEqual({
        label,
        result: { outcome: 'unavailable', reason: 'unreadable-diff' },
      });
    }
  });

  it('accepts each valid diff form', async () => {
    const cases: [string, string][] = [
      [
        'markers around changed lines',
        DIFF_HEAD + `@@ -1 +1 @@\n-a\n${NO_NEWLINE}\n+b\n${NO_NEWLINE}\n`,
      ],
      ['an empty old side with a context suffix', DIFF_HEAD + '@@ -0,0 +1,2 @@ fn()\n+a\n+b\n'],
      ['old-name and new-name lines inside a hunk', DIFF_HEAD + '@@ -1,2 +1 @@\n--- old\n ++ x\n'],
      ['carriage returns kept in the lines', DIFF_HEAD + '@@ -1 +1 @@\n-a\r\n+b\r\n'],
      ['a second hunk after a finished one', DIFF_HEAD + '@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n'],
    ];
    for (const [label, text] of cases) {
      const adapter = makeAdapter({ runGh: async () => ok(text) });
      const result = await adapter.readPullRequestDiff({ pullRequestNumber: 42 });
      expect({ label, result }).toEqual({ label, result: { outcome: 'found', diff: text } });
    }
  });

  it('returns a diff with a path that holds a space, a rename and a binary file', async () => {
    const diff =
      [
        'diff --git a/dir/file with space.ts b/dir/file with space.ts',
        'index 1234567..89abcde 100644',
        '--- a/dir/file with space.ts',
        '+++ b/dir/file with space.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        'diff --git "a/tab\\tname.ts" "b/tab\\tname.ts"',
        'index 1234567..89abcde 100644',
        '--- "a/tab\\tname.ts"',
        '+++ "b/tab\\tname.ts"',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        'diff --git a/old name.ts b/new name.ts',
        'similarity index 100%',
        'rename from old name.ts',
        'rename to new name.ts',
        'diff --git a/image.bin b/image.bin',
        'index 1111111..2222222 100644',
        'Binary files a/image.bin and b/image.bin differ',
      ].join('\n') + '\n';
    const adapter = makeAdapter({ runGh: async () => ok(diff) });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({ outcome: 'found', diff });
  });

  it('accepts a diff at the exact cap', async () => {
    const prefix = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n';
    const diff = prefix + ' ' + 'x'.repeat(MAX_PULL_REQUEST_DIFF_BYTES - prefix.length - 2) + '\n';
    expect(Buffer.byteLength(diff, 'utf8')).toBe(MAX_PULL_REQUEST_DIFF_BYTES);
    const adapter = makeAdapter({ runGh: async () => ok(diff) });

    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({ outcome: 'found', diff });
  });

  it('refuses an invalid number or repository before any call', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok('diff --git a/f b/f\n');
      },
    });

    for (const pullRequestNumber of [0, -1, 1.5, 1000000000, '7']) {
      expect(await adapter.readPullRequestDiff({ pullRequestNumber: pullRequestNumber as never })).toEqual({
        outcome: 'unavailable',
        reason: 'invalid-request',
      });
    }
    expect(
      await adapter.readPullRequestDiff({
        pullRequestNumber: 42,
        repository: { owner: 'bad owner', repo: 'fleet-v2' },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(await adapter.readPullRequestDiff({ pullRequestNumber: 42, repository: { owner: 'fleet' } as never })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-repository',
    });
    expect(
      await adapter.listOpenPullRequestReviewFacts({
        repository: { owner: 'fleet', repo: 'bad repo' },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(calls).toBe(0);

    // The bounds themselves are accepted.
    for (const pullRequestNumber of [1, 999999999]) {
      expect(await adapter.readPullRequestDiff({ pullRequestNumber })).toEqual({
        outcome: 'found',
        diff: 'diff --git a/f b/f\n',
      });
    }
    expect(calls).toBe(2);
  });

  it('refuses a malformed request without calling the forge', async () => {
    let calls = 0;
    const adapter = makeAdapter({
      runGh: async () => {
        calls += 1;
        return ok('[]');
      },
    });

    const protoKey = JSON.parse('{"pullRequestNumber": 42, "__proto__": {"x": 1}}');
    const requests: unknown[] = [
      null,
      undefined,
      [],
      'request',
      42,
      { pullRequestNumber: 42, unexpected: true },
      { pullRequestNumber: 42, constructor: {} },
      { pullRequestNumber: 42, prototype: {} },
      protoKey,
      { pullRequestNumber: 42, timeoutMs: Number.NaN },
      { pullRequestNumber: 42, timeoutMs: Number.POSITIVE_INFINITY },
      { pullRequestNumber: 42, timeoutMs: 'soon' },
    ];
    for (const request of requests) {
      expect(await adapter.readPullRequestDiff(request as never)).toEqual({
        outcome: 'unavailable',
        reason: 'invalid-request',
      });
    }
    expect(await adapter.readPullRequestDiff({} as never)).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    // The list has no pull-request number field, so it is an unknown key there.
    expect(await adapter.listOpenPullRequestReviewFacts({ pullRequestNumber: 42 } as never)).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(calls).toBe(0);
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

  it('refuses an unconfigured forge', async () => {
    const noRepository = new ForgeReadAdapter({ runGh: async () => ok('[]') });
    expect(await noRepository.listOpenPullRequestReviewFacts({})).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
    const noRunner = new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2' });
    expect(await noRunner.readPullRequestDiff({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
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
    expect(calls[0]?.join(' ')).not.toMatch(/-X|--method|--input|--create|--edit|--delete|--merge/);
  });
});
