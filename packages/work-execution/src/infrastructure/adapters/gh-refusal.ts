// Extracted refusal classifier shared by the attempt-bound ForgeActionAdapter
// and the repo-scoped merge path (DT6a). A call that did not reach the forge,
// and a limit, win over permission, permission over protection, protection over
// conflict. HTTP 403 alone is none of them; anything unrecognised is `other`.

import type { ForgeRefusalKind } from '../../domain/coordination-keys.js';

/** Texts of a call that did not reach the forge, or that it could not answer. They say nothing about a right or a rule. */
export const UNREACHED_NEEDLES: readonly string[] = [
  'error connecting to',
  'dial tcp',
  'connect: ',
  'could not resolve host',
  'tls handshake timeout',
  'http 500',
  'http 502',
  'http 503',
  'http 504',
];
/** Lower-case needles checked in this order: unreached, limit, then permission, then protection, then conflict. */
export const LIMIT_NEEDLES: readonly string[] = [
  'rate limit',
  'abuse detection',
  'http 429',
];
/** Texts that name a missing right. HTTP 403 is not one: the forge answers a limit with it too. */
export const PERMISSION_NEEDLES: readonly string[] = [
  'resource not accessible by integration',
  'resource not accessible by personal access token',
  'does not have the correct permissions',
  'must have admin rights',
  'must have write access',
  'must have push access',
  'saml enforcement',
  'permission denied',
  'bad credentials',
  'http 401',
  'gh auth login',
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
 * A text in double quotes on one line: the name of a check, a rule or a branch, or a request address. Such a name is
 * free text and can hold any of the words above; the message of `gh` or the forge stands around it.
 */
const QUOTED_NAME = /"[^"\n]*"/g;

/**
 * Classify a failed `gh` run by its whole output (plan AM4b). A call that did not
 * reach the forge, and a limit, win over permission, permission over protection, protection over conflict. HTTP
 * 403 alone is none of them; anything unrecognised is `other`, which means not
 * known and is never an approval. Quoted names are left out.
 */
export function classifyGhRefusal(stderr: string, stdout: string): ForgeRefusalKind {
  const text = (stderr + '\n' + stdout).replace(QUOTED_NAME, '""').toLowerCase();
  if ([...UNREACHED_NEEDLES, ...LIMIT_NEEDLES].some((needle) => text.includes(needle))) {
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
