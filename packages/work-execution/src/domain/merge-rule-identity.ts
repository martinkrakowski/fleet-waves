export interface MergeIdentityInput {
  readonly entryTier: 0 | 1 | 2;
  readonly entryBase: string;
  readonly labels: readonly string[] | null;
  readonly draft: boolean | null;
  readonly fromFork: boolean | null;
  readonly baseBranch: string | null;
}

/** Why a pull request no longer agrees with its queue entry, in the order they are named. */
export const MERGE_IDENTITY_REASONS = ['from-fork', 'draft', 'tier-unlabelled', 'tier-ambiguous', 'tier-mismatch', 'base-changed'] as const;
export type MergeIdentityReason = (typeof MERGE_IDENTITY_REASONS)[number];

export type MergeIdentityResult =
  | { readonly outcome: 'pass' }
  | { readonly outcome: 'refuse'; readonly reasons: readonly MergeIdentityReason[] }
  | { readonly outcome: 'undecided' };

/** Count tier labels regardless of prefix casing; only the canonical label matches a tier. */
const TIER_LABEL_PREFIX = /^tier:/i;

function tierReason(labels: readonly string[], entryTier: 0 | 1 | 2): MergeIdentityReason | null {
  const tierLabels = labels.filter((label) => TIER_LABEL_PREFIX.test(label));
  if (tierLabels.length === 0) {
    return 'tier-unlabelled';
  }
  if (tierLabels.length > 1) {
    return 'tier-ambiguous';
  }
  return tierLabels[0] === `tier:${entryTier}` ? null : 'tier-mismatch';
}

export function evaluateMergeIdentity(input: MergeIdentityInput): MergeIdentityResult {
  const { entryTier, entryBase, labels, draft, fromFork, baseBranch } = input;
  if (labels === null || draft === null || fromFork === null || baseBranch === null) {
    return { outcome: 'undecided' };
  }
  const tier = tierReason(labels, entryTier);
  const holds = (reason: MergeIdentityReason): boolean =>
    (reason === 'from-fork' && fromFork) || (reason === 'draft' && draft) || reason === tier ||
    (reason === 'base-changed' && baseBranch !== entryBase);
  const reasons = MERGE_IDENTITY_REASONS.filter(holds);
  return reasons.length === 0 ? { outcome: 'pass' } : { outcome: 'refuse', reasons };
}
