/**
 * MutationProofPort is the evidence context's outbound contract for a shadow
 * mutation proof: read a worktree diff, run the baseline tests, and run the
 * tests with the source patch reverted in an isolated workspace. The caller's
 * worktree is never mutated.
 *
 * A diff read is pinned to the exact candidate head it was taken at: it returns
 * that head id, every test run names the same head id, and an implementation
 * must refuse a run whose worktree no longer matches it (or whose diff no
 * longer matches the read) rather than execute against a changed worktree.
 */

import type { MutationRunResult } from '../../../domain/mutation-proof.js';

export interface MutationProofTestRun {
  readonly result: MutationRunResult;
  readonly testCount: number;
}

export type MutationProofDiffRead =
  | { readonly ok: true; readonly diff: string; readonly headCommit: string }
  | { readonly ok: false; readonly reason: string };

export type MutationProofRunRead =
  | { readonly ok: true; readonly run: MutationProofTestRun }
  | { readonly ok: false; readonly reason: string };

export interface MutationProofPort {
  /** Read the diff against the base and the exact candidate head it was taken at. */
  readDiff(request: {
    readonly worktreePath: string;
    readonly baseCommit: string;
  }): Promise<MutationProofDiffRead>;
  /** Run baseline tests at exactly `headCommit`, the head returned by `readDiff`. */
  runBaselineTests(request: {
    readonly worktreePath: string;
    readonly headCommit: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
  /**
   * Run reverted tests in an isolated workspace at exactly `headCommit`.
   *
   * `sourcePatch` carries the text source sections only: a binary source
   * section has no patch to revert and stays in place in the isolated
   * workspace, so a run that fails may be the binary edit rather than the
   * text change.
   */
  runRevertedTests(request: {
    readonly worktreePath: string;
    readonly headCommit: string;
    readonly sourcePatch: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
}
