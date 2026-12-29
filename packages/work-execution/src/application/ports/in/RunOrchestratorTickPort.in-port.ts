// Refined inbound contract for one orchestrator tick.
import type { OrchestratorTickOutcome } from '../out/OrchestratorTickJournalPort.out-port.js';

export interface RunOrchestratorTickRequest {
  readonly mode: 'shadow' | 'act';
  readonly input: unknown;
}

export interface RunOrchestratorTickResult {
  readonly tickId: string | null;
  readonly outcome: OrchestratorTickOutcome;
  readonly journal: 'written' | 'failed' | 'not-attempted';
  readonly attention: readonly string[];
  readonly seatId: string | null;
  readonly proposals: number;
  readonly accepted: number;
  readonly costUsd: number | null;
}

export interface RunOrchestratorTickPort {
  execute(request: RunOrchestratorTickRequest): Promise<RunOrchestratorTickResult>;
}
