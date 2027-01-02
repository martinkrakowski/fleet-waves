// Forge refusal kinds: the classifier over recorded gh output and the
// adapter's refusal results, including the kind-other pre-checks.
/**
 * Covers classifyGhRefusal over the representative gh fixtures (permission
 * before protection before conflict, case-insensitive) and the adapter's
 * refused results carrying refusalKind for both merge-pr and
 * push-and-open-pr, with its own pre-checks always other and never running gh.
 */

import { describe, expect, it } from 'vitest';

import {
  ForgeActionAdapter,
  classifyGhRefusal,
} from '../ForgeActionAdapter.adapter.js';
import type { ForgeActionRequest } from '../../../application/ports/out/ForgeActionPort.out-port.js';
import type {
  ForgeReadPort,
  ReadPullRequestRequest,
  ReadPullRequestResult,
} from '../../../application/ports/out/ForgeReadPort.out-port.js';

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const PERMISSION_FIXTURE = 'GraphQL: Resource not accessible by integration (mergePullRequest)';
const CONFLICT_FIXTURE = 'GraphQL: Pull request has merge conflicts (mergePullRequest)';
const REPO = 'example-owner/example-repo';
const LANE_BRANCH = 'feat/example-lane';
const USER = 'example-user';

/** Representative gh exit-1 stderr lines (stdout empty) and their kinds. */
const FIXTURES: ReadonlyArray<readonly [string, string]> = [
  [
    `X Pull request ${REPO}#12 is not mergeable: the merge commit cannot be cleanly created.`,
    'conflict',
  ],
  ['GraphQL: Pull request has merge conflicts (mergePullRequest)', 'conflict'],
  [
    `X Pull request ${REPO}#12 is not mergeable: the base branch policy prohibits the merge.`,
    'protection',
  ],
  ['GraphQL: Required status check "ci" is expected. (mergePullRequest)', 'protection'],
  [
    'GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)',
    'protection',
  ],
  [
    'GraphQL: Repository rule violations found\n\n- Changes must be made through a pull request.',
    'protection',
  ],
  ['GraphQL: branch protection (organization rules)', 'protection'],
  ['GraphQL: Resource not accessible by integration (mergePullRequest)', 'permission'],
  [
    `GraphQL: ${USER} does not have the correct permissions to execute \`MergePullRequest\` (mergePullRequest)`,
    'permission',
  ],
  [
    'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login',
    'permission',
  ],
  ['HTTP 403: Must have admin rights to Repository. (https://api.github.com/graphql)', 'permission'],
  ['GraphQL: Resource not accessible by personal access token (mergePullRequest)', 'permission'],
  ['gh: Resource protected by organization SAML enforcement. (HTTP 403)', 'permission'],
  ['gh: You must have push access to update the branch. (HTTP 403)', 'permission'],
  ['HTTP 401: Unauthorized', 'permission'],
  ['gh: Bad credentials', 'permission'],
  ['git@example.test: Permission denied (publickey).', 'permission'],
  ['GraphQL: At least 2 approving reviews are needed. (mergePullRequest)', 'protection'],
  ['GraphQL: Review is required before merging. (mergePullRequest)', 'protection'],
  ['GraphQL: Protected branch update failed. (mergePullRequest)', 'protection'],
  ['GraphQL: The head branch has conflicts. (mergePullRequest)', 'conflict'],
  ['GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)', 'other'],
  ['GraphQL: Pull Request is not mergeable (mergePullRequest)', 'other'],
  ['pull request not mergeable', 'other'],
  ['', 'other'],
];

describe('classifyGhRefusal', () => {
  it.each([
    [
      'Post "https://api.github.com/graphql": dial tcp 192.0.2.1:443: connect: permission denied',
      'Resource not accessible by integration (mergePullRequest)',
      'permission',
    ],
    [
      'error connecting to api.github.com\ncheck your internet connection: permission denied',
      'check your internet connection: permission denied',
      'permission',
    ],
    [
      'HTTP 502: Required status check could not be read (https://api.github.com/graphql)',
      'Required status check could not be read (https://api.github.com/graphql)',
      'protection',
    ],
    [
      'HTTP 503: merge conflict state is not available (https://api.github.com/graphql)',
      'merge conflict state is not available (https://api.github.com/graphql)',
      'conflict',
    ],
    [
      'fatal: unable to access \'https://github.com/o/r.git/\': Could not resolve host: github.com; permission denied',
      'permission denied',
      'permission',
    ],
    [
      'Get "https://api.github.com/user": net/http: TLS handshake timeout: bad credentials',
      'bad credentials',
      'permission',
    ],
    ['dial tcp: lookup api.github.com: no such host: permission denied', 'permission denied', 'permission'],
    ['ssh: connect: Network is unreachable: permission denied', 'permission denied', 'permission'],
    ['gh: branch protection could not be read (HTTP 500)', 'gh: branch protection could not be read', 'protection'],
    ['HTTP 504: merge conflict state is not available', 'merge conflict state is not available', 'conflict'],
  ] as const)('knows nothing from a call that the forge did not answer: %j', (stderr, withoutUnreached, maskedKind) => {
    expect(classifyGhRefusal(stderr, '')).toBe('other');
    expect(classifyGhRefusal('', stderr)).toBe('other');
    // The same kind-bearing text is named when the call did reach the forge.
    expect(classifyGhRefusal(withoutUnreached, '')).toBe(maskedKind);
  });

  it.each([
    'error connecting to the test database', 'dial tcp', 'connect: retry', 'could not resolve host', 'tls handshake timeout',
    'HTTP 500', 'http 502', 'http 503 probe', 'HTTP 504', 'rate limit', 'abuse detection', 'http 429', 'permission denied', 'gh auth login',
  ])('keeps the kind of a refusal that names a check %j', (name) => {
    for (const refusal of [
      `GraphQL: Required status check "${name}" is expected. (mergePullRequest)`,
      `GraphQL: Repository rule violations found\n\n- Required status checks "lint" and "${name}" are expected.`,
    ]) {
      expect(classifyGhRefusal(refusal, '')).toBe('protection');
      expect(classifyGhRefusal('', refusal)).toBe('protection');
    }
    // A name alone says nothing, whatever it is.
    expect(classifyGhRefusal(`GraphQL: "${name}" and "merge conflict" and "protected branch"`, '')).toBe('other');
  });

  it('a quote that does not end on its line hides nothing behind it', () => {
    expect(classifyGhRefusal('warning: odd " sign\nHTTP 403: Must have admin rights to Repository.\n"rate limit"', '')).toBe('permission');
    expect(classifyGhRefusal('warning: odd " sign\nX Pull request org/repo#1 is not mergeable: the merge commit cannot be cleanly created.\n"permission denied"', '')).toBe('conflict');
  });

  it.each(FIXTURES)('classifies stderr %j as %s', (stderr, kind) => {
    expect(classifyGhRefusal(stderr, '')).toBe(kind);
  });

  it('classifies the same message from stdout with empty stderr', () => {
    expect(classifyGhRefusal('', CONFLICT_FIXTURE)).toBe('conflict');
    expect(
      classifyGhRefusal('', 'HTTP 403: Must have admin rights to Repository. (https://api.github.com/graphql)'),
    ).toBe('permission');
  });

  it('lets permission win over protection when both appear', () => {
    expect(classifyGhRefusal('HTTP 403: must have write access; blocked by branch protection', '')).toBe('permission');
  });

  it('lets protection win over conflict when both appear', () => {
    expect(
      classifyGhRefusal('Required status check "ci" is expected; merge commit cannot be cleanly created', ''),
    ).toBe('protection');
  });

  it('matches upper-cased output case-insensitively', () => {
    expect(
      classifyGhRefusal('GRAPHQL: PULL REQUEST HAS MERGE CONFLICTS (MERGEPULLREQUEST)', ''),
    ).toBe('conflict');
  });

  it('a request limit is never a missing right', () => {
    const limits = [
      'HTTP 403: API rate limit exceeded for user ID 1. (https://api.github.com/graphql)',
      'HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
      'GraphQL: API rate limit exceeded (mergePullRequest)',
      'HTTP 429: Too Many Requests',
      'gh: Too Many Requests (HTTP 429)',
      'HTTP 403: You have triggered an abuse detection mechanism.',
    ];
    const loginHint = 'Try authenticating with: gh auth login';
    for (const limit of limits) {
      for (const text of [limit, limit.toUpperCase(), `${limit}\nRetry-After: 60`, `${limit}\n${loginHint}`]) {
        expect(classifyGhRefusal(text, ''), `stderr ${text}`).toBe('other');
        expect(classifyGhRefusal('', text), `stdout ${text}`).toBe('other');
      }
    }
    // Control: the same hint without a limit is a missing right, in either stream.
    expect(classifyGhRefusal(loginHint, '')).toBe('permission');
    expect(classifyGhRefusal('', loginHint)).toBe('permission');
  });

  it('an HTTP 403 without a known text stays unknown', () => {
    for (const text of ['HTTP 403', 'HTTP 403: Forbidden (https://api.github.com/graphql)', 'gh: Forbidden (HTTP 403)']) {
      expect(classifyGhRefusal(text, ''), `stderr ${text}`).toBe('other');
      expect(classifyGhRefusal('', text), `stdout ${text}`).toBe('other');
      // Control: the same answer with a text that names the missing right.
      expect(classifyGhRefusal(`${text}\nmust have admin rights to Repository.`, '')).toBe('permission');
    }
  });

  it('server faults stay unknown', () => {
    for (const text of [
      'HTTP 502: Bad Gateway (https://api.github.com/graphql)',
      'HTTP 503: Service Unavailable',
      'error connecting to api.github.com',
    ]) {
      expect(classifyGhRefusal(text, ''), text).toBe('other');
    }
    // Control: a text that is known is still named.
    expect(classifyGhRefusal(PERMISSION_FIXTURE, '')).toBe('permission');
  });
});

describe('ForgeActionAdapter refusal kinds', () => {
  function forgeActionRequest(
    overrides: Partial<ForgeActionRequest> = {},
  ): ForgeActionRequest {
    return {
      actionId: 'action-1',
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      kind: 'push-and-open-pr',
      expectedHeadSha: HEAD_SHA,
      branchName: LANE_BRANCH,
      ...overrides,
    };
  }

  function makeRunGh(result: { exitCode: number; stdout: string; stderr: string }) {
    const calls: string[][] = [];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return result;
    };
    return { calls, runGh };
  }

  /** A read port that answers `open` at the current head, so a merge refusal stays refused. */
  function makeOpenReadPort(): ForgeReadPort {
    const read = async (_request: ReadPullRequestRequest): Promise<ReadPullRequestResult> => ({
      outcome: 'found',
      pullRequest: {
        number: 12,
        state: 'open',
        mergeState: 'clean',
        headSha: HEAD_SHA,
        headRef: LANE_BRANCH,
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    return { readPullRequest: read, isConfigured: () => true, listOpenPullRequestsByBase: async () => ({ outcome: "unavailable" as const, reason: "not-used" }) };
  }

  it('kinds a refused create as permission', async () => {
    const { runGh } = makeRunGh({ exitCode: 1, stdout: '', stderr: PERMISSION_FIXTURE });
    const adapter = new ForgeActionAdapter({
      runGh,
      verifyCurrentHeadSha: async () => HEAD_SHA,
    });

    const result = await adapter.performForgeAction(forgeActionRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: `gh pr create failed (exit 1): ${PERMISSION_FIXTURE}`,
      refusalKind: 'permission',
    });
  });

  it('kinds a refused merge as permission', async () => {
    const { runGh } = makeRunGh({ exitCode: 1, stdout: '', stderr: PERMISSION_FIXTURE });
    const adapter = new ForgeActionAdapter(
      {
        runGh,
        verifyCurrentHeadSha: async () => HEAD_SHA,
      },
      makeOpenReadPort(),
    );

    const result = await adapter.performForgeAction(
      forgeActionRequest({ kind: 'merge-pr' }),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'gh pr merge exited non-zero; the pull request is not merged',
      refusalKind: 'permission',
    });
  });

  it('kinds a refused merge as conflict', async () => {
    const { runGh } = makeRunGh({ exitCode: 1, stdout: '', stderr: CONFLICT_FIXTURE });
    const adapter = new ForgeActionAdapter(
      {
        runGh,
        verifyCurrentHeadSha: async () => HEAD_SHA,
      },
      makeOpenReadPort(),
    );

    const result = await adapter.performForgeAction(
      forgeActionRequest({ kind: 'merge-pr' }),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'gh pr merge exited non-zero; the pull request is not merged',
      refusalKind: 'conflict',
    });
  });

  it('kinds a refused merge from the whole failed output, with the fixed reason', async () => {
    const { runGh } = makeRunGh({
      exitCode: 1,
      stdout: '',
      stderr: `warning: something\n${PERMISSION_FIXTURE}\n`,
    });
    const adapter = new ForgeActionAdapter(
      {
        runGh,
        verifyCurrentHeadSha: async () => HEAD_SHA,
      },
      makeOpenReadPort(),
    );

    const result = await adapter.performForgeAction(
      forgeActionRequest({ kind: 'merge-pr' }),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'gh pr merge exited non-zero; the pull request is not merged',
      refusalKind: 'permission',
    });
  });

  it('refuses an invalid head as other, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new ForgeActionAdapter({ runGh });

    const result = await adapter.performForgeAction(
      forgeActionRequest({ expectedHeadSha: 'not-a-sha' }),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Invalid expected head SHA: not-a-sha',
      refusalKind: 'other',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses an invalid branch as other, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new ForgeActionAdapter({ runGh });

    const result = await adapter.performForgeAction(
      forgeActionRequest({ branchName: 'bad branch' }),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Invalid branch name: bad branch',
      refusalKind: 'other',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses without a verifier as other, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new ForgeActionAdapter({ runGh });

    const result = await adapter.performForgeAction(forgeActionRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Cannot perform forge action without verifyCurrentHeadSha',
      refusalKind: 'other',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses a moved head as other, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = new ForgeActionAdapter({
      runGh,
      verifyCurrentHeadSha: async () => OTHER_SHA,
    });

    const result = await adapter.performForgeAction(forgeActionRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: `Moved head: branch ${LANE_BRANCH} is at ${OTHER_SHA}, expected ${HEAD_SHA}`,
      refusalKind: 'other',
    });
    expect(calls).toHaveLength(0);
  });
});
