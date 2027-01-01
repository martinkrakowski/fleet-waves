// `conductor premerge attest` CLI tests.
/**
 * Every test drives `premergeAttestCommand` over a fake runtime whose ports
 * are plain spies: the lane-run, attempt and evidence stores, the forge PR
 * read, the review-receipt read and the CI read. Nothing touches a real
 * state directory, no forge call and no subprocess happens — the pre-merge
 * attestation only reads pre-check facts and, with `--yes`, records one
 * manual receipt through the (spied) `RecordReviewReceiptUseCase` port.
 * Hostile records (getter-backed objects, throwing Proxies) must refuse with
 * `invalid-record` without ever invoking a getter.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  ForgeEvidenceAdapter,
  InspectHeadCiStateUseCase,
  assessmentIdForAttempt,
  readOwnDataProperty,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { CiFailureDetailsAdapter, CiStateAdapter, laneRunIntentEntry, laneRunResultEntry } from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { attestationCiRule, premergeAttestCommand, readPremergeAttestFlags } from '../conductor-premerge-attest.js';
import { CONDUCTOR_HELP, conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const NOW = '2026-11-25T10:00:00.000Z';
const IMPL = 'example-provider/glm-5.3';
const REVIEWER = 'example-provider/grok-4.7';
const PROJECT_ID = 'project-example';

const BASE_OPTIONS: ConductorCliOptions = { now: () => NOW, stateDir: '/state-dir-example' };

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text) => {
      outLines.push(text);
    },
    stderr: (text) => {
      errLines.push(text);
    },
  };
}

function runRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    attemptIds: [ATTEMPT_ID],
    prNumber: 7,
    branchName: 'fleet/run-example',
    parked: null,
    revision: 1,
    ...overrides,
  };
}

function attemptRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ATTEMPT_ID,
    workOrderId: 'wo-example-1',
    state: 'collected',
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
    ...overrides,
  };
}

function passedReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'pre-merge',
    candidateHeadSha: HEAD,
    verdict: 'passed',
    findings: [],
    readOnlyVerified: true,
    reviewerModel: REVIEWER,
    ...overrides,
  };
}

function assessmentRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: assessmentIdForAttempt(ATTEMPT_ID),
    projectId: PROJECT_ID,
    attemptId: ATTEMPT_ID,
    candidateHeadSha: HEAD,
    policyRevision: 'policy-example-1',
    implementerModel: IMPL,
    requestedReviewerModel: undefined,
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 1,
    updatedAtIso: NOW,
    ...overrides,
  };
}

interface PortAnswers {
  readonly run?: unknown;
  readonly attempt?: unknown;
  readonly pullRequest?: unknown;
  readonly review?: unknown;
  readonly ci?: unknown;
  readonly inspection?: unknown;
  readonly installation?: unknown;
  readonly ciFailureDetails?: unknown;
  /** The review receipt read the pass gate reads before the attestation. */
  readonly preMergeReceipt?: Record<string, unknown>;
  readonly journal?: () => Promise<unknown>;
}

interface SpiedCalls {
  readonly recordedReceipts: ReviewReceiptRecord[];
}

function makeRuntime(answers: PortAnswers): { runtime: FleetCliRuntime; calls: SpiedCalls } {
  const recordedReceipts: ReviewReceiptRecord[] = [];
  const runtime = {
    ...('installation' in answers ? { installation: answers.installation } : {}),
    conductor: {
      ...('ciFailureDetails' in answers ? { ciFailureDetails: answers.ciFailureDetails } : {}),
      laneRunRepository: {
        get: async () => answers.run ?? runRecord(),
      },
      laneRunJournal: { listForRun: answers.journal ?? (async () => []) },
      reviewRequest: {
        findLatestReceiptOfKind: async () =>
          'review' in answers ? answers.review : { outcome: 'found', receipt: answers.preMergeReceipt ?? passedReceipt() },
      },
      ciState: {
        readHeadCiState: async (request: { headSha: string }) =>
          'ci' in answers ? answers.ci : { headSha: request.headSha, state: 'passed', reason: 'read' },
      },
      newUlid: () => '01JB0000000000000000000001',
    },
    execution: {
      attemptRepository: {
        findAttemptById: async () => answers.attempt ?? attemptRecord(),
      },
      forgeRead: {
        readPullRequest: async () =>
          'pullRequest' in answers ? answers.pullRequest : {
            outcome: 'found',
            pullRequest: { number: 7, headSha: HEAD, headRef: 'fleet/run-example', state: 'open' },
          },
      },
    },
    evidence: {
      inspectAcceptanceEvidence: {
        inspectAcceptanceEvidence: async () =>
          answers.inspection ?? { outcome: 'found', assessment: assessmentRecord() },
      },
      recordReviewReceipt: {
        recordReviewReceipt: async (request: { receipt: ReviewReceiptRecord }) => {
          recordedReceipts.push(request.receipt);
          return { outcome: 'recorded', assessment: assessmentRecord() };
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, calls: { recordedReceipts } };
}

async function runAttest(
  runtime: FleetCliRuntime,
  args: readonly string[],
  options: ConductorCliOptions = BASE_OPTIONS,
): Promise<{ code: number; io: CapturedIo }> {
  const io = captureIo();
  const code = await premergeAttestCommand(args, io, runtime, options);
  return { code, io };
}

function lastOut(io: CapturedIo): Record<string, unknown> {
  const last = io.outLines[io.outLines.length - 1] ?? '';
  return JSON.parse(last) as Record<string, unknown>;
}

describe('readPremergeAttestFlags', () => {
  it('parses --run with a space or = value and the optional --yes', () => {
    const io = captureIo();
    expect(readPremergeAttestFlags(['--run', RUN_ID], io)).toEqual({ run: RUN_ID, yes: false });
    expect(readPremergeAttestFlags([`--run=${RUN_ID}`, '--yes'], io)).toEqual({ run: RUN_ID, yes: true });
    expect(readPremergeAttestFlags(['--run', `  ${RUN_ID}  `], io)).toEqual({ run: RUN_ID, yes: false });
    expect(io.errLines).toEqual([]);
  });
});

describe('conductor premerge attest usage errors (exit 2)', () => {
  it('refuses unknown flags, missing --run, repeated flags, positionals and missing stateDir with exit 2', async () => {
    const usageCases: readonly (readonly string[])[] = [
      [],
      ['attest-again'],
      ['--unknown'],
      ['--run'],
      ['--run', ''],
      ['--run', '--yes'],
      ['--yes', '--run', '--yes'],
      ['--run='],
      ['--run', RUN_ID, '--run', RUN_ID],
      [`--run=${RUN_ID}`, '--run', RUN_ID],
      ['--run', RUN_ID, '--yes', '--yes'],
      ['--run', RUN_ID, 'extra'],
      ['--run', RUN_ID, 'positional', '--yes'],
    ];
    for (const argv of usageCases) {
      const io = captureIo();
      const code = await premergeAttestCommand(argv, io, makeRuntime({}).runtime, BASE_OPTIONS);
      expect(code, argv.join(' ')).toBe(2);
      expect(io.outLines, argv.join(' ')).toEqual([]);
      expect(io.errLines.length, argv.join(' ')).toBe(1);
      expect(io.errLines[0], argv.join(' ')).toContain('conductor premerge attest');
      expect(io.errLines[0], argv.join(' ')).toBe(`${io.errLines[0]?.split('\n')[0]}\n${CONDUCTOR_HELP}\n`);
    }
    // A missing state directory is a usage error too, even with valid flags.
    const io = captureIo();
    const code = await premergeAttestCommand(['--run', RUN_ID, '--yes'], io, makeRuntime({}).runtime, { now: () => NOW });
    expect(code).toBe(2);
    expect(io.outLines).toEqual([]);
    expect(io.errLines.join('')).toContain('durable state directory');
  });
});

describe('conductor premerge routing', () => {
  it.each([['--help'], ['-h']])('answers premerge %s with a usage error (exit 2), not the generic help', async (flag) => {
    const io = captureIo();
    const code = await conductorCommand(['premerge', flag], io, makeRuntime({}).runtime, BASE_OPTIONS);
    expect(code).toBe(2);
    expect(io.outLines).toEqual([]);
    expect(io.errLines.join('')).toContain('Unknown conductor premerge subcommand');
  });
});

describe('conductor premerge attest records the Tier 2 owner receipt', () => {
  it('attests with --yes: exit 0, one recorded manual pre-merge receipt with no requestId', async () => {
    const { runtime, calls } = makeRuntime({});
    const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(0);
    expect(lastOut(io)).toEqual({
      outcome: 'attested',
      reason: 'attested',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      headSha: HEAD,
      receiptId: 'rcp-01JB0000000000000000000001',
    });
    expect(calls.recordedReceipts).toHaveLength(1);
    const receipt = calls.recordedReceipts[0]!;
    expect(receipt.requestId).toBeUndefined();
    expect(receipt.kind).toBe('pre-merge');
    expect(receipt.result).toBe('pass');
    expect(receipt.readOnlyVerified).toBe(true);
    expect(receipt.candidateHeadSha).toBe(HEAD);
    expect(receipt.attemptId).toBe(ATTEMPT_ID);
    expect(receipt.assessmentId).toBe(assessmentIdForAttempt(ATTEMPT_ID));
    expect(receipt.implementerModel).toBe(IMPL);
    expect(receipt.policyRevision).toBe('policy-example-1');
    expect(receipt.completedAtIso).toBe(NOW);
    expect(receipt.evidenceRef).toBe(`conductor-premerge-attest:${RUN_ID}@${HEAD.slice(0, 12)}`);
    expect(receipt.findings).toEqual([]);
  });

  it('records requestedReviewerModel when defined and in a different model family from implementerModel', async () => {
    const { runtime, calls } = makeRuntime({
      inspection: { outcome: 'found', assessment: assessmentRecord({ requestedReviewerModel: 'other-provider/qwen-3' }) },
      preMergeReceipt: passedReceipt({ reviewerModel: 'other-provider/qwen-3' }),
    });
    const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(0);
    expect(lastOut(io)).toMatchObject({ outcome: 'attested' });
    expect(calls.recordedReceipts).toHaveLength(1);
    expect(calls.recordedReceipts[0]!.reviewerModel).toBe('other-provider/qwen-3');
  });

  it('refuses with reviewer-unavailable and records nothing when requestedReviewerModel is empty, invalid, or same model family', async () => {
    const cases: readonly unknown[] = ['', '   ', ' other-provider/qwen-3 ', 7, null, IMPL, 'other-vendor/glm-4.5'];
    for (const requested of cases) {
      const { runtime, calls } = makeRuntime({
        inspection: { outcome: 'found', assessment: assessmentRecord({ requestedReviewerModel: requested }) },
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code, String(requested)).toBe(1);
      expect(lastOut(io), String(requested)).toEqual({ outcome: 'refused', reason: 'reviewer-unavailable', runId: RUN_ID });
      expect(calls.recordedReceipts, String(requested)).toHaveLength(0);
    }
  });

  it('records conductor pre-merge reviewerModel when requestedReviewerModel is undefined', async () => {
    const { runtime, calls } = makeRuntime({
      preMergeReceipt: passedReceipt({ reviewerModel: 'example-provider/grok-4.7' }),
      inspection: { outcome: 'found', assessment: assessmentRecord({ requestedReviewerModel: undefined }) },
    });
    const { code } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(0);
    expect(calls.recordedReceipts).toHaveLength(1);
    expect(calls.recordedReceipts[0]!.reviewerModel).toBe('example-provider/grok-4.7');
  });
});

describe('conductor premerge attest over a failed review whose findings are all out of scope', () => {
  const REQUEST = 'review-01JB0000000000000000000A01';
  const KEY = `${RUN_ID}/r0/pre-merge/0@${HEAD.slice(0, 12)}`;
  const major = { findingId: 'f-1', severity: 'major', summary: 'x', filePath: 'src/other.ts', line: null };
  const cleared = { verdict: 'failed', findings: [major], requestId: REQUEST, clearedByScope: true };
  const journalOf = (result: 'review-passed' | 'review-failed') => async () => [
    laneRunIntentEntry('01JB0000000000000000000011', RUN_ID, KEY, REQUEST, NOW),
    laneRunResultEntry('01JB0000000000000000000012', RUN_ID, KEY, 'completed', result, NOW),
  ];
  const attestOver = async (receipt: Record<string, unknown>, journal: () => Promise<unknown>, args: readonly string[] = ['--yes']) => {
    const { runtime, calls } = makeRuntime({ run: runRecord({ round: 0 }), preMergeReceipt: passedReceipt(receipt), journal });
    const { io } = await runAttest(runtime, ['--run', RUN_ID, ...args]);
    return { reason: lastOut(io).reason, recorded: calls.recordedReceipts.length };
  };

  it('can be attested, and only with --yes', async () => {
    expect(await attestOver(cleared, journalOf('review-passed'))).toEqual({ reason: 'attested', recorded: 1 });
    expect(await attestOver(cleared, journalOf('review-passed'), [])).toEqual({ reason: 'no---yes', recorded: 0 });
  });

  it.each<[string, Record<string, unknown>, () => Promise<unknown>]>([
    ['the store did not clear it', { clearedByScope: undefined }, journalOf('review-passed')],
    ['one finding is a blocker', { findings: [{ ...major, severity: 'blocker' }] }, journalOf('review-passed')],
    ['its step failed it', {}, journalOf('review-failed')],
    ['the journal is empty', {}, async () => []],
    ['the journal cannot be read', {}, async () => { throw new Error('unreadable'); }],
  ])('is refused when %s', async (_name, change, journal) => {
    expect(await attestOver({ ...cleared, ...change }, journal)).toEqual({ reason: 'review-not-passed', recorded: 0 });
  });
});

describe('conductor premerge attest refusals (exit 1)', () => {
  const notTier2 = { run: runRecord({ tier: 1 }) };
  const headMismatch = { pullRequest: { outcome: 'found', pullRequest: { number: 7, headSha: OTHER_HEAD } } };
  const headNotFound = { pullRequest: { outcome: 'not-found' } };
  const reviewNotPassed = { preMergeReceipt: passedReceipt({ verdict: 'failed' }) };
  const reviewMissing = { review: { outcome: 'not-found' } };
  const ciNotGreen = { ci: { headSha: HEAD, state: 'failed', reason: 'read' } };
  const ciHeadMismatch = { ci: { headSha: OTHER_HEAD, state: 'passed', reason: 'read' } };
  const noYes = {};

  /** A getter-backed object: the snapshot must refuse without running the getter. */
  function getterBacked(): Record<string, unknown> {
    return Object.defineProperty({}, 'tier', {
      get() {
        throw new Error('the getter must never run');
      },
      enumerable: true,
    });
  }

  /** A Proxy whose traps all throw: the snapshot must map it to null. */
  function throwingProxy(): unknown {
    return new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile proxy');
        },
        ownKeys() {
          throw new Error('hostile proxy');
        },
        getOwnPropertyDescriptor() {
          throw new Error('hostile proxy');
        },
      },
    );
  }

  const cases: readonly {
    readonly reason: string;
    readonly answers: PortAnswers;
    readonly argv?: readonly string[];
    readonly assert?: (calls: SpiedCalls) => void;
  }[] = [
    { reason: 'not-tier-2', answers: notTier2 },
    { reason: 'head-mismatch', answers: headMismatch },
    { reason: 'pull-request-unreadable', answers: headNotFound },
    { reason: 'pull-request-unreadable', answers: { pullRequest: { outcome: 'unavailable', code: 'forge-error' } } },
    { reason: 'review-not-passed', answers: reviewNotPassed },
    { reason: 'review-not-passed', answers: reviewMissing },
    { reason: 'ci-not-green', answers: ciNotGreen },
    { reason: 'ci-not-green', answers: ciHeadMismatch },
    {
      reason: 'no---yes',
      answers: noYes,
      argv: ['--run', RUN_ID],
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'reviewer-unavailable',
      answers: { preMergeReceipt: passedReceipt({ reviewerModel: IMPL }) },
    },
    {
      reason: 'invalid-record',
      answers: { run: getterBacked() },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { attempt: throwingProxy() },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { attempt: attemptRecord({ artifacts: { headCommit: 'zz'.repeat(20) } }) },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { inspection: { outcome: 'found', assessment: throwingProxy() } },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { pullRequest: getterBacked() },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { review: getterBacked() },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
    {
      reason: 'invalid-record',
      answers: { pullRequest: { outcome: 'found', pullRequest: null } },
    },
    {
      reason: 'invalid-record',
      answers: { review: { outcome: 'found', receipt: null } },
    },
    { reason: 'invalid-record', answers: { ci: null } },
    { reason: 'attempt-not-collected', answers: { attempt: attemptRecord({ state: 'running' }) } },
    { reason: 'attempt-not-collected', answers: { attempt: attemptRecord({ state: 'ended' }) } },
    {
      reason: 'invalid-record',
      answers: { ci: getterBacked() },
      assert: (calls) => expect(calls.recordedReceipts).toHaveLength(0),
    },
  ];

  it.each(cases)('refuses with reason $reason and exit 1 without recording a receipt', async (testCase) => {
    const { runtime, calls } = makeRuntime(testCase.answers);
    const { code, io } = await runAttest(runtime, testCase.argv ?? ['--run', RUN_ID, '--yes']);
    expect(code, testCase.reason).toBe(1);
    expect(lastOut(io), testCase.reason).toEqual({
      outcome: 'refused',
      reason: testCase.reason,
      ...(testCase.reason === 'no---yes' ? { runId: RUN_ID, attemptId: ATTEMPT_ID, headSha: HEAD } : { runId: RUN_ID }),
    });
    if (testCase.assert !== undefined) {
      testCase.assert(calls);
    } else {
      // No refusal path other than no---yes and reviewer-unavailable ever
      // reaches the recording port.
      if (testCase.reason !== 'reviewer-unavailable') {
        expect(calls.recordedReceipts, testCase.reason).toHaveLength(0);
      }
    }
  });

  it('refuses merge-conflict when pull request is in conflict with base', async () => {
    const { runtime, calls } = makeRuntime({
      pullRequest: {
        outcome: 'found',
        pullRequest: { number: 7, headSha: HEAD, state: 'open', mergeState: 'blocked', conflicted: true },
      },
      ci: ciNotGreen.ci,
    });
    const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(1);
    expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'merge-conflict', runId: RUN_ID });
    expect(calls.recordedReceipts).toHaveLength(0);
  });

  it('keeps ci-not-green when conflict state is unknown or false', async () => {
    const conflictFacts: readonly Record<string, unknown>[] = [
      { mergeState: 'blocked', conflicted: false },
      { mergeState: 'blocked' },
    ];
    for (const facts of conflictFacts) {
      const { runtime, calls } = makeRuntime({
        pullRequest: {
          outcome: 'found',
          pullRequest: { number: 7, headSha: HEAD, state: 'open', ...facts },
        },
        ci: ciNotGreen.ci,
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code).toBe(1);
      expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts).toHaveLength(0);
    }
  });

  it('never invokes a getter while snapshotting a getter-backed run', async () => {
    let getterRuns = 0;
    const hostile = Object.defineProperty({}, 'tier', {
      get() {
        getterRuns += 1;
        return 2;
      },
      enumerable: true,
    });
    const { runtime } = makeRuntime({ run: hostile });
    const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(1);
    expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'invalid-record', runId: RUN_ID });
    expect(getterRuns).toBe(0);
  });

  it('refuses and records nothing when the pre-merge receipt is the wrong kind, for another head, or by a different reviewer than the requested one', async () => {
    const wrong: readonly { receipt: Record<string, unknown>; requested?: string }[] = [
      { receipt: passedReceipt({ kind: 'manual' }) },
      { receipt: passedReceipt({ kind: undefined }) },
      { receipt: passedReceipt({ candidateHeadSha: 'f'.repeat(40) }) },
      { receipt: passedReceipt(), requested: 'other-provider/qwen-3' },
    ];
    for (const { receipt, requested } of wrong) {
      const { runtime, calls } = makeRuntime({
        inspection: { outcome: 'found', assessment: assessmentRecord({ requestedReviewerModel: requested }) },
        preMergeReceipt: receipt,
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code).toBe(1);
      expect(lastOut(io)).toMatchObject({ outcome: 'refused' });
      expect(calls.recordedReceipts).toHaveLength(0);
    }
  });
});

describe('conductor premerge attest and its own pending premerge status', () => {
  const pass = (name: string) => ({ name, bucket: 'pass' });
  const PENDING_PREMERGE = { name: 'premerge', bucket: 'pending' };
  const ownStatus = { context: 'premerge', state: 'pending', creator: { login: 'example-poster' } };

  interface Forge {
    readonly checks: readonly { name: string; bucket: string }[];
    readonly premergeCheckRuns?: number;
    readonly statuses?: readonly unknown[];
    /** `null` leaves the repository without a configured poster. */
    readonly posterLogin?: string | null;
  }

  /** The attestation over the real CI read chain; only `gh` and the merge policy are fakes. */
  async function attestOver(forge: Forge): Promise<{ reason: unknown; recorded: number }> {
    const { runtime, calls } = makeRuntime({});
    const pulls = [{ number: 7, state: 'open', head: { sha: HEAD } }];
    const answer = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value) });
    const adapter = new ForgeEvidenceAdapter({
      owner: 'example-owner',
      repo: 'example-repo',
      runGh: async (args) => {
        const path = args[1] ?? '';
        if (args[0] === 'pr') return answer(forge.checks);
        if (path === 'graphql') {
          return answer({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } });
        }
        if (path.endsWith('/pulls')) return answer(pulls);
        if (path.includes('/check-runs?')) return answer({ total_count: forge.premergeCheckRuns ?? 0 });
        if (path.includes('/statuses?')) return answer(forge.statuses ?? [ownStatus]);
        return { exitCode: 1, stdout: '' };
      },
    });
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: adapter, readOwnData: readOwnDataProperty });
    const posterLogin = forge.posterLogin === undefined ? 'example-poster' : forge.posterLogin;
    Object.assign(runtime.conductor, {
      ciState: new CiStateAdapter({ inspectHeadCiState: (request) => useCase.inspectHeadCiState(request) }),
    });
    Object.assign(runtime, {
      installation: { forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' } },
      daemon: {
        mergePolicy: {
          readMergePolicy: async () => ({
            outcome: 'known',
            repositories: [
              {
                owner: 'example-owner',
                repo: 'example-repo',
                requiredContexts: ['gate', 'premerge'],
                premergePosterLogin: posterLogin,
              },
            ],
          }),
        },
      },
    });
    const { io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    return { reason: lastOut(io)['reason'], recorded: calls.recordedReceipts.length };
  }

  it('attests when only the own premerge status is pending', async () => {
    expect(await attestOver({ checks: [pass('gate'), pass('build'), PENDING_PREMERGE] })).toEqual({
      reason: 'attested',
      recorded: 1,
    });
  });

  const refused: readonly (readonly [string, Forge])[] = [
    ['another check is also pending', { checks: [pass('gate'), { name: 'build', bucket: 'pending' }, PENDING_PREMERGE] }],
    ['another check failed', { checks: [pass('gate'), { name: 'build', bucket: 'fail' }, PENDING_PREMERGE] }],
    ['gate is missing', { checks: [pass('build'), PENDING_PREMERGE] }],
    ['gate is missing and every listed check passed', { checks: [pass('build')] }],
    ['gate was skipped', { checks: [{ name: 'gate', bucket: 'skipping' }, PENDING_PREMERGE] }],
    ['gate was skipped and nothing is pending', { checks: [{ name: 'gate', bucket: 'skipping' }, pass('build')] }],
    ['premerge is the only check', { checks: [PENDING_PREMERGE] }],
    ['premerge failed', { checks: [pass('gate'), { name: 'premerge', bucket: 'fail' }] }],
    ['premerge is a check run', { checks: [pass('gate'), PENDING_PREMERGE], premergeCheckRuns: 1 }],
    ['a check run shares the name', { checks: [pass('gate'), pass('premerge'), PENDING_PREMERGE], premergeCheckRuns: 1 }],
    [
      'someone else posted the pending status',
      { checks: [pass('gate'), PENDING_PREMERGE], statuses: [{ ...ownStatus, creator: { login: 'example-other' } }] },
    ],
    [
      'the latest premerge status is no longer pending',
      { checks: [pass('gate'), PENDING_PREMERGE], statuses: [{ ...ownStatus, state: 'failure' }, ownStatus] },
    ],
    ['no poster is configured', { checks: [pass('gate'), PENDING_PREMERGE], posterLogin: null }],
  ];

  it.each(refused)('refuses with ci-not-green when %s', async (_title, forge) => {
    expect(await attestOver(forge)).toEqual({ reason: 'ci-not-green', recorded: 0 });
  });

  it('gives a rejected pull request read its own reason', async () => {
    const { runtime, calls } = makeRuntime({});
    Object.assign(runtime.execution.forgeRead, {
      readPullRequest: async () => {
        throw new Error('forge not configured');
      },
    });
    const { io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'pull-request-unreadable', runId: RUN_ID });
    expect(calls.recordedReceipts).toHaveLength(0);
  });
});

describe('conductor premerge attest with old non-required quality findings', () => {
  const RED_CI = { headSha: HEAD, state: 'failed', reason: 'read' };
  const OLD_QUALITY_DETAILS = {
    headSha: HEAD,
    failureClass: 'quality-only',
    qualityOnChangedLines: 'none',
    qualityCheckRequired: false,
    mustPassPassed: true,
    issues: [],
  };
  const installationWith = (attestAllowOldQualityFindings?: boolean) => ({
    schemaVersion: 2,
    policy: {
      conductor: {
        enabled: true,
        ...(attestAllowOldQualityFindings === undefined ? {} : { attestAllowOldQualityFindings }),
      },
    },
  });

  it('passes and reports oldQualityFindingsOnly when opted in at the exact head with no findings on changed lines', async () => {
    const { runtime, calls } = makeRuntime({
      installation: installationWith(true),
      ci: RED_CI,
      ciFailureDetails: {
        readHeadCiFailureDetails: async () => OLD_QUALITY_DETAILS,
      },
    });
    const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(code).toBe(0);
    expect(lastOut(io)).toMatchObject({
      outcome: 'attested',
      reason: 'attested',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      headSha: HEAD,
      oldQualityFindingsOnly: true,
    });
    expect(calls.recordedReceipts).toHaveLength(1);
  });

  it('refuses ci-not-green when attestAllowOldQualityFindings is off', async () => {
    for (const installation of [undefined, installationWith(), installationWith(false)]) {
      let reads = 0;
      const { runtime, calls } = makeRuntime({
        installation,
        ci: RED_CI,
        ciFailureDetails: {
          readHeadCiFailureDetails: async () => {
            reads += 1;
            return OLD_QUALITY_DETAILS;
          },
        },
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code).toBe(1);
      expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts).toHaveLength(0);
      expect(reads).toBe(0);
    }
  });

  it('refuses ci-not-green when quality failure details do not prove non-required old findings on exact head', async () => {
    const detailsCases: readonly [string, unknown][] = [
      ['headSha mismatch', { ...OLD_QUALITY_DETAILS, headSha: OTHER_HEAD }],
      ['failureClass other', { ...OLD_QUALITY_DETAILS, failureClass: 'other' }],
      ['failureClass pending', { ...OLD_QUALITY_DETAILS, failureClass: 'pending' }],
      ['failureClass unknown', { ...OLD_QUALITY_DETAILS, failureClass: 'unknown' }],
      ['findings on changed lines', { ...OLD_QUALITY_DETAILS, qualityOnChangedLines: 'some' }],
      ['changed lines unknown', { ...OLD_QUALITY_DETAILS, qualityOnChangedLines: 'unknown' }],
      ['quality check required true', { ...OLD_QUALITY_DETAILS, qualityCheckRequired: true }],
      ['quality check required unknown', { ...OLD_QUALITY_DETAILS, qualityCheckRequired: 'unknown' }],
      ['quality check required undefined', { ...OLD_QUALITY_DETAILS, qualityCheckRequired: undefined }],
      ['a required check not passed', { ...OLD_QUALITY_DETAILS, mustPassPassed: false }],
      ['required checks not reported', { ...OLD_QUALITY_DETAILS, mustPassPassed: undefined }],
      ['null details', null],
    ];
    const ciCases: readonly [string, Record<string, unknown>][] = [
      ['pending', { ...RED_CI, state: 'pending' }],
      ['unknown', { ...RED_CI, state: 'unknown' }],
      ['head mismatch', { ...RED_CI, headSha: OTHER_HEAD }],
    ];
    for (const [name, details] of detailsCases) {
      const { runtime, calls } = makeRuntime({
        installation: installationWith(true),
        ci: RED_CI,
        ciFailureDetails: {
          readHeadCiFailureDetails: async () => details,
        },
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code, name).toBe(1);
      expect(lastOut(io), name).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts, name).toHaveLength(0);
    }
    for (const [name, ci] of ciCases) {
      const { runtime, calls } = makeRuntime({
        installation: installationWith(true),
        ci,
        ciFailureDetails: {
          readHeadCiFailureDetails: async () => OLD_QUALITY_DETAILS,
        },
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code, name).toBe(1);
      expect(lastOut(io), name).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts, name).toHaveLength(0);
    }
    for (const [name, ciFailureDetails] of [
      ['throwing port', {
        readHeadCiFailureDetails: async () => {
          throw new Error('forge down');
        },
      }],
      ['absent port', undefined],
      ['unwired port', {}],
    ] as const) {
      const { runtime, calls } = makeRuntime({
        installation: installationWith(true),
        ci: RED_CI,
        ...(ciFailureDetails === undefined ? {} : { ciFailureDetails }),
      });
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code, name).toBe(1);
      expect(lastOut(io), name).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts, name).toHaveLength(0);
    }
  });

  it('refuses ci-not-green when the details read never answers', async () => {
    vi.useFakeTimers();
    try {
      let asked = (): void => undefined;
      const reading = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const { runtime, calls } = makeRuntime({
        installation: installationWith(true),
        ci: RED_CI,
        ciFailureDetails: {
          readHeadCiFailureDetails: () => {
            asked();
            return new Promise(() => undefined);
          },
        },
      });
      const attest = runAttest(runtime, ['--run', RUN_ID, '--yes']);
      await reading;
      await vi.runAllTimersAsync();
      const { code, io } = await attest;
      expect(code).toBe(1);
      expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(calls.recordedReceipts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses ci-not-green without a details read when the run names its pull request by branch only', async () => {
    let reads = 0;
    const { runtime, calls } = makeRuntime({
      run: runRecord({ prNumber: null }),
      installation: installationWith(true),
      ci: RED_CI,
      ciFailureDetails: {
        readHeadCiFailureDetails: async () => {
          reads += 1;
          return OLD_QUALITY_DETAILS;
        },
      },
    });
    const { io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(lastOut(io)).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
    expect(calls.recordedReceipts).toHaveLength(0);
    expect(reads).toBe(0);
  });

  it('says so in every later refusal and in the stored receipt', async () => {
    const base = {
      installation: installationWith(true),
      ci: RED_CI,
      ciFailureDetails: { readHeadCiFailureDetails: async () => OLD_QUALITY_DETAILS },
    };
    const refusalOf = async (answers: PortAnswers, args: readonly string[], rejectWrite = false) => {
      const { runtime } = makeRuntime({ ...base, ...answers });
      if (rejectWrite) {
        Object.assign(runtime.evidence.recordReviewReceipt, { recordReviewReceipt: async () => ({ outcome: 'rejected' }) });
      }
      return lastOut((await runAttest(runtime, ['--run', RUN_ID, ...args])).io);
    };
    const noted = { outcome: 'refused', runId: RUN_ID, oldQualityFindingsOnly: true };
    expect(await refusalOf({}, [])).toEqual({ ...noted, reason: 'no---yes', attemptId: ATTEMPT_ID, headSha: HEAD });
    expect(await refusalOf({ inspection: { outcome: 'not-found' } }, ['--yes'])).toEqual({ ...noted, reason: 'invalid-record' });
    expect(
      await refusalOf({ inspection: { outcome: 'found', assessment: assessmentRecord({ implementerModel: '' }) } }, ['--yes']),
    ).toEqual({ ...noted, reason: 'reviewer-unavailable' });
    expect(await refusalOf({}, ['--yes'], true)).toEqual({ ...noted, reason: 'rejected' });

    const { runtime, calls } = makeRuntime(base);
    await runAttest(runtime, ['--run', RUN_ID, '--yes']);
    expect(calls.recordedReceipts[0]!.evidenceRef).toBe(
      `conductor-premerge-attest:${RUN_ID}@${HEAD.slice(0, 12)}#old-quality-findings-only`,
    );
  });

  describe('over the real CI readers', () => {
    const SONAR = 'SonarCloud Code Analysis';
    type Result = 'pass' | 'fail' | 'skipping' | 'pending';
    interface Check {
      readonly name: string;
      readonly result: Result;
      /** A commit status instead of a check run. */
      readonly status?: true;
    }
    interface Forge {
      readonly checks: readonly Check[];
      readonly installed?: boolean;
      readonly posterLogin?: string;
      readonly statuses?: readonly unknown[];
      readonly premergeCheckRuns?: number;
      /** The head the check list is answered for. */
      readonly oid?: string;
      readonly hasNextPage?: boolean;
      readonly requiredContexts?: readonly string[];
    }
    const check = (name: string, result: Result = 'pass'): Check => ({ name, result });
    const quality = check(SONAR, 'fail');
    const ownPremerge: Check = { name: 'premerge', result: 'pending', status: true };
    const CONCLUSIONS = { pass: 'SUCCESS', fail: 'FAILURE', skipping: 'SKIPPED', pending: null } as const;
    const nodeOf = ({ name, result, status }: Check, index: number): Record<string, unknown> =>
      status === true
        ? { __typename: 'StatusContext', context: name, state: CONCLUSIONS[result] ?? 'PENDING' }
        : {
            __typename: 'CheckRun',
            databaseId: index + 1,
            name,
            status: result === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
            conclusion: CONCLUSIONS[result],
            title: null,
            summary: 'Failed conditions\n[B Maintainability Rating on New Code](https://example.invalid/p) (required ≥ A)\n',
            isRequired: name !== SONAR,
            checkSuite: { app: { slug: name === SONAR ? 'sonarqubecloud' : 'github-actions' } },
          };

    /** What `gh` answers for the forge above; both readers ask the same one. */
    function ghOver(forge: Forge, calls: string[]) {
      const contexts = { pageInfo: { hasNextPage: forge.hasNextPage ?? false }, nodes: forge.checks.map(nodeOf) };
      const routes: readonly (readonly [string, unknown])[] = [
        ['statusCheckRollup', { data: { repository: { object: { oid: forge.oid ?? HEAD, statusCheckRollup: { contexts } } } } }],
        ['reviewThreads', { data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }],
        [`/commits/${HEAD}/pulls`, [{ number: 7, state: 'open', head: { sha: HEAD } }]],
        [`/commits/${HEAD}/check-runs?check_name=premerge&`, { total_count: forge.premergeCheckRuns ?? 0 }],
        [`/commits/${HEAD}/statuses?`, forge.statuses ?? [{ context: 'premerge', state: 'pending', creator: { login: 'example-poster' } }]],
        ['/annotations?', [{ path: 'src/a.ts', start_line: 90, title: 't', message: 'm' }]],
        ['/pulls/7/files?', [{ filename: 'src/a.ts', patch: '@@ -1 +1 @@\n-old\n+new\n' }]],
      ];
      return async (args: readonly string[]) => {
        const line = args.join(' ');
        calls.push(line);
        if (args[0] === 'pr') {
          return { exitCode: 0, stdout: JSON.stringify(forge.checks.map(({ name, result }) => ({ name, bucket: result }))), stderr: '' };
        }
        if (line.endsWith('/pulls/7 --jq .head.sha')) {
          return { exitCode: 0, stdout: `${HEAD}\n`, stderr: '' };
        }
        const route = routes.find(([part]) => line.includes(part));
        return route === undefined
          ? { exitCode: 1, stdout: '', stderr: '' }
          : { exitCode: 0, stdout: JSON.stringify(route[1]), stderr: '' };
      };
    }

    /** The attestation over the real classification; only `gh` and the merge policy are fakes. */
    async function attestOver(forge: Forge) {
      const ghCalls: string[] = [];
      const source = { owner: 'example-owner', repo: 'example-repo', runGh: ghOver(forge, ghCalls) };
      const useCase = new InspectHeadCiStateUseCase({
        forgeEvidence: new ForgeEvidenceAdapter(source),
        readOwnData: readOwnDataProperty,
      });
      const { runtime, calls } = makeRuntime({
        installation: {
          ...installationWith(forge.installed ?? true),
          forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
        },
        ciFailureDetails: new CiFailureDetailsAdapter(source),
      });
      Object.assign(runtime.conductor, {
        ciState: new CiStateAdapter({ inspectHeadCiState: (request) => useCase.inspectHeadCiState(request) }),
      });
      const repository = {
        owner: 'example-owner',
        repo: 'example-repo',
        requiredContexts: forge.requiredContexts ?? ['gate', 'build', 'premerge'],
        premergePosterLogin: forge.posterLogin ?? null,
      };
      Object.assign(runtime, {
        daemon: { mergePolicy: { readMergePolicy: async () => ({ outcome: 'known', repositories: [repository] }) } },
      });
      const { io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      return { out: lastOut(io), recorded: calls.recordedReceipts.length, ghCalls };
    }

    const green = [check('gate'), check('build')];
    const poster = { posterLogin: 'example-poster' };

    it.each<[string, Forge]>([
      ['every required check passed', { checks: [...green, quality] }],
      ['a check that is not required was skipped', { checks: [...green, check('docs', 'skipping'), quality] }],
      ['the own premerge status is pending', { checks: [...green, quality, ownPremerge], ...poster }],
    ])('attests a failed quality check without new findings when %s', async (_title, forge) => {
      const { out, recorded } = await attestOver(forge);
      expect(out).toMatchObject({ outcome: 'attested', oldQualityFindingsOnly: true });
      expect(recorded).toBe(1);
    });

    it.each<[string, Forge]>([
      ['gate was skipped', { checks: [check('gate', 'skipping'), check('build'), quality] }],
      ['gate is absent', { checks: [check('build'), quality] }],
      ['gate is pending', { checks: [check('gate', 'pending'), check('build'), quality] }],
      ['gate failed', { checks: [check('gate', 'fail'), check('build'), quality] }],
      ['gate is listed twice and failed once', { checks: [check('gate'), check('gate', 'fail'), check('build'), quality] }],
      ['gate is listed twice and was skipped once', { checks: [check('gate'), check('gate', 'skipping'), check('build'), quality] }],
      ['another required check is absent', { checks: [check('gate'), quality] }],
      ['another required check was skipped', { checks: [check('gate'), check('build', 'skipping'), quality] }],
      ['two checks failed', { checks: [...green, check('lint', 'fail'), quality] }],
      ['the merge policy requires the quality check', { checks: [...green, quality], requiredContexts: ['gate', SONAR] }],
      ['the check list is for another head', { checks: [...green, quality], oid: OTHER_HEAD }],
      ['the check list is cut', { checks: [...green, quality], hasNextPage: true }],
      ['another check is pending beside the own premerge', { checks: [...green, check('docs', 'pending'), quality, ownPremerge], ...poster }],
      ['another status is pending', { checks: [...green, quality, { ...ownPremerge, name: 'deploy' }], ...poster }],
      ['no poster is configured for the pending premerge', { checks: [...green, quality, ownPremerge] }],
      [
        'someone else posted the pending premerge',
        {
          checks: [...green, quality, ownPremerge],
          ...poster,
          statuses: [{ context: 'premerge', state: 'pending', creator: { login: 'example-other' } }],
        },
      ],
      [
        'the newest premerge status is no longer pending',
        {
          checks: [...green, quality, ownPremerge],
          ...poster,
          statuses: ['failure', 'pending'].map((state) => ({ context: 'premerge', state, creator: { login: 'example-poster' } })),
        },
      ],
      ['a check run carries the premerge name', { checks: [...green, quality, ownPremerge], ...poster, premergeCheckRuns: 1 }],
      ['the pending premerge is a check run', { checks: [...green, quality, check('premerge', 'pending')], ...poster }],
      ['the own premerge status failed', { checks: [...green, quality, { ...ownPremerge, result: 'fail' }], ...poster }],
    ])('refuses ci-not-green beside a failed quality check when %s', async (_title, forge) => {
      const { out, recorded } = await attestOver(forge);
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('asks the forge nothing more while the setting is off', async () => {
      const { out, ghCalls } = await attestOver({ checks: [...green, quality], installed: false });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(ghCalls.filter((line) => line.includes('statusCheckRollup') || line.includes('/annotations'))).toEqual([]);
      expect(ghCalls).toHaveLength(4);
    });
  });

  describe('mustPassApps from requiredContextApps', () => {
    const SONAR = 'SonarCloud Code Analysis';
    const RED_CI = { headSha: HEAD, state: 'failed', reason: 'read' };
    const CONCLUSION = { SUCCESS: 'success', FAILURE: 'failure', SKIPPED: 'skipped' } as const;

    interface CheckRun {
      readonly name: string;
      readonly appSlug: string;
      readonly conclusion?: keyof typeof CONCLUSION;
      readonly status?: 'completed' | 'in_progress';
    }
    interface StatusEntry {
      readonly context: string;
      readonly state: string;
      readonly creator?: { readonly login: string };
    }
    interface AppForge {
      readonly checkRuns: readonly CheckRun[];
      readonly statuses?: readonly StatusEntry[];
      readonly requiredContextApps?: Record<string, string>;
      readonly requiredContexts?: readonly string[];
      readonly policyAnswer?: unknown;
      readonly policyThrow?: boolean;
      readonly installationRepos?: Record<string, unknown>;
      readonly attestAllowOldQualityFindings?: boolean;
      readonly checkRunsByContext?: Readonly<Record<string, readonly CheckRun[]>>;
    }
    const checkRun = (name: string, appSlug = 'github-actions', conclusion: keyof typeof CONCLUSION = 'SUCCESS'): CheckRun => ({
      name,
      appSlug,
      conclusion,
    });
    const greenRuns = (): CheckRun[] => [checkRun('gate'), checkRun('build', 'app-b')];
    const withQuality = (runs: readonly CheckRun[]): CheckRun[] => [...runs, checkRun(SONAR, 'sonarqubecloud', 'FAILURE')];

    /** Fake `gh` with a `check-runs?check_name=<name>&filter=latest` route as both readers expect it. */
    function ghOver(forge: AppForge, calls: string[]) {
      const nodes = [
        ...forge.checkRuns.map((run, index) => ({
          __typename: 'CheckRun',
          databaseId: index + 1,
          name: run.name,
          status: run.status === 'in_progress' ? 'IN_PROGRESS' : 'COMPLETED',
          conclusion: run.conclusion === undefined ? 'SUCCESS' : run.conclusion,
          title: null,
          summary:
            run.name === SONAR
              ? 'Failed conditions\n[B Maintainability Rating on New Code](https://example.invalid/p) (required ≥ A)\n'
              : 'summary',
          isRequired: run.name !== SONAR,
          checkSuite: { app: { slug: run.appSlug } },
        })),
        ...(forge.statuses ?? []).map((status) => ({
          __typename: 'StatusContext',
          context: status.context,
          state: status.state.toUpperCase(),
        })),
      ];
      const contexts = { pageInfo: { hasNextPage: false }, nodes };
      const routes: readonly (readonly [string, unknown])[] = [
        ['statusCheckRollup', { data: { repository: { object: { oid: HEAD, statusCheckRollup: { contexts } } } } }],
        ['reviewThreads', { data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }],
        [`/commits/${HEAD}/pulls`, [{ number: 7, state: 'open', head: { sha: HEAD } }]],
        [`/commits/${HEAD}/check-runs?check_name=premerge&filter=all`, { total_count: 0 }],
        [`/commits/${HEAD}/statuses?`, forge.statuses ?? []],
        ['/annotations?', [{ path: 'src/a.ts', start_line: 90, title: 't', message: 'm' }]],
        ['/pulls/7/files?', [{ filename: 'src/a.ts', patch: '@@ -1 +1 @@\n-old\n+new\n' }]],
      ];
      return async (args: readonly string[]) => {
        const line = args.join(' ');
        calls.push(line);
        if (args[0] === 'pr') {
          const buckets = [
            ...forge.checkRuns.map((run) => ({
              name: run.name,
              bucket:
                run.status === 'in_progress'
                  ? 'pending'
                  : run.conclusion === 'FAILURE'
                  ? 'fail'
                  : run.conclusion === 'SKIPPED'
                  ? 'skipping'
                  : 'pass',
            })),
            ...(forge.statuses ?? []).map((status) => ({
              name: status.context,
              bucket: status.state === 'pending' ? 'pending' : status.state === 'success' ? 'pass' : 'fail',
            })),
          ];
          return { exitCode: 0, stdout: JSON.stringify(buckets), stderr: '' };
        }
        if (line.endsWith('/pulls/7 --jq .head.sha')) {
          return { exitCode: 0, stdout: `${HEAD}\n`, stderr: '' };
        }
        if (line.includes(`/commits/${HEAD}/check-runs?check_name=`) && line.includes('filter=latest')) {
          const match = /check_name=([^&]+)&/.exec(line);
          const name = match?.[1] === undefined ? '' : decodeURIComponent(match[1]);
          const runs = (forge.checkRunsByContext?.[name] ?? forge.checkRuns.filter((run) => run.name === name)).map(
            (run) => ({
              name: run.name,
              head_sha: HEAD,
              app: { slug: run.appSlug },
              status: run.status ?? 'completed',
              conclusion: run.conclusion === undefined ? 'success' : CONCLUSION[run.conclusion],
            }),
          );
          return { exitCode: 0, stdout: JSON.stringify({ total_count: runs.length, check_runs: runs }), stderr: '' };
        }
        const route = routes.find(([part]) => line.includes(part));
        return route === undefined
          ? { exitCode: 1, stdout: '', stderr: '' }
          : { exitCode: 0, stdout: JSON.stringify(route[1]), stderr: '' };
      };
    }

    function runtimeOver(forge: AppForge) {
      const ghCalls: string[] = [];
      const source = { owner: 'example-owner', repo: 'example-repo', runGh: ghOver(forge, ghCalls) };
      const useCase = new InspectHeadCiStateUseCase({
        forgeEvidence: new ForgeEvidenceAdapter(source),
        readOwnData: readOwnDataProperty,
      });
      const { runtime, calls } = makeRuntime({
        installation: {
          schemaVersion: 2,
          forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
          policy: {
            conductor: {
              enabled: true,
              ...(forge.attestAllowOldQualityFindings === undefined
                ? {}
                : { attestAllowOldQualityFindings: forge.attestAllowOldQualityFindings }),
            },
            ...(forge.installationRepos === undefined ? {} : { merge: { repos: forge.installationRepos } }),
          },
        },
        ciFailureDetails: new CiFailureDetailsAdapter(source),
      });
      const captured: unknown[] = [];
      const ciState = new CiStateAdapter({
        inspectHeadCiState: (request) => useCase.inspectHeadCiState(request),
      });
      Object.assign(runtime.conductor, {
        ciState: {
          readHeadCiState: async (request: { headSha: string; attestation?: unknown }) => {
            captured.push(request.attestation);
            return ciState.readHeadCiState(request as { headSha: string; attestation?: never });
          },
        },
      });
      Object.assign(runtime, {
        daemon: {
          mergePolicy: {
            readMergePolicy: async () => {
              if (forge.policyThrow === true) {
                throw new Error('boom');
              }
              if ('policyAnswer' in forge) {
                return forge.policyAnswer;
              }
              return {
                outcome: 'known',
                repositories: [
                  {
                    owner: 'example-owner',
                    repo: 'example-repo',
                    requiredContexts: forge.requiredContexts ?? ['gate', 'build', 'premerge'],
                    premergePosterLogin: null,
                    ...(forge.requiredContextApps === undefined ? {} : { requiredContextApps: forge.requiredContextApps }),
                  },
                ],
              };
            },
          },
        },
      });
      return { runtime, calls, ghCalls, captured };
    }

    async function attestOver(forge: AppForge) {
      const { runtime, calls, ghCalls, captured } = runtimeOver(forge);
      const { code, io } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      return { code, out: lastOut(io), recorded: calls.recordedReceipts.length, ghCalls, attestation: captured[0] };
    }

    it('omits mustPassApps from the rule when requiredContextApps is absent', async () => {
      const { runtime } = runtimeOver({ checkRuns: greenRuns() });
      expect(await attestationCiRule(runtime)).toEqual({ mustPass: ['gate', 'build'] });
    });

    it('omits mustPassApps for a repository without the key even when another installation repository has it', async () => {
      const { runtime } = runtimeOver({
        checkRuns: greenRuns(),
        installationRepos: {
          'other-owner/other-repo': { requiredContextApps: { gate: 'github-actions' } },
          'example-owner/example-repo': { requiredContexts: ['gate'] },
        },
      });
      expect(await attestationCiRule(runtime)).toEqual({ mustPass: ['gate', 'build'] });
    });

    it('sends every entry of requiredContextApps in the order of the names', async () => {
      const { runtime } = runtimeOver({
        checkRuns: greenRuns(),
        requiredContextApps: { gate: 'github-actions', build: 'app-b', Zeta: 'app-z' },
      });
      expect(await attestationCiRule(runtime)).toEqual({
        mustPass: ['gate', 'build'],
        mustPassApps: [
          { context: 'Zeta', appSlug: 'app-z' },
          { context: 'build', appSlug: 'app-b' },
          { context: 'gate', appSlug: 'github-actions' },
        ],
      });
    });

    it('refuses ci-not-green on green checks when requiredContextApps names a check outside the rule', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        requiredContextApps: { gate: 'github-actions', premerge: 'github-actions' },
      });
      expect(attestation).toMatchObject({ mustPassApps: [{ context: 'gate' }, { context: 'premerge' }] });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('matches a check that requiredContextApps leaves out by its name alone', async () => {
      const { out, recorded } = await attestOver({
        checkRuns: [checkRun('gate'), checkRun('build', 'any-app')],
        requiredContextApps: { gate: 'github-actions' },
      });
      expect(out).toMatchObject({ outcome: 'attested', reason: 'attested' });
      expect(recorded).toBe(1);
    });

    it('passes mustPassApps to both readHeadCiState and readHeadCiFailureDetails', async () => {
      const RED_DETAILS = {
        headSha: HEAD,
        failureClass: 'quality-only',
        qualityOnChangedLines: 'none',
        qualityCheckRequired: false,
        mustPassPassed: true,
        issues: [],
      };
      let ciStateAttestation: unknown;
      let ciFailureDetailsAttestation: unknown;
      const { runtime } = makeRuntime({
        installation: {
          ...installationWith(true),
          forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
        },
        ci: RED_CI,
        ciFailureDetails: {
          readHeadCiFailureDetails: async (request: { attestation?: unknown }) => {
            ciFailureDetailsAttestation = request.attestation;
            return RED_DETAILS;
          },
        },
      });
      Object.assign(runtime.conductor, {
        ciState: {
          readHeadCiState: async (request: { attestation?: unknown }) => {
            ciStateAttestation = request.attestation;
            return RED_CI;
          },
        },
      });
      const expected = {
        mustPass: ['gate', 'build'],
        mustPassApps: [
          { context: 'build', appSlug: 'app-b' },
          { context: 'gate', appSlug: 'github-actions' },
        ],
      };
      Object.assign(runtime, {
        daemon: {
          mergePolicy: {
            readMergePolicy: async () => ({
              outcome: 'known',
              repositories: [
                {
                  owner: 'example-owner',
                  repo: 'example-repo',
                  requiredContexts: ['gate', 'build', 'premerge'],
                  premergePosterLogin: null,
                  requiredContextApps: { gate: 'github-actions', build: 'app-b' },
                },
              ],
            }),
          },
        },
      });
      const { io, code } = await runAttest(runtime, ['--run', RUN_ID, '--yes']);
      expect(code).toBe(0);
      expect(lastOut(io)).toMatchObject({ outcome: 'attested', oldQualityFindingsOnly: true });
      expect(ciStateAttestation).toEqual(expected);
      expect(ciFailureDetailsAttestation).toEqual(expected);
    });

    it('attests when the configured app posted the required checks', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: withQuality(greenRuns()),
        requiredContextApps: { gate: 'github-actions', build: 'app-b' },
        attestAllowOldQualityFindings: true,
      });
      expect(out).toMatchObject({ outcome: 'attested', oldQualityFindingsOnly: true });
      expect(recorded).toBe(1);
      expect(attestation).toEqual({
        mustPass: ['gate', 'build'],
        mustPassApps: [
          { context: 'build', appSlug: 'app-b' },
          { context: 'gate', appSlug: 'github-actions' },
        ],
      });
    });

    it('refuses ci-not-green when another app posted the required check', async () => {
      const { out, recorded } = await attestOver({
        checkRuns: withQuality([checkRun('gate', 'other-app'), checkRun('build')]),
        requiredContextApps: { gate: 'github-actions' },
        attestAllowOldQualityFindings: true,
      });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('refuses ci-not-green when two apps posted the required check', async () => {
      const { out, recorded } = await attestOver({
        checkRuns: withQuality([checkRun('gate', 'github-actions'), checkRun('gate', 'other-app'), checkRun('build')]),
        requiredContextApps: { gate: 'github-actions' },
        attestAllowOldQualityFindings: true,
      });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('refuses ci-not-green when a pinned name is posted as a commit status', async () => {
      const { out, recorded } = await attestOver({
        checkRuns: withQuality(greenRuns()),
        statuses: [{ context: 'gate', state: 'success' }],
        requiredContextApps: { gate: 'github-actions' },
        attestAllowOldQualityFindings: true,
      });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('refuses ci-not-green when the check-runs route does not prove the pinned app', async () => {
      const { out, recorded, ghCalls } = await attestOver({
        checkRuns: greenRuns(),
        checkRunsByContext: { gate: [] },
        requiredContextApps: { gate: 'github-actions' },
      });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
      expect(ghCalls).toContain(`api repos/example-owner/example-repo/commits/${HEAD}/check-runs?check_name=gate&filter=latest&per_page=100`);
    });

    it('returns the unusable fallback rule when the policy outcome is unknown and the installation holds requiredContextApps', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        policyAnswer: { outcome: 'unknown', reason: 'installation-invalid' },
        installationRepos: {
          'example-owner/example-repo': { requiredContextApps: { gate: 'github-actions' } },
        },
      });
      expect(attestation).toEqual({ mustPass: ['gate'], mustPassApps: [] });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('returns the unusable fallback rule when the policy read throws and the installation holds requiredContextApps', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        policyThrow: true,
        installationRepos: {
          'example-owner/example-repo': { requiredContextApps: { gate: 'github-actions' } },
        },
      });
      expect(attestation).toEqual({ mustPass: ['gate'], mustPassApps: [] });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('returns the unusable fallback rule when the policy lists no such repository and another one has requiredContextApps', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        policyAnswer: { outcome: 'known', repositories: [] },
        installationRepos: { 'other-owner/other-repo': { requiredContextApps: { gate: 'github-actions' } } },
      });
      expect(attestation).toEqual({ mustPass: ['gate'], mustPassApps: [] });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });

    it('returns the unusable fallback rule when the installation repositories cannot be read', async () => {
      const { attestation, recorded } = await attestOver({
        checkRuns: greenRuns(),
        policyAnswer: { outcome: 'unknown', reason: 'installation-invalid' },
        installationRepos: [] as unknown as Record<string, unknown>,
      });
      expect(attestation).toEqual({ mustPass: ['gate'], mustPassApps: [] });
      expect(recorded).toBe(0);
    });

    it('returns the name-only fallback rule when the policy outcome is unknown and the installation has no requiredContextApps', async () => {
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        policyAnswer: { outcome: 'unknown', reason: 'installation-invalid' },
        installationRepos: {
          'example-owner/example-repo': { requiredContexts: ['gate', 'build'] },
        },
      });
      expect(attestation).toEqual({ mustPass: ['gate'] });
      expect(out).toMatchObject({ outcome: 'attested', reason: 'attested' });
      expect(recorded).toBe(1);
    });

    it('returns the unusable fallback rule without running a getter on installation requiredContextApps', async () => {
      const entry: Record<string, unknown> = { requiredContexts: ['gate'] };
      Object.defineProperty(entry, 'requiredContextApps', {
        enumerable: true,
        get: () => {
          throw new Error('getter ran');
        },
      });
      const { out, recorded, attestation } = await attestOver({
        checkRuns: greenRuns(),
        policyAnswer: { outcome: 'unknown', reason: 'installation-invalid' },
        installationRepos: { 'example-owner/example-repo': entry },
      });
      expect(attestation).toEqual({ mustPass: ['gate'], mustPassApps: [] });
      expect(out).toEqual({ outcome: 'refused', reason: 'ci-not-green', runId: RUN_ID });
      expect(recorded).toBe(0);
    });
  });
});
