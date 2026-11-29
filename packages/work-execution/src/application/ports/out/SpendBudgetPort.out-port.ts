// Outbound contract: the provider spend cap check (CL2). Refined from the
// spend ledger domain: a check is a pure verdict for a NEW first pass, never
// a kill of running work. Nothing carries a path, file content or an error
// message.
/**
 * SpendBudgetPort: check one provider against its configured monthly cap,
 * metered from the spend ledger for the UTC month of `nowIso`. A provider
 * with no configured budget is allowed without reading the ledger. A spend
 * at or above the cap is `budget-exhausted`; a ledger that cannot be read,
 * throws or answers malformed, or an invalid input, is `budget-unknown` —
 * never `allowed`. Port implementations never throw: every failure is a
 * typed refusal.
 */

import type { ProviderBudgetDecision } from '../../../domain/spend-ledger.js';

export interface SpendBudgetCheckInput {
  readonly provider: string;
  /** The canonical UTC instant the check is made at; its month selects the ledger file. */
  readonly nowIso: string;
}

export interface SpendBudgetPort {
  checkProvider(input: SpendBudgetCheckInput): Promise<ProviderBudgetDecision>;
}
