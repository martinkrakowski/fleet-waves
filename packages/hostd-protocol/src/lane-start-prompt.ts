/**
 * The rules every lane session starts with, whatever its brief says. The brief files are ignored by git, so a
 * `git clean` that removes ignored files takes them too: with `-X`, an `-e` pattern adds to what is removed
 * instead of sparing it. The platform verifies both files, byte for byte, after the session has ended. The stash
 * is shared by every worktree of a clone.
 */
const WORKTREE_RULES = [
  'Rules for this worktree, whatever else you do:',
  '- Never run git clean, git stash or git reset, with any option.',
  '- Never change, remove or rewrite the brief files .lane/brief.md and .lane/brief-manifest.json: both are verified after you finish, and a copy you write yourself does not pass.',
  '- Leave ignored install and build output in place. It is not part of your change; a check that reports only such files is not a reason to clean.',
].join('\n');

/** The whole prompt a lane session is started with. The brief at `briefPath` is the task; the rules only protect the worktree. */
export function laneStartPrompt(briefPath: string): string {
  return `Read and execute ${briefPath}\n\n${WORKTREE_RULES}`;
}
