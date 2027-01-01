// Extracted refusal classifier shared by the attempt-bound ForgeActionAdapter
// and the repo-scoped merge path (DT6a). A limit wins over permission,
// permission over protection, protection over conflict, and HTTP 403 alone is
// none of them; an authentication failure that names no missing right is
// `other` too. Anything unrecognised is `other`.

import type { ForgeRefusalKind } from '../../domain/coordination-keys.js';

/** Lower-case needles checked in this order: limit, then permission, then protection, then conflict. */
export const LIMIT_NEEDLES: readonly string[] = [
  'rate limit',
  'abuse detection',
  'http 429',
];
/** Lower-case texts naming a missing right; login and credential hints are not one. */
export const PERMISSION_NEEDLES: readonly string[] = [
  'resource not accessible by integration',
  'resource not accessible by personal access token',
  'does not have the correct permissions',
  'must have admin rights',
  'must have write access',
  'must have push access',
  'permission denied',
  'saml enforcement',
];
export const PROTECTION_NEEDLES: readonly string[] = [
  'base branch policy prohibits the merge',
  'required status check',
  'approving review',
  'review is required',
  'repository rule violation',
  'protected branch',
  'branch protection',
];
export const CONFLICT_NEEDLES: readonly string[] = [
  'merge commit cannot be cleanly created',
  'merge conflict',
  'has conflicts',
];

/**
 * Classify a failed `gh` run by its whole output (plan AM4b). A limit wins
 * over permission, permission over protection, protection over conflict, and
 * HTTP 403 alone is none of them; an authentication failure that names no
 * missing right is `other` too. Anything unrecognised is `other`.
 */
export function classifyGhRefusal(stderr: string, stdout: string): ForgeRefusalKind {
  const text = (stderr + '\n' + stdout).toLowerCase();
  if (LIMIT_NEEDLES.some((needle) => text.includes(needle))) {
    return 'other';
  }
  if (PERMISSION_NEEDLES.some((needle) => text.includes(needle))) {
    return 'permission';
  }
  if (PROTECTION_NEEDLES.some((needle) => text.includes(needle))) {
    return 'protection';
  }
  if (CONFLICT_NEEDLES.some((needle) => text.includes(needle))) {
    return 'conflict';
  }
  return 'other';
}
