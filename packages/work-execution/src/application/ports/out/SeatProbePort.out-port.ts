/**
 * SeatProbePort is the outbound contract for one seat-health probe: a single
 * trivial session on the seat key's own host, started and stopped at once.
 * A status check is not a probe: it makes no provider call. Only a session
 * that started and whose stop was confirmed proves the seat answers.
 */

import type { ProviderRefusalCode } from "../../../domain/park-causes.js";

export interface ProbeSeatKeyRequest {
  /** The installation host the seat key lives on. */
  readonly host: string;
  readonly model: string;
  readonly variant?: string;
  readonly agent?: string;
}

/** What a probe says about the directory it worked in, whatever its outcome. */
export interface ProbeSeatKeyFootprint {
  /**
   * The probe directory that is, or may be, still on the host: a session may
   * be live in it, its creation was not confirmed, or its removal was not.
   * Absent when nothing of the probe is left.
   */
  readonly directoryLeft?: string;
}

/**
 * `started` means a session started AND its stop was confirmed. `refused`
 * carries the provider's own closed refusal code. Everything else — no
 * runner, no executor, no usable directory, a throw, a timeout, an
 * unconfirmed stop — is `unknown`, never a guess.
 */
export type ProbeSeatKeyResult = ProbeSeatKeyFootprint &
  (
    | { readonly outcome: "started" }
    | { readonly outcome: "refused"; readonly code: ProviderRefusalCode }
    | { readonly outcome: "unknown" }
  );

export interface SeatProbePort {
  /** Run one probe against the named host's seat. Never rejects. */
  probe(request: ProbeSeatKeyRequest): Promise<ProbeSeatKeyResult>;
}
