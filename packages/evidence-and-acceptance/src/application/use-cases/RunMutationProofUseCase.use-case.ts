/**
 * RunMutationProofUseCase (SX23a): shadow-mode orchestration of the pure
 * mutation-proof rules. It reads the worktree diff, partitions it into source
 * and test sections, runs the baseline tests and the tests with the source
 * patch reverted through MutationProofPort, and returns a typed outcome. It
 * never mutates the caller's worktree and never throws: a refused or throwing
 * port step reads as inconclusive with that step's reason.
 */

import {
  judgeMutation,
  partitionDiff,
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
const MAX_WORKTREE_PATH_LENGTH = 4096;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** An absolute, normalised, non-root worktree path with no control characters. */
function isWorktreePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_WORKTREE_PATH_LENGTH ||
    !value.startsWith('/') ||
    value === '/' ||
    value.includes('//') ||
    value.endsWith('/') ||
    hasControlCharacter(value)
  ) {
    return false;
  }
  const segments = value.slice(1).split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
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
    const keys = Object.keys(candidate);
    if (
      keys.some(
        (key) => key !== 'worktreePath' && key !== 'baseCommit' && key !== 'testCommand',
      )
    ) {
      return null;
    }
    const worktreePath = candidate.worktreePath;
    const baseCommit = candidate.baseCommit;
    const testCommand = candidate.testCommand;
    if (!isWorktreePath(worktreePath)) {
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

interface FailureDetails {
  readonly sourceSections?: number;
  readonly binarySourceSections?: number;
  readonly baseline?: MutationProofTestRun | null;
  readonly mutated?: MutationProofTestRun | null;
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
      if (diffRead === null || typeof diffRead !== 'object' || !diffRead.ok) {
        return inconclusive('diff-read-failed');
      }
      const headCommit = diffRead.headCommit;
      if (typeof headCommit !== 'string' || !BASE_COMMIT_PATTERN.test(headCommit)) {
        return inconclusive('diff-read-failed');
      }

      const partitioned = partitionDiff(diffRead.diff);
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
        headCommit,
        testCommand,
      });
      if (baselineRead === null || typeof baselineRead !== 'object' || !baselineRead.ok) {
        return inconclusive('baseline-run-failed', { sourceSections, binarySourceSections });
      }
      baseline = baselineRead.run;

      if (
        baseline === null ||
        typeof baseline !== 'object' ||
        baseline.result !== 'pass' ||
        !Number.isSafeInteger(baseline.testCount) ||
        baseline.testCount <= 0
      ) {
        const baselineResult = baseline !== null && typeof baseline === 'object' ? baseline.result : 'error';
        const baselineCount =
          baseline !== null &&
          typeof baseline === 'object' &&
          Number.isSafeInteger(baseline.testCount) &&
          baseline.testCount > 0
            ? baseline.testCount
            : 0;
        const judgement = judgeMutation(
          sourceSections,
          binarySourceSections,
          baselineResult,
          baselineCount,
          baselineResult,
          baselineCount,
        );
        return {
          mode: 'shadow',
          ...judgement,
          sourceSections,
          binarySourceSections,
          baseline: baseline !== null && typeof baseline === 'object' ? baseline : null,
          mutated: null,
        };
      }

      stage = 'mutated';
      const mutatedRead = await this.deps.port.runRevertedTests({
        worktreePath,
        headCommit,
        sourcePatch: partitioned.sourcePatch,
        testCommand,
      });
      if (mutatedRead === null || typeof mutatedRead !== 'object' || !mutatedRead.ok) {
        return inconclusive('mutated-run-failed', {
          sourceSections,
          binarySourceSections,
          baseline,
        });
      }
      const mutated: MutationProofTestRun = mutatedRead.run;
      if (mutated === null || typeof mutated !== 'object') {
        return inconclusive('mutated-run-failed', {
          sourceSections,
          binarySourceSections,
          baseline,
        });
      }

      return {
        mode: 'shadow',
        ...judgeMutation(
          sourceSections,
          binarySourceSections,
          baseline.result,
          baseline.testCount,
          mutated.result,
          mutated.testCount,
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
