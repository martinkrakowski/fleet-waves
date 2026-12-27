// @generated outbound contract scaffold — refine before implementation.
/** See this context's contracts registry in manifest.yaml. */
import type { OrchestratorProposal } from '../../../domain/orchestrator-proposal.js';
import type { OrchestratorVerdict } from '../../../domain/orchestrator-policy.js';
import type { OrchestratorModelUsage } from './OrchestratorModelPort.out-port.js';
export type OrchestratorTickOutcome = 'proposed' | 'actions-applied' | 'no-op' | 'skipped-unchanged' | 'model-unavailable' | 'unparseable' | 'failed';
export interface OrchestratorTickActionRecord { index: number; kind: string; ref: string; result: 'queued' | 'applied' | 'refused' | 'not-wired' | 'failed' | 'already-applied'; entryId: string | null }
export interface OrchestratorTickRecord { tickId: string; startedAt: string; modeConfigured: 'shadow' | 'act'; modeApplied: 'shadow' | 'act'; snapshotHash: string; snapshotBytes: number; seatId: string | null; outcome: OrchestratorTickOutcome; reasoning: string; proposals: readonly OrchestratorProposal[]; verdicts: readonly OrchestratorVerdict[]; actions: readonly OrchestratorTickActionRecord[]; usage: OrchestratorModelUsage | null; appliedFor: string | null }
export type OrchestratorJournalWrite = { ok: true } | { ok: false; reason: 'invalid-record' | 'io' };
/** `skippedMalformedLines` counts the unfinished final lines (unconfirmed appends) the read passed over. */
export interface OrchestratorTickListRead { readonly records: readonly OrchestratorTickRecord[]; readonly skippedMalformedLines: number }
export interface OrchestratorTickRead { readonly record: OrchestratorTickRecord | null; readonly skippedMalformedLines: number }
export interface OrchestratorTickJournalPort { append(record: OrchestratorTickRecord): Promise<OrchestratorJournalWrite>; list(query: { since?: string; limit: number }): Promise<readonly OrchestratorTickRecord[]>; get(tickId: string): Promise<OrchestratorTickRecord | null>; listWithDiagnostics(query: { since?: string; limit: number }): Promise<OrchestratorTickListRead>; getWithDiagnostics(tickId: string): Promise<OrchestratorTickRead>; prune(nowIso: string, keepDays: number): Promise<number> }
