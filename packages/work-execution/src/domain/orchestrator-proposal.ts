/** Orchestrator proposal (pre-seeded type shape; the OT-POLICY-PARSER unit adds parseOrchestratorProposals). */
export type OrchestratorProposal =
  | { kind: 'dispatch'; lane: string; reason: string }
  | { kind: 'stop'; runId: string; reason: string }
  | { kind: 'resume'; runId: string; reason: string }
  | { kind: 'close'; workOrderId: string; as: 'stopped'; reason: string }
  | { kind: 'ackFinding'; id: string; reason: string }
  | { kind: 'escalateToOwner'; text: string; reason: string };
