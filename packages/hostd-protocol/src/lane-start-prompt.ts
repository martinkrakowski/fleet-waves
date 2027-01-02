/**
 * The whole prompt a lane session is started with. The brief at `briefPath` is the task; the rules only protect the
 * worktree and its commit messages, whatever the brief says. The manifest is the brief's `-manifest.json` sibling, as the platform reads it.
 *
 * The brief files are ignored by git, so a `git clean` that removes ignored files takes them too: with `-X`, an `-e`
 * pattern adds to what is removed instead of sparing it. The platform verifies both files, byte for byte, after the
 * session has ended. The stash is shared by every worktree of a clone.
 */
export function laneStartPrompt(briefPath: string): string {
  const manifestPath = briefPath.replace(/\.md$/, '-manifest.json');
  return [
    `Read and execute ${briefPath}`,
    '',
    'Rules for this worktree, whatever else you do:',
    '- Never run git clean or git stash, with any option, and never run git reset --hard. To correct or join your own commits, git reset --soft and git commit --amend are allowed.',
    `- Never change, remove or rewrite the brief files ${briefPath} and ${manifestPath}: both are verified after you finish, and a copy you write yourself does not pass.`,
    '- Write no Co-Authored-By line, no Claude-Session line, no "Generated with" line and no session link in a commit message.',
    '- Leave ignored install and build output in place. It is not part of your change; a check that reports only such files is not a reason to clean.',
  ].join('\n');
}
