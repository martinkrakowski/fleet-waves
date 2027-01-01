/**
 * What a CI fix round is told when the failed checks ran on the branch merged with a newer base branch. Pure.
 *
 * The forge checks a pull request on a merge commit of its base branch and its head. When the base branch moved after
 * the unit started, a test can fail there and pass in the worktree. The section names that merge commit, the files the
 * base branch brings with it and how to look at them. It changes no tree and no head.
 */

import { isRenderableHandoverPath } from './lane-run-handover.js';

export const MERGED_TREE_SECTION_HEADING = '## The failed checks ran on a merged tree';
/** At most this many files are named. */
export const MAX_MERGED_TREE_PATHS = 40;
/** The named files take at most this many characters; renderable paths are ASCII, so these are bytes too. */
const MAX_MERGED_TREE_PATH_CHARS = 2048;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export interface MergedTreeInput {
  /** The forge's merge commit of the pull request. */
  readonly mergeCommit: string;
  /** Its first parent: the commit of the base branch. */
  readonly baseCommit: string;
  /** The files that differ between the pull request's head and the merge commit. */
  readonly changedPaths: readonly string[];
  /** The unit's own paths: files of the same workspaces are named first. */
  readonly ownedPaths: readonly string[];
  /** The worktree already holds uncommitted edits from the previous seat. */
  readonly uncommittedHandover?: boolean;
}

/** The merge commit is the one the forge had when the brief was written. */
const MERGE_COMMIT_MOMENT_NOTE =
  "This is the forge's merge commit from when this brief was written. The base branch may have moved while the checks ran, so they can have run on an earlier merge commit.";

/** The instructions for a clean worktree: the merged files go in, the test runs, they come out again. */
const CLEAN_WORKTREE_LINES = (mergeCommit: string): readonly string[] => [
  'To see the failure, before your first edit, put the merged files into the clean worktree, run the failing test, and take them out again with the second command:',
  '```',
  `git diff --binary HEAD ${mergeCommit} | git apply`,
  `git diff --binary HEAD ${mergeCommit} | git apply -R`,
  '```',
  '`git status --porcelain` must be empty before you edit. Never merge the base branch and never commit its files.',
];

/** The instructions for a worktree that already holds uncommitted work: the merged files are read, never applied. */
const DIRTY_WORKTREE_LINES = (mergeCommit: string): readonly string[] => [
  'This worktree already holds uncommitted edits from the previous seat. Do not run `git apply` over them and do not discard them.',
  `Inspect what the base branch changed with \`git diff HEAD ${mergeCommit} -- <file>\`, finish the uncommitted work, and commit it.`,
  'Never merge the base branch and never commit its files.',
];

/** The first two segments, which name a workspace of this kind of repository. */
function workspaceOf(path: string): string {
  return path.split('/').slice(0, 2).join('/');
}

/** The renderable files, those in the unit's workspaces first, within both bounds. */
function namedPathsOf(input: MergedTreeInput): readonly string[] {
  const own = new Set(input.ownedPaths.map(workspaceOf));
  const renderable = input.changedPaths.filter(isRenderableHandoverPath);
  const ordered = [
    ...renderable.filter((path) => own.has(workspaceOf(path))),
    ...renderable.filter((path) => !own.has(workspaceOf(path))),
  ];
  const named: string[] = [];
  let chars = 0;
  for (const path of ordered.slice(0, MAX_MERGED_TREE_PATHS)) {
    chars += path.length + 1;
    if (chars > MAX_MERGED_TREE_PATH_CHARS) {
      break;
    }
    named.push(path);
  }
  return named;
}

/** The lines of the section, or null when there is nothing to tell or a commit is not a full id. */
export function mergedTreeSectionOf(input: MergedTreeInput): readonly string[] | null {
  const { mergeCommit, baseCommit } = input;
  if (!COMMIT_PATTERN.test(mergeCommit) || !COMMIT_PATTERN.test(baseCommit) || input.changedPaths.length === 0) {
    return null;
  }
  const named = namedPathsOf(input);
  const more = input.changedPaths.length - named.length;
  return [
    MERGED_TREE_SECTION_HEADING,
    '',
    `The checks did not run on this branch alone. They ran on this branch merged with a newer base branch (${baseCommit}), so a test that fails there can pass here.`,
    `The merged tree is commit ${mergeCommit}. Git can read it in this worktree. The base branch brings these files with it:`,
    MERGE_COMMIT_MOMENT_NOTE,
    '```',
    ...named,
    ...(more > 0 ? [`… and ${more} more files`] : []),
    '```',
    'Read what changed in a file, before you look for another cause:',
    '```',
    `git diff HEAD ${mergeCommit} -- <file>`,
    '```',
    // The clean worktree and the dirty one need different instructions: the
    // commands that put the merged files into the worktree would overwrite the
    // uncommitted work of the previous seat.
    ...(input.uncommittedHandover === true ? DIRTY_WORKTREE_LINES(mergeCommit) : CLEAN_WORKTREE_LINES(mergeCommit)),
    'The gate runs on this branch alone and the checks run on the merged tree, so the fix must pass in both. Do not write a value that is right in only one of them: where a test holds a copy of a list, read the list from its source instead. If one fix cannot pass in both, change nothing for it and say so in your final message.',
  ];
}
