/**
 * AgyGuardPort is the outbound contract for checking, on the agy lane host,
 * that its guard still passes: the pinned hashes of the agy runner scripts
 * hold and nothing is left of an earlier lane. The answer is one outcome, a
 * fixed reason word and bounded evidence (exit code, duration, closed check
 * codes): guard output, the host alias and the command are never part of it.
 * A changed check is a security stop; callers never retry it and never route
 * around it.
 */

import type { AgyGuardEvidence } from '../../../domain/agy-guard-check.js';

/**
 * One completed check: clean, or a named non-clean outcome with a fixed
 * reason. `changed` means the guard ran and did not pass, whichever of its
 * checks failed; the evidence says which.
 */
export type AgyGuardCheckResult =
  | { readonly outcome: 'clean'; readonly evidence?: AgyGuardEvidence }
  | {
      readonly outcome: 'busy' | 'changed' | 'unavailable';
      readonly reason: string;
      readonly evidence?: AgyGuardEvidence;
    };

/** Run the guard once, fail closed; `check` never throws. */
export interface AgyGuardPort {
  check(): Promise<AgyGuardCheckResult>;
}
