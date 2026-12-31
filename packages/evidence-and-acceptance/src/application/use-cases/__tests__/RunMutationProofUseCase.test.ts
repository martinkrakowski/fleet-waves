import { describe, expect, it } from 'vitest';

import { MUTATION_DIFF_MAX_LENGTH } from '../../../domain/mutation-proof.js';
import type {
  MutationProofDiffRead,
  MutationProofPort,
  MutationProofRevertedRunRead,
  MutationProofRunRead,
} from '../../ports/out/MutationProofPort.out-port.js';
import {
  RunMutationProofUseCase,
  type RunMutationProofRequest,
} from '../RunMutationProofUseCase.use-case.js';

const WORKTREE = '/worktrees/lane-1';
const BASE_COMMIT = 'a'.repeat(40);
const TEST_COMMAND = ['yarn', 'vitest', 'run'] as const;

const SOURCE_DIFF = [
  'diff --git a/src/calc.ts b/src/calc.ts',
  '--- a/src/calc.ts',
  '+++ b/src/calc.ts',
  '@@ -1 +1 @@',
  '-export const add = (a: number, b: number) => a + b;',
  '+export const add = (a: number, b: number) => a + b + 0;',
  '',
].join('\n');

const TEST_DIFF = [
  'diff --git a/src/__tests__/calc.test.ts b/src/__tests__/calc.test.ts',
  '--- a/src/__tests__/calc.test.ts',
  '+++ b/src/__tests__/calc.test.ts',
  '@@ -1 +1,2 @@',
  " it('adds', () => {});",
  "+it('more', () => {});",
  '',
].join('\n');

const BINARY_DIFF = [
  'diff --git a/assets/logo.bin b/assets/logo.bin',
  'index 0000000..1111111 100644',
  'Binary files a/assets/logo.bin and b/assets/logo.bin differ',
  '',
].join('\n');

interface DiffCall {
  readonly worktreePath: string;
  readonly baseCommit: string;
}

interface BaselineCall {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly diff: string;
  readonly testCommand: readonly string[];
}

interface RevertedCall {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly diff: string;
  readonly sourcePatch: string;
  readonly testCommand: readonly string[];
}

class StubMutationProofPort implements MutationProofPort {
  diffRead: MutationProofDiffRead | Error = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
  baselineRead: MutationProofRunRead | Error = { ok: true, run: { result: 'pass', testCount: 3 } };
  revertedRead: MutationProofRevertedRunRead | Error = { ok: true, run: { result: 'fail', testCount: 3 } };
  readonly diffCalls: DiffCall[] = [];
  readonly baselineCalls: BaselineCall[] = [];
  readonly revertedCalls: RevertedCall[] = [];

  async readDiff(request: DiffCall): Promise<MutationProofDiffRead> {
    this.diffCalls.push(request);
    if (this.diffRead instanceof Error) {
      throw this.diffRead;
    }
    return this.diffRead;
  }

  async runBaselineTests(request: BaselineCall): Promise<MutationProofRunRead> {
    this.baselineCalls.push(request);
    if (this.baselineRead instanceof Error) {
      throw this.baselineRead;
    }
    return this.baselineRead;
  }

  async runRevertedTests(request: RevertedCall): Promise<MutationProofRevertedRunRead> {
    this.revertedCalls.push(request);
    if (this.revertedRead instanceof Error) {
      throw this.revertedRead;
    }
    return this.revertedRead;
  }
}

function request(overrides: Partial<RunMutationProofRequest> = {}): RunMutationProofRequest {
  return {
    worktreePath: WORKTREE,
    baseCommit: BASE_COMMIT,
    testCommand: TEST_COMMAND,
    ...overrides,
  };
}

/** A request whose declared fields live on a prototype, not on the holder. */
function requestWithInheritedFields(): RunMutationProofRequest {
  return Object.create(request()) as RunMutationProofRequest;
}

describe('RunMutationProofUseCase', () => {
  it('returns proves when the reverted test run fails', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
    port.baselineRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    port.revertedRead = { ok: true, run: { result: 'fail', testCount: 3 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'proves',
      reason: 'test-failed-without-change',
      sourceSections: 1,
      binarySourceSections: 0,
      baseline: { result: 'pass', testCount: 3 },
      mutated: { result: 'fail', testCount: 3 },
    });
    expect(port.diffCalls).toEqual([{ worktreePath: WORKTREE, baseCommit: BASE_COMMIT }]);
    expect(port.baselineCalls).toEqual([
      {
        worktreePath: WORKTREE,
        baseCommit: BASE_COMMIT,
        diff: SOURCE_DIFF + TEST_DIFF,
        testCommand: TEST_COMMAND,
      },
    ]);
    expect(port.revertedCalls).toEqual([
      {
        worktreePath: WORKTREE,
        baseCommit: BASE_COMMIT,
        diff: SOURCE_DIFF + TEST_DIFF,
        sourcePatch: SOURCE_DIFF,
        testCommand: TEST_COMMAND,
      },
    ]);
  });

  it('returns vacuous when the reverted test run still passes', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
    port.baselineRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    port.revertedRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'vacuous',
      reason: 'test-passed-without-change',
      sourceSections: 1,
      binarySourceSections: 0,
      baseline: { result: 'pass', testCount: 3 },
      mutated: { result: 'pass', testCount: 3 },
    });
    expect(port.baselineCalls).toHaveLength(1);
    expect(port.revertedCalls).toHaveLength(1);
  });

  it('returns not-applicable for a test-only diff without running tests', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: TEST_DIFF };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'not-applicable',
      reason: 'no-source-change',
      sourceSections: 0,
      binarySourceSections: 0,
      baseline: null,
      mutated: null,
    });
    expect(port.diffCalls).toHaveLength(1);
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns binary-source-only for a binary-only source diff without running tests', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: BINARY_DIFF };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'binary-source-only',
      sourceSections: 0,
      binarySourceSections: 1,
      baseline: null,
      mutated: null,
    });
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('never proves when a binary source edit stays in the reverted run', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = {
      ok: true,
      diff: SOURCE_DIFF + BINARY_DIFF + TEST_DIFF,
    };
    port.baselineRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    port.revertedRead = { ok: true, run: { result: 'fail', testCount: 3 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'binary-source-not-reverted',
      sourceSections: 1,
      binarySourceSections: 1,
      baseline: { result: 'pass', testCount: 3 },
      mutated: { result: 'fail', testCount: 3 },
    });
    expect(port.revertedCalls).toHaveLength(1);
  });

  it('reads a binary source edit as inconclusive when the reverted run still passes', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = {
      ok: true,
      diff: SOURCE_DIFF + BINARY_DIFF + TEST_DIFF,
    };
    port.baselineRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    port.revertedRead = { ok: true, run: { result: 'pass', testCount: 3 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('binary-source-not-reverted');
    expect(result.binarySourceSections).toBe(1);
  });

  it('returns baseline-not-green for a red baseline without running the reverted tests', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
    port.baselineRead = { ok: true, run: { result: 'fail', testCount: 3 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'baseline-not-green',
      sourceSections: 1,
      binarySourceSections: 0,
      baseline: { result: 'fail', testCount: 3 },
      mutated: null,
    });
    expect(port.baselineCalls).toHaveLength(1);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns baseline-not-green when the baseline ran no tests', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
    port.baselineRead = { ok: true, run: { result: 'pass', testCount: 0 } };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('baseline-not-green');
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns diff-read-failed when readDiff refuses', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: false, reason: 'unreadable' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'diff-read-failed',
      sourceSections: 0,
      binarySourceSections: 0,
      baseline: null,
      mutated: null,
    });
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns diff-read-failed when readDiff throws and never throws', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = new Error('diff transport failed');
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('diff-read-failed');
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('maps a too-large diff to diff-too-large', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: 'x'.repeat(MUTATION_DIFF_MAX_LENGTH + 1) };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('diff-too-large');
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('maps a malformed diff to diff-malformed', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: 'not a diff\n' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('diff-malformed');
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns baseline-run-failed when runBaselineTests refuses', async () => {
    const port = new StubMutationProofPort();
    port.baselineRead = { ok: false, reason: 'runner unavailable' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'baseline-run-failed',
      sourceSections: 1,
      binarySourceSections: 0,
      baseline: null,
      mutated: null,
    });
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns baseline-run-failed when runBaselineTests throws and never throws', async () => {
    const port = new StubMutationProofPort();
    port.baselineRead = new Error('runner crashed');
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('baseline-run-failed');
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns mutated-run-failed when runRevertedTests refuses', async () => {
    const port = new StubMutationProofPort();
    port.revertedRead = { ok: false, reason: 'run-refused' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'mutated-run-failed',
      sourceSections: 1,
      binarySourceSections: 0,
      baseline: { result: 'pass', testCount: 3 },
      mutated: null,
    });
    expect(port.baselineCalls).toHaveLength(1);
    expect(port.revertedCalls).toHaveLength(1);
  });

  it('returns mutated-run-failed when runRevertedTests throws and never throws', async () => {
    const port = new StubMutationProofPort();
    port.revertedRead = new Error('isolated workspace failed');
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('mutated-run-failed');
    expect(result.baseline).toEqual({ result: 'pass', testCount: 3 });
    expect(result.mutated).toBeNull();
  });

  it.each([
    ['empty base commit', request({ baseCommit: '' })],
    ['short base commit', request({ baseCommit: 'a'.repeat(39) })],
    ['long base commit', request({ baseCommit: 'a'.repeat(65) })],
    ['uppercase base commit', request({ baseCommit: 'A'.repeat(40) })],
    ['non-hex base commit', request({ baseCommit: 'g'.repeat(40) })],
    ['empty test command', request({ testCommand: [] })],
    ['blank test command entry', request({ testCommand: ['yarn', ''] })],
    ['empty worktree path', request({ worktreePath: '' })],
    [
      'unknown request key',
      { ...request(), unexpectedOption: true } as unknown as RunMutationProofRequest,
    ],
    ['inherited request fields', requestWithInheritedFields()],
    [
      'too many test command entries',
      request({ testCommand: Array.from({ length: 65 }, () => 'arg') }),
    ],
  ])('returns invalid-input for %s without calling any port method', async (_title, value) => {
    const port = new StubMutationProofPort();
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(value);

    expect(result).toEqual({
      mode: 'shadow',
      verdict: 'inconclusive',
      reason: 'invalid-input',
      sourceSections: 0,
      binarySourceSections: 0,
      baseline: null,
      mutated: null,
    });
    expect(port.diffCalls).toHaveLength(0);
    expect(port.baselineCalls).toHaveLength(0);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it.each([
    ['relative', 'worktrees/lane-1'],
    ['trailing-slash', '/worktrees/lane-1/'],
  ])('passes a %s worktree path to the port unchanged', async (_title, worktreePath) => {
    const port = new StubMutationProofPort();
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request({ worktreePath }));

    expect(result.verdict).toBe('proves');
    expect(port.diffCalls).toEqual([{ worktreePath, baseCommit: BASE_COMMIT }]);
    expect(port.baselineCalls[0]?.worktreePath).toBe(worktreePath);
    expect(port.revertedCalls[0]?.worktreePath).toBe(worktreePath);
  });

  it('hands each of two overlapping proofs its own diff for both test runs', async () => {
    const otherDiff = SOURCE_DIFF.replaceAll('calc', 'other') + TEST_DIFF;
    const port = new StubMutationProofPort();
    const reads = [SOURCE_DIFF + TEST_DIFF, otherDiff];
    port.readDiff = async () => ({ ok: true, diff: reads.shift() ?? '' });
    const useCase = new RunMutationProofUseCase({ port });

    await Promise.all([useCase.runMutationProof(request()), useCase.runMutationProof(request())]);

    expect(port.baselineCalls.map((call) => call.diff)).toEqual([
      SOURCE_DIFF + TEST_DIFF,
      otherDiff,
    ]);
    expect(port.revertedCalls.map(({ diff, sourcePatch }) => ({ diff, sourcePatch }))).toEqual([
      { diff: SOURCE_DIFF + TEST_DIFF, sourcePatch: SOURCE_DIFF },
      { diff: otherDiff, sourcePatch: SOURCE_DIFF.replaceAll('calc', 'other') },
    ]);
  });

  it('returns baseline-run-failed when the baseline read carries no run', async () => {
    const port = new StubMutationProofPort();
    port.baselineRead = { ok: true, run: null } as unknown as MutationProofRunRead;
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('baseline-run-failed');
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('returns mutated-run-failed when the reverted read carries no run', async () => {
    const port = new StubMutationProofPort();
    port.revertedRead = { ok: true, run: null } as unknown as MutationProofRevertedRunRead;
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('mutated-run-failed');
    expect(result.mutated).toBeNull();
  });

  it.each([
    ['an error', { result: 'error', testCount: 3 }, 'mutated-run-broke'],
    ['a timeout', { result: 'timeout', testCount: 3 }, 'mutated-run-broke'],
    ['a failure without an executed test', { result: 'fail', testCount: 0 }, 'no-tests-selected'],
  ] as const)('never proves when the reverted run reports %s', async (_title, run, reason) => {
    const port = new StubMutationProofPort();
    port.revertedRead = { ok: true, run };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe(reason);
    expect(result.mutated).toEqual(run);
  });

  it.each([
    ['an unknown result', { result: 'crashed', testCount: 3 }],
    ['a fractional test count', { result: 'fail', testCount: 1.5 }],
    ['a negative test count', { result: 'fail', testCount: -1 }],
  ])('reads a run with %s as a failed step, never as proof', async (_title, run) => {
    const read = { ok: true, run } as unknown as MutationProofRunRead;
    const onBaseline = new StubMutationProofPort();
    onBaseline.baselineRead = read;
    const onReverted = new StubMutationProofPort();
    onReverted.revertedRead = read as MutationProofRevertedRunRead;

    const baseline = await new RunMutationProofUseCase({ port: onBaseline }).runMutationProof(request());
    const reverted = await new RunMutationProofUseCase({ port: onReverted }).runMutationProof(request());

    expect(baseline).toMatchObject({
      verdict: 'inconclusive',
      reason: 'baseline-run-failed',
      baseline: null,
    });
    expect(onBaseline.revertedCalls).toHaveLength(0);
    expect(reverted).toMatchObject({
      verdict: 'inconclusive',
      reason: 'mutated-run-failed',
      mutated: null,
    });
  });

  it('returns mutated-run-failed without a run when the source patch does not revert', async () => {
    const port = new StubMutationProofPort();
    port.revertedRead = { ok: false, reason: 'source-patch-not-reverted' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('mutated-run-failed');
    expect(result.mutated).toBeNull();
  });

  it.each([
    ['diffRead', 'diff-read-failed'],
    ['baselineRead', 'baseline-run-failed'],
    ['revertedRead', 'mutated-run-failed'],
  ] as const)('refuses a truthy non-boolean ok in %s', async (step, reason) => {
    const port = new StubMutationProofPort();
    Object.assign(port, { [step]: { ...port[step], ok: 'yes' } });
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe(reason);
  });

  it('returns copies of the runs with the declared fields only', async () => {
    const baselineRun = { result: 'pass', testCount: 3, log: 'extra' } as const;
    const revertedRun = { result: 'fail', testCount: 3, log: 'extra' } as const;
    const port = new StubMutationProofPort();
    port.baselineRead = { ok: true, run: baselineRun };
    port.revertedRead = { ok: true, run: revertedRun };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('proves');
    expect(result.baseline).toEqual({ result: 'pass', testCount: 3 });
    expect(result.mutated).toEqual({ result: 'fail', testCount: 3 });
  });

  it('never runs the reverted tests when the port refuses a baseline for a changed diff', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: SOURCE_DIFF + TEST_DIFF };
    port.baselineRead = { ok: false, reason: 'worktree no longer matches the diff' };
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.runMutationProof(request());

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('baseline-run-failed');
    expect(port.baselineCalls).toEqual([
      {
        worktreePath: WORKTREE,
        baseCommit: BASE_COMMIT,
        diff: SOURCE_DIFF + TEST_DIFF,
        testCommand: TEST_COMMAND,
      },
    ]);
    expect(port.revertedCalls).toHaveLength(0);
  });

  it('accepts a 64-character base commit and a request through execute', async () => {
    const port = new StubMutationProofPort();
    port.diffRead = { ok: true, diff: TEST_DIFF };
    const baseCommit = 'b'.repeat(64);
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.execute(request({ baseCommit }));

    expect(result.verdict).toBe('not-applicable');
    expect(port.diffCalls).toEqual([{ worktreePath: WORKTREE, baseCommit }]);
  });

  it('returns invalid-input from execute for a non-object request', async () => {
    const port = new StubMutationProofPort();
    const useCase = new RunMutationProofUseCase({ port });

    const result = await useCase.execute(null);

    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('invalid-input');
    expect(port.diffCalls).toHaveLength(0);
  });
});
