// F223B-B5: read-only fact for the adopted-entry carry path (decision 9).
/**
 * ForgeRulesetReadPort reports whether the forge requires a base branch's
 * pull requests to be up to date before merging. Read-only. `true` means a
 * strict rule is known; `false` is returned only when the rules read is clean
 * and classic branch protection is known not to be strict; every other
 * outcome is `'unknown'`, which a caller must treat as "may be strict".
 *
 * Evaluate-mode rulesets are neither returned by the forge's active-rules
 * endpoint nor enforced by the forge, so an evaluate-only strict ruleset
 * yields `false` (accepted owner decision).
 */

export interface ForgeRulesetReadRequest {
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly baseBranch: string;
  /** Budget rule: every forge call takes min(timeoutMs, deadlineIso - now). */
  readonly deadlineIso: string;
}

export type ForgeRulesetUnknownReason =
  | 'rules-unreadable'
  | 'rules-malformed'
  | 'rules-truncated'
  | 'protection-unreadable'
  | 'protection-malformed'
  | 'budget-exhausted'
  | 'forge-timeout';

export type ForgeRulesetReadResult =
  | {
      readonly status: 'read';
      readonly branchUpToDateRequired: boolean | 'unknown';
      readonly reason?: ForgeRulesetUnknownReason;
    }
  | {
      readonly status: 'refused';
      readonly reason: 'invalid-request' | 'invalid-deadline' | 'budget-exhausted' | 'not-configured';
    };

export interface ForgeRulesetReadPort {
  readBranchUpToDateRequired(request: ForgeRulesetReadRequest): Promise<ForgeRulesetReadResult>;
}
