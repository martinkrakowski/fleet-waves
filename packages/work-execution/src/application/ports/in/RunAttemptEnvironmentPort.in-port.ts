// Lane FC8J: per-attempt isolated-environment lifecycle through MicroVmDriverPort.
/**
 * Drives one attempt's isolated environment through its full lifecycle with
 * the injected `MicroVmDriverPort`: a fresh implementation environment
 * (create -> injectWorktree -> seal -> optional runWork -> destroy) and a
 * fresh, distinct gate environment (create -> injectWorktree -> seal ->
 * runGate -> destroy), each destroyed in a guaranteed `finally`. Every
 * failure is a typed refusal with a fixed reason, never a throw, and no
 * rejected value is ever echoed. This port runs against the fake driver in
 * tests only; a green run there is NOT evidence of isolation.
 */

import type { MicroVmIsolation } from '../out/MicroVmDriverPort.out-port.js';

/** The fixed disclaimer carried by every result: a green run against the fake
 * driver is NOT evidence of isolation. The driver under test is an in-memory
 * fake; no process, kernel or host boundary has been exercised, and no result
 * of this port may be read as a verified isolation claim.
 */
export const DISCLAIMER =
  'A green run against the fake driver is NOT evidence of isolation: the environment under test is an in-memory fake, no host or kernel boundary was exercised, and no result of this port may be read as a verified isolation claim.';

/** The declared, non-verified isolation label: this result says which label
 * the driver declared, never that the environment is isolated or sandboxed.
 */
export type DeclaredIsolationLabel = { readonly source: 'declared'; readonly label: 'fake-driver' };

export interface RunAttemptEnvironmentRequest {
  readonly attemptId: string;
  readonly worktreeRef: string;
  readonly isolation: MicroVmIsolation;
  readonly nowIso: string;
}

export type RunAttemptEnvironmentFailureReason =
  | 'invalid-input'
  | 'invalid-attempt-id'
  | 'invalid-worktree-ref'
  | 'unsupported-isolation'
  | 'invalid-now-iso'
  | 'unavailable'
  | 'create-failed'
  | 'inject-failed'
  | 'seal-failed'
  | 'gate-failed'
  | 'environment-id-reused';

export type RunAttemptEnvironmentResult =
  | {
      readonly ok: true;
      readonly attemptId: string;
      readonly implementationEnvironmentId: string;
      readonly gateEnvironmentId: string;
      readonly isolation: DeclaredIsolationLabel;
      readonly disclaimer: typeof DISCLAIMER;
    }
  | {
      readonly ok: false;
      readonly reason: RunAttemptEnvironmentFailureReason;
      readonly isolation: DeclaredIsolationLabel;
      readonly disclaimer: typeof DISCLAIMER;
    };

export interface RunAttemptEnvironmentPort {
  runAttemptEnvironment(request: RunAttemptEnvironmentRequest): Promise<RunAttemptEnvironmentResult>;
}
