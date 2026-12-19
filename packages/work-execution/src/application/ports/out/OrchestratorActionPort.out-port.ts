// @generated outbound contract scaffold — refine before implementation.
/** See this context's contracts registry in manifest.yaml. */
import type { OrchestratorProposal } from '../../../domain/orchestrator-proposal.js';
export type OrchestratorActionResult = 'queued' | 'applied' | 'refused' | 'not-wired' | 'failed' | 'already-applied';
export interface OrchestratorActionPort { apply(request: { tickId: string; index: number; proposal: OrchestratorProposal }): Promise<OrchestratorActionResult> }
