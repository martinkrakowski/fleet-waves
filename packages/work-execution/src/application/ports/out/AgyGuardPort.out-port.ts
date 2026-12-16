/**
 * AgyGuardPort is the outbound contract for checking, on the agy lane host,
 * that the pinned hashes of the agy runner scripts still hold. The answer is
 * one outcome and a fixed reason word: guard output, the host alias and the
 * command are never part of it. A changed or failed check is a security stop;
 * callers never retry it and never route around it.
 */

/** One completed check: clean, or a named non-clean outcome with a fixed reason. */
export type AgyGuardCheckResult =
  | { readonly outcome: 'clean' }
  | { readonly outcome: 'busy' | 'changed' | 'unavailable'; readonly reason: string };

/** Check the pinned hashes once, fail closed; `check` never throws. */
export interface AgyGuardPort {
  check(): Promise<AgyGuardCheckResult>;
}
