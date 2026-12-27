// The fixed instruction a frozen brief opens with when its attempt runs where every shell command is refused.

/** Whether the runner a seat is dispatched on lets it run shell commands. */
export type RunnerCommandMode = 'edit-only' | 'commands-allowed';

export const EDIT_ONLY_INSTRUCTION =
  'Use only your file reading, search and edit tools; run no shell command. ' +
  'One refused command ends the whole run without a result.';

/** No line starts with `## `, so the brief's own header lines stay in its header. */
const EDIT_ONLY_BLOCK =
  `${EDIT_ONLY_INSTRUCTION}\n` +
  'This comes before every other instruction in this brief. Where a step below asks for a command ' +
  '(yarn, git, grep, a test run, a commit), do not run it: the gate does that step after your edits.\n\n';

/** The manifest field that records the block. Only a brief the platform opened with it carries the field. */
export const EDIT_ONLY_MANIFEST_FIELD = { openingInstruction: 'edit-only' } as const;

/** The brief opening with the block. The brief's own text is never changed, also where it quotes the instruction. */
export function withEditOnlyInstruction(proseMarkdown: string): string {
  return EDIT_ONLY_BLOCK + proseMarkdown;
}

/** The authored brief of a frozen one: the block comes off only when the frozen manifest records it. */
export function withoutEditOnlyInstruction(proseMarkdown: string, manifest: Readonly<Record<string, unknown>>): string {
  return manifest['openingInstruction'] === EDIT_ONLY_MANIFEST_FIELD.openingInstruction && proseMarkdown.startsWith(EDIT_ONLY_BLOCK)
    ? proseMarkdown.slice(EDIT_ONLY_BLOCK.length)
    : proseMarkdown;
}
