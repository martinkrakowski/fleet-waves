/**
 * MutationProofPort is the evidence context's outbound contract for a shadow
 * mutation proof: read a worktree diff, run the baseline tests, and run the
 * tests with the source patch reverted.
 *
 * What an implementation must guarantee:
 *
 * - Isolation: both test runs execute in a private copy made for that one call.
 *   The implementation only ever reads the caller's worktree and gives the
 *   test command no path of it.
 * - Binding: each run names the exact `diff` that `readDiff` returned. Before
 *   running, the implementation reads the diff of its private copy against
 *   `baseCommit` in the same way and refuses (`ok: false`) unless the two are
 *   identical. A worktree that changed since the read is refused, not judged.
 * - Independence: nothing is remembered between calls. Overlapping proofs of
 *   one worktree never share a copy, a diff or a result.
 *
 * What it does not guarantee: a sandbox. The test command is trusted to be
 * honest and may be wrong; it writes the report itself. An answer is a
 * measurement for shadow use and must not decide a gate.
 */

import type { MutationRunResult } from '../../../domain/mutation-proof.js';

/** One finished attempt to run the test command. */
export interface MutationProofTestRun {
  /**
   * - `pass`: the test runner completed and reported no failed test.
   * - `fail`: the test runner completed and reported at least one failed test.
   * - `error`: anything else that ended, such as a build or load error, a crash
   *   or a report that cannot be read. A non-zero exit alone is never `fail`.
   * - `timeout`: the run was stopped at its time limit.
   */
  readonly result: MutationRunResult;
  /**
   * The number of tests really executed, passed and failed; skipped or only
   * collected tests do not count. 0 when none ran or the number is not known.
   */
  readonly testCount: number;
}

export type MutationProofDiffRead =
  | { readonly ok: true; readonly diff: string }
  | { readonly ok: false; readonly reason: string };

export type MutationProofRunRead =
  | { readonly ok: true; readonly run: MutationProofTestRun }
  | { readonly ok: false; readonly reason: string };

/**
 * A reverted run, or why there is none. `source-patch-not-reverted`: the patch
 * did not revert cleanly and completely, so no test was started.
 * `run-refused`: every other reason, such as a changed worktree.
 */
export type MutationProofRevertedRunRead =
  | { readonly ok: true; readonly run: MutationProofTestRun }
  | { readonly ok: false; readonly reason: 'source-patch-not-reverted' | 'run-refused' };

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
   * A patch that does not revert cleanly and completely is answered with
   * `source-patch-not-reverted`, never with a run of a partly reverted copy.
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
  }): Promise<MutationProofRevertedRunRead>;
}
