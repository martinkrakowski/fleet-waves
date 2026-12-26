/**
 * RunnerPreflightPort (C4): a zero-slot health probe of one (host, runner kind) pair. It holds no
 * reservation and dispatches nothing. It answers with a verdict and never throws; the caller still
 * bounds it with a time limit, because a probe that hangs must not stall a pass.
 */
import type { PreflightPurpose, PreflightVerdict, RunnerPair } from '../../../domain/runner-preflight.js';

export interface RunnerPreflightPort {
  /** The pairs this driver may admit to: each lane-runner host with its runner kind. */
  pairs(): readonly RunnerPair[];
  /** Probe one pair: the runner endpoint answers, the runner CLI loads where one applies, reserve capacity is consistent. */
  probe(pair: RunnerPair, purpose?: PreflightPurpose): Promise<PreflightVerdict>;
}
