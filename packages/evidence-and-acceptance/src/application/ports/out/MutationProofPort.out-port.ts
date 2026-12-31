/**
 * MutationProofPort is the evidence context's outbound contract for a shadow
 * mutation proof: read a worktree diff, run the baseline tests, and run the
 * tests with the source patch reverted in an isolated workspace. The caller's
 * worktree is never mutated.
 */

import type { MutationRunResult } from '../../../domain/mutation-proof.js';

export interface MutationProofTestRun {
  readonly result: MutationRunResult;
  readonly testCount: number;
}

export type MutationProofDiffRead =
  | { readonly ok: true; readonly diff: string }
  | { readonly ok: false; readonly reason: string };

export type MutationProofRunRead =
  | { readonly ok: true; readonly run: MutationProofTestRun }
  | { readonly ok: false; readonly reason: string };

export interface MutationProofPort {
  readDiff(request: {
    readonly worktreePath: string;
    readonly baseCommit: string;
  }): Promise<MutationProofDiffRead>;
  runBaselineTests(request: {
    readonly worktreePath: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
  runRevertedTests(request: {
    readonly worktreePath: string;
    readonly sourcePatch: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
}
