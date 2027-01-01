/**
 * RunMutationProofUseCase: shadow-mode orchestration of the pure mutation-proof
 * rules. It reads the worktree diff, partitions it into source and test
 * sections, runs the baseline tests and the tests with the source patch
 * reverted through MutationProofPort, and returns a typed outcome. It never
 * throws: a refused or throwing port step reads as inconclusive with that
 * step's reason. Both runs are bound to the exact diff that was partitioned.
 */

import {
  judgeMutation,
  partitionDiff,
  type MutationJudgement,
  type MutationReason,
  type MutationVerdict,
} from '../../domain/mutation-proof.js';
import type {
  MutationProofDiffRead,
  MutationProofPort,
  MutationProofTestRun,
} from '../ports/out/MutationProofPort.out-port.js';

export interface RunMutationProofRequest {
  readonly worktreePath: string;
  /** Full 40- or 64-character lowercase hex commit id. */
  readonly baseCommit: string;
  /** Non-empty array of non-empty strings, at most 64 entries. */
  readonly testCommand: readonly string[];
}

export interface RunMutationProofResult {
  /** A measurement for shadow use, as MutationProofPort states; never the ground of a gate decision. */
  readonly mode: 'shadow';
  readonly verdict: MutationVerdict;
  readonly reason:
    | MutationReason
    | 'diff-read-failed'
    | 'diff-too-large'
    | 'diff-malformed'
    | 'baseline-run-failed'
    | 'mutated-run-failed';
  readonly sourceSections: number;
  readonly binarySourceSections: number;
  readonly baseline: MutationProofTestRun | null;
  readonly mutated: MutationProofTestRun | null;
}

export interface RunMutationProofDependencies {
  readonly port: MutationProofPort;
}

const BASE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_TEST_COMMAND_LENGTH = 64;
const REQUEST_FIELDS = ['worktreePath', 'baseCommit', 'testCommand'] as const;

/** The declared fields and no other key. Only these three are ever read or passed on. */
function hasDeclaredShape(holder: object): boolean {
  const keys = Object.keys(holder);
  return (
    keys.length === REQUEST_FIELDS.length && REQUEST_FIELDS.every((field) => keys.includes(field))
  );
}

/** One bounded read of the request fields, never running a throwing getter outward. */
function readRequest(input: unknown): RunMutationProofRequest | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  try {
    const candidate = input as {
      readonly worktreePath?: unknown;
      readonly baseCommit?: unknown;
      readonly testCommand?: unknown;
    };
    if (!hasDeclaredShape(candidate)) {
      return null;
    }
    const worktreePath = candidate.worktreePath;
    const baseCommit = candidate.baseCommit;
    const testCommand = candidate.testCommand;
    if (typeof worktreePath !== 'string' || worktreePath.length === 0) {
      return null;
    }
    if (typeof baseCommit !== 'string' || !BASE_COMMIT_PATTERN.test(baseCommit)) {
      return null;
    }
    if (
      !Array.isArray(testCommand) ||
      testCommand.length === 0 ||
      testCommand.length > MAX_TEST_COMMAND_LENGTH
    ) {
      return null;
    }
    const command: string[] = [];
    for (let index = 0; index < testCommand.length; index += 1) {
      const entry: unknown = testCommand[index];
      if (typeof entry !== 'string' || entry.length === 0) {
        return null;
      }
      command.push(entry);
    }
    return { worktreePath, baseCommit, testCommand: command };
  } catch {
    return null;
  }
}

/** A checked copy of a run's declared fields, or null when either is not usable. */
function readRun(run: MutationProofTestRun): MutationProofTestRun | null {
  const { result, testCount } = run;
  if (result !== 'pass' && result !== 'fail' && result !== 'error' && result !== 'timeout') {
    return null;
  }
  return Number.isSafeInteger(testCount) && testCount >= 0 ? { result, testCount } : null;
}

interface FailureDetails {
  readonly sourceSections?: number;
  readonly binarySourceSections?: number;
  readonly baseline?: MutationProofTestRun | null;
  readonly mutated?: MutationProofTestRun | null;
}

/**
 * A binary source section stays in place in the reverted run, so a failure
 * there may come from it and not from the text change: that is never proof.
 */
function isolateTextChange(
  judgement: MutationJudgement,
  binarySourceSections: number,
): MutationJudgement {
  if (binarySourceSections > 0 && judgement.verdict === 'proves') {
    return { verdict: 'inconclusive', reason: 'binary-source-not-reverted' };
  }
  return judgement;
}

function inconclusive(
  reason: RunMutationProofResult['reason'],
  details: FailureDetails = {},
): RunMutationProofResult {
  return {
    mode: 'shadow',
    verdict: 'inconclusive',
    reason,
    sourceSections: details.sourceSections ?? 0,
    binarySourceSections: details.binarySourceSections ?? 0,
    baseline: details.baseline ?? null,
    mutated: details.mutated ?? null,
  };
}

export class RunMutationProofUseCase {
  constructor(private readonly deps: RunMutationProofDependencies) {}

  /** Generic entry point kept for callers that hold an untyped use case. */
  async execute(input: unknown): Promise<RunMutationProofResult> {
    return this.run(input);
  }

  async runMutationProof(request: RunMutationProofRequest): Promise<RunMutationProofResult> {
    return this.run(request);
  }

  private async run(input: unknown): Promise<RunMutationProofResult> {
    const request = readRequest(input);
    if (request === null) {
      return inconclusive('invalid-input');
    }
    const { worktreePath, baseCommit, testCommand } = request;

    let stage: 'diff' | 'baseline' | 'mutated' = 'diff';
    let sourceSections = 0;
    let binarySourceSections = 0;
    let baseline: MutationProofTestRun | null = null;
    try {
      const diffRead: MutationProofDiffRead = await this.deps.port.readDiff({
        worktreePath,
        baseCommit,
      });
      if (diffRead === null || typeof diffRead !== 'object' || diffRead.ok !== true) {
        return inconclusive('diff-read-failed');
      }
      const diff = diffRead.diff;
      const partitioned = partitionDiff(diff);
      if (!partitioned.ok) {
        if (partitioned.reason === 'too-large') {
          return inconclusive('diff-too-large');
        }
        if (partitioned.reason === 'malformed') {
          return inconclusive('diff-malformed');
        }
        return inconclusive('invalid-input');
      }

      sourceSections = partitioned.sourceSections;
      binarySourceSections = partitioned.binarySourceSections;
      if (sourceSections === 0 && binarySourceSections === 0) {
        return {
          mode: 'shadow',
          verdict: 'not-applicable',
          reason: 'no-source-change',
          sourceSections,
          binarySourceSections,
          baseline: null,
          mutated: null,
        };
      }
      if (sourceSections === 0) {
        return inconclusive('binary-source-only', { sourceSections, binarySourceSections });
      }

      stage = 'baseline';
      const baselineRead = await this.deps.port.runBaselineTests({
        worktreePath,
        baseCommit,
        diff,
        testCommand,
      });
      if (baselineRead === null || typeof baselineRead !== 'object' || baselineRead.ok !== true) {
        return inconclusive('baseline-run-failed', { sourceSections, binarySourceSections });
      }
      baseline = readRun(baselineRead.run);
      if (baseline === null) {
        return inconclusive('baseline-run-failed', { sourceSections, binarySourceSections });
      }
      if (baseline.result !== 'pass' || baseline.testCount === 0) {
        return {
          mode: 'shadow',
          ...judgeMutation(
            sourceSections,
            binarySourceSections,
            baseline.result,
            baseline.testCount,
            baseline.result,
            baseline.testCount,
          ),
          sourceSections,
          binarySourceSections,
          baseline,
          mutated: null,
        };
      }

      stage = 'mutated';
      const mutatedRead = await this.deps.port.runRevertedTests({
        worktreePath,
        baseCommit,
        diff,
        sourcePatch: partitioned.sourcePatch,
        testCommand,
      });
      if (mutatedRead === null || typeof mutatedRead !== 'object' || mutatedRead.ok !== true) {
        return inconclusive('mutated-run-failed', {
          sourceSections,
          binarySourceSections,
          baseline,
        });
      }
      const mutated = readRun(mutatedRead.run);
      if (mutated === null) {
        return inconclusive('mutated-run-failed', {
          sourceSections,
          binarySourceSections,
          baseline,
        });
      }

      return {
        mode: 'shadow',
        ...isolateTextChange(
          judgeMutation(
            sourceSections,
            binarySourceSections,
            baseline.result,
            baseline.testCount,
            mutated.result,
            mutated.testCount,
          ),
          binarySourceSections,
        ),
        sourceSections,
        binarySourceSections,
        baseline,
        mutated,
      };
    } catch {
      const reason =
        stage === 'diff'
          ? 'diff-read-failed'
          : stage === 'baseline'
            ? 'baseline-run-failed'
            : 'mutated-run-failed';
      return inconclusive(reason, { sourceSections, binarySourceSections, baseline, mutated: null });
    }
  }
}
