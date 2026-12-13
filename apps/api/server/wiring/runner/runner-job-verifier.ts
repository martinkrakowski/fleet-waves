// Job-token verifier over the lease store. Every refusal is "unknown"; it never throws.
import type { JobTokenAuthResult, JobTokenVerifierPort } from "./runner-credentials.js";
import { getLeaseStore, type LeaseStore } from "./runner-leases.js";

const UNKNOWN: JobTokenAuthResult = { ok: false, reason: "unknown" };

export function createJobTokenVerifier(store: () => LeaseStore = getLeaseStore): JobTokenVerifierPort {
  return {
    verify(token: string, jobId: string): JobTokenAuthResult {
      try {
        return store().verifyToken(token, jobId) ? { ok: true } : UNKNOWN;
      } catch {
        return UNKNOWN;
      }
    },
  };
}
