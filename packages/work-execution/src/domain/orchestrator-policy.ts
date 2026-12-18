/** Orchestrator proposal policy (pre-seeded type shapes; the OT-DOMAIN-POLICY unit adds evaluateProposals). */
export interface OrchestratorTickCaps { dispatch: number; stop: number; resume: number; close: number; ack: number; escalate: number }
export interface OrchestratorVerdict { index: number; accepted: boolean; code: string }
