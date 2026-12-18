// @generated outbound contract scaffold — refine before implementation.
/** See this context's contracts registry in manifest.yaml. */
export interface OrchestratorModelUsage { inputTokens: number | null; outputTokens: number | null; costUsd: number | null; durationMs: number }
export type OrchestratorModelUnavailableReason = 'quota' | 'timeout' | 'transport' | 'empty' | 'refused';
export type OrchestratorModelResult =
  | { kind: 'answered'; seatId: string; text: string; usage: OrchestratorModelUsage }
  | { kind: 'unavailable'; seatId: string; reason: OrchestratorModelUnavailableReason };
export interface OrchestratorModelPort { readonly seatId: string; ask(request: { tickId: string; prompt: string; snapshotText: string; timeoutMs: number }): Promise<OrchestratorModelResult> }
