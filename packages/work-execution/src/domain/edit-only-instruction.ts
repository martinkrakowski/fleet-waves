// The fixed instruction a frozen brief opens with when its attempt runs where every shell command is refused.

/** Whether the runner of a host lets a seat run shell commands. */
export type RunnerCommandMode = 'edit-only' | 'commands-allowed';

export const EDIT_ONLY_INSTRUCTION =
  'Use only your file reading, search and edit tools; run no shell command. ' +
  'One refused command ends the whole run without a result.';

/** No line starts with `## `, so the brief's own header lines stay in its header. */
const EDIT_ONLY_BLOCK =
  `${EDIT_ONLY_INSTRUCTION}\n` +
  'This comes before every other instruction in this brief. Where a step below asks for a command ' +
  '(yarn, git, grep, a test run, a commit), do not run it: the gate does that step after your edits.\n\n';

/** The brief without the block it opens with; any other text is returned unchanged. */
export function withoutEditOnlyInstruction(proseMarkdown: string): string {
  return proseMarkdown.startsWith(EDIT_ONLY_BLOCK) ? proseMarkdown.slice(EDIT_ONLY_BLOCK.length) : proseMarkdown;
}

/** The brief opening with the block. A copy of the instruction in the brief's own text is taken out, so it is there once. */
export function withEditOnlyInstruction(proseMarkdown: string): string {
  return EDIT_ONLY_BLOCK + withoutEditOnlyInstruction(proseMarkdown).replaceAll(EDIT_ONLY_INSTRUCTION, '');
}
