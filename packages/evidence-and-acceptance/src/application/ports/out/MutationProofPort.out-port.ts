/**
 * MutationProofPort is the evidence context's outbound contract for a shadow
 * mutation proof: read a worktree diff, run the baseline tests, and run the
 * tests with the source patch reverted.
 *
 * What an implementation must guarantee:
 *
 * - Isolation: both test runs execute in a private copy made for that one call.
 *   The caller's worktree is only ever read, whatever the test command writes.
 * - Binding: each run names the exact `diff` that `readDiff` returned. Before
 *   running, the implementation reads the diff of its private copy against
 *   `baseCommit` in the same way and refuses (`ok: false`) unless the two are
 *   identical. A worktree that changed since the read is refused, not judged.
 * - Independence: nothing is remembered between calls. Overlapping proofs of
 *   one worktree never share a copy, a diff or a result.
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
  /**
   * Read the colourless `git diff` of the worktree's content against the base.
   * It must identify that content: full blob ids (`--full-index`), so that a
   * binary edit shows too, and a refusal when untracked, non-ignored files
   * exist that the diff does not show.
   */
  readDiff(request: {
    readonly worktreePath: string;
    readonly baseCommit: string;
  }): Promise<MutationProofDiffRead>;
  /** Run the tests in a private copy whose content is exactly `diff` on `baseCommit`. */
  runBaselineTests(request: {
    readonly worktreePath: string;
    readonly baseCommit: string;
    readonly diff: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
  /**
   * Run the tests in a private copy whose content is exactly `diff` on
   * `baseCommit`, after reverting `sourcePatch` there.
   *
   * `sourcePatch` is the text source part of `diff`. A binary source edit has
   * no patch to revert and stays in place.
   */
  runRevertedTests(request: {
    readonly worktreePath: string;
    readonly baseCommit: string;
    readonly diff: string;
    readonly sourcePatch: string;
    readonly testCommand: readonly string[];
  }): Promise<MutationProofRunRead>;
}
