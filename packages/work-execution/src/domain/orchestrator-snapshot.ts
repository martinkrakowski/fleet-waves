/** Orchestrator tick snapshot (pre-seeded type shapes; the OT-DOMAIN unit adds the builder and redaction). */
export interface OrchestratorSnapshotRun { runId: string; workOrderId: string | null; state: string; round: number; parkReason: string | null; ownerHold: boolean | null; prNumber: number | null }
export interface OrchestratorSnapshotPr { number: number; labels: readonly string[]; headSha: string; tier: 0 | 1 | 2 | null; receiptHead: string | null }
export interface OrchestratorSnapshotUnit { lane: string; ready: boolean; hold: boolean; tier2: boolean; fableReviewedBrief: boolean }
export interface OrchestratorSnapshotFinding { id: string; acked: boolean }
export type OrchestratorSource = 'runs' | 'prs' | 'units' | 'findings';
export interface OrchestratorSnapshotInput { takenAt: string; halt: 'clear' | 'halted'; runs: readonly unknown[]; crashedStarts: number; openPrs: readonly unknown[]; units: readonly unknown[]; findings: readonly unknown[]; sourcesUnavailable: readonly OrchestratorSource[] }
export interface OrchestratorSnapshot { schema: 1; takenAt: string; halt: 'clear' | 'halted'; runs: readonly OrchestratorSnapshotRun[]; crashedStarts: number; openPrs: readonly OrchestratorSnapshotPr[]; units: readonly OrchestratorSnapshotUnit[]; findings: readonly OrchestratorSnapshotFinding[]; sourcesUnavailable: readonly OrchestratorSource[]; truncated: boolean; dropped: number }
