import type { SetupDraft } from "../setup-draft";

/** What a settings step that edits the draft is given. A change stays in this tab. */
export type SetupStepProps = {
  readonly draft: SetupDraft;
  readonly onChange: (draft: SetupDraft) => void;
};
