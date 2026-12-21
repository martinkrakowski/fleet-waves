import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { OrchestratorProposal } from '../../domain/orchestrator-proposal.js';
import type { CompareShadowTickPort } from '../ports/in/CompareShadowTickPort.in-port.js';
import type { OrchestratorTickRecord } from '../ports/out/OrchestratorTickJournalPort.out-port.js';

/** The default comparison window: one hour from each shadow tick's start. */
export const DEFAULT_COMPARE_SHADOW_TICK_WINDOW_MS = 3_600_000;

/** The longest comparison window that may be configured. */
export const MAX_COMPARE_SHADOW_TICK_WINDOW_MS = 86_400_000;

/** At most 500 shadow records or taken actions are compared in one call. */
export const MAX_COMPARE_SHADOW_TICK_ITEMS = 500;

const SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: MAX_COMPARE_SHADOW_TICK_ITEMS,
  maxNodes: 1_000_000,
  maxStringLength: 64 * 1024,
});

const PROPOSAL_KINDS = ['dispatch', 'stop', 'resume', 'close', 'ackFinding', 'escalateToOwner'] as const;
type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/** One taken orchestrator action. */
export interface CompareShadowTickTakenAction {
  readonly kind: string;
  readonly ref: string;
  readonly at: string;
}

/** One compared proposal or taken action. */
export interface CompareShadowTickItem {
  readonly kind: ProposalKind;
  readonly ref: string;
  readonly tickId: string | null;
  readonly index: number | null;
  readonly at: string | null;
}

/** The counts and per-item lists produced by one comparison. */
export interface CompareShadowTickComparison {
  readonly ok: true;
  readonly agreement: number;
  readonly wrongAction: number;
  readonly missedAction: number;
  readonly agreements: readonly CompareShadowTickItem[];
  readonly wrongActions: readonly CompareShadowTickItem[];
  readonly missedActions: readonly CompareShadowTickItem[];
}

/** The typed refusal produced by a malformed input. */
export interface CompareShadowTickMalformed {
  readonly ok: false;
  readonly reason: 'malformed-input';
}

/** Every answer this use case can return. */
export type CompareShadowTickResult = CompareShadowTickComparison | CompareShadowTickMalformed;

/** Dependencies of the pure comparison use case. */
export interface CompareShadowTickDependencies {
  /** The trusted Proxy detector (`types.isProxy`, bound in infrastructure). Required. */
  readonly isProxy: IsProxy;
  /** The comparison window in milliseconds; default one hour, bounded to 1..86400000. */
  readonly compareWindowMs?: number;
}

/** A proposal paired with the record that carried it. */
interface ProposalOfRecord {
  readonly record: OrchestratorTickRecord;
  readonly proposal: OrchestratorProposal;
  readonly index: number;
}

const MALFORMED: CompareShadowTickMalformed = Object.freeze({ ok: false, reason: 'malformed-input' });

function comparisonWindowMs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_COMPARE_SHADOW_TICK_WINDOW_MS;
  }
  if (!Number.isSafeInteger(value)) {
    return DEFAULT_COMPARE_SHADOW_TICK_WINDOW_MS;
  }
  return Math.min(MAX_COMPARE_SHADOW_TICK_WINDOW_MS, Math.max(1, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function proposalKind(value: unknown): ProposalKind | null {
  if (typeof value !== 'string') {
    return null;
  }
  return PROPOSAL_KINDS.find((kind) => kind === value) ?? null;
}

function proposalRef(proposal: OrchestratorProposal): string | null {
  switch (proposal.kind) {
    case 'dispatch':
      return proposal.lane;
    case 'stop':
    case 'resume':
      return proposal.runId;
    case 'close':
      return proposal.workOrderId;
    case 'ackFinding':
      return proposal.id;
    case 'escalateToOwner':
      return null;
  }
}

function parseProposal(value: unknown): OrchestratorProposal | null {
  if (!isRecord(value)) {
    return null;
  }
  const kind = proposalKind(value.kind);
  if (kind === null || typeof value.reason !== 'string') {
    return null;
  }
  if (kind === 'dispatch' && typeof value.lane === 'string') {
    return { kind, lane: value.lane, reason: value.reason };
  }
  if ((kind === 'stop' || kind === 'resume') && typeof value.runId === 'string') {
    return { kind, runId: value.runId, reason: value.reason };
  }
  if (kind === 'close' && typeof value.workOrderId === 'string' && value.as === 'stopped') {
    return { kind, workOrderId: value.workOrderId, as: 'stopped', reason: value.reason };
  }
  if (kind === 'ackFinding' && typeof value.id === 'string') {
    return { kind, id: value.id, reason: value.reason };
  }
  if (kind === 'escalateToOwner' && typeof value.text === 'string') {
    return { kind, text: value.text, reason: value.reason };
  }
  return null;
}

function parseVerdict(value: unknown): { readonly index: number; readonly accepted: boolean } | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.index) || typeof value.accepted !== 'boolean') {
    return null;
  }
  return { index: value.index as number, accepted: value.accepted };
}

function parseRecord(value: unknown): OrchestratorTickRecord | null {
  if (!isRecord(value) || typeof value.tickId !== 'string' || typeof value.startedAt !== 'string') {
    return null;
  }
  if (!Array.isArray(value.proposals) || !Array.isArray(value.verdicts)) {
    return null;
  }
  const proposals: OrchestratorProposal[] = [];
  for (const item of value.proposals) {
    const proposal = parseProposal(item);
    if (proposal === null) {
      return null;
    }
    proposals.push(proposal);
  }
  const verdicts: { readonly index: number; readonly accepted: boolean; readonly code: string }[] = [];
  for (const item of value.verdicts) {
    const verdict = parseVerdict(item);
    if (verdict === null) {
      return null;
    }
    verdicts.push({ ...verdict, code: isRecord(item) && typeof item.code === 'string' ? item.code : '' });
  }
  return {
    ...value,
    tickId: value.tickId,
    startedAt: value.startedAt,
    proposals,
    verdicts,
  } as unknown as OrchestratorTickRecord;
}

function parseTakenAction(value: unknown): CompareShadowTickTakenAction | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.ref !== 'string' || typeof value.at !== 'string') {
    return null;
  }
  return { kind: value.kind, ref: value.ref, at: value.at };
}

function acceptedProposals(records: readonly OrchestratorTickRecord[]): ProposalOfRecord[] {
  const accepted: ProposalOfRecord[] = [];
  for (const record of records) {
    const verdicts = new Map(record.verdicts.map((verdict) => [verdict.index, verdict.accepted]));
    for (const [index, proposal] of record.proposals.entries()) {
      if (verdicts.get(index) === true) {
        accepted.push({ record, proposal, index });
      }
    }
  }
  return accepted;
}

function itemOfProposal(entry: ProposalOfRecord): CompareShadowTickItem {
  const ref = proposalRef(entry.proposal);
  return {
    kind: entry.proposal.kind,
    ref: ref ?? '',
    tickId: entry.record.tickId,
    index: entry.index,
    at: null,
  };
}

function itemOfTakenAction(action: CompareShadowTickTakenAction): CompareShadowTickItem {
  const kind = proposalKind(action.kind) ?? 'dispatch';
  return { kind, ref: action.ref, tickId: null, index: null, at: action.at };
}

function matchesWindow(action: CompareShadowTickTakenAction, record: OrchestratorTickRecord, windowMs: number): boolean {
  const startedAt = Date.parse(record.startedAt);
  const takenAt = Date.parse(action.at);
  if (!Number.isFinite(startedAt) || !Number.isFinite(takenAt)) {
    return false;
  }
  return takenAt >= startedAt && takenAt < startedAt + windowMs;
}

function compare(
  records: readonly OrchestratorTickRecord[],
  taken: readonly CompareShadowTickTakenAction[],
  windowMs: number,
): CompareShadowTickComparison {
  const proposed = acceptedProposals(records);
  const comparable = proposed
    .map((entry) => ({ entry, ref: proposalRef(entry.proposal) }))
    .filter((candidate): candidate is { entry: ProposalOfRecord; ref: string } => candidate.ref !== null);
  const consumed = new Set<number>();
  const agreements: CompareShadowTickItem[] = [];
  const missedActions: CompareShadowTickItem[] = [];

  for (const action of taken) {
    const match = comparable.find((candidate, index) => (
      !consumed.has(index)
      && candidate.entry.proposal.kind === action.kind
      && candidate.ref === action.ref
      && matchesWindow(action, candidate.entry.record, windowMs)
    ));
    if (match === undefined) {
      missedActions.push(itemOfTakenAction(action));
      continue;
    }
    consumed.add(comparable.indexOf(match));
    agreements.push({ ...itemOfProposal(match.entry), at: action.at });
  }

  const wrongActions = comparable
    .filter((_, index) => !consumed.has(index))
    .map((candidate) => itemOfProposal(candidate.entry));

  return {
    ok: true,
    agreement: agreements.length,
    wrongAction: wrongActions.length,
    missedAction: missedActions.length,
    agreements,
    wrongActions,
    missedActions,
  };
}

/**
 * Compare journaled shadow proposals with the actions actually taken.
 *
 * The comparison is pure: it reads only the supplied snapshot and takes, never
 * a port, clock, file, network or environment. A proposal is compared only
 * when policy accepted it and the proposal names an action reference. Matching
 * is one-to-one and uses the half-open window from that tick's `startedAt`.
 */
export class CompareShadowTickUseCase implements CompareShadowTickPort {
  constructor(private readonly deps: CompareShadowTickDependencies) {}

  async execute(request: unknown): Promise<CompareShadowTickResult> {
    if (typeof this.deps.isProxy !== 'function') {
      return MALFORMED;
    }
    const snapshot = snapshotPlainData(request, this.deps.isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok || !isRecord(snapshot.value)) {
      return MALFORMED;
    }
    if (!Array.isArray(snapshot.value.shadow) || !Array.isArray(snapshot.value.taken)) {
      return MALFORMED;
    }
    if (snapshot.value.shadow.length > MAX_COMPARE_SHADOW_TICK_ITEMS
      || snapshot.value.taken.length > MAX_COMPARE_SHADOW_TICK_ITEMS) {
      return MALFORMED;
    }
    const records: OrchestratorTickRecord[] = [];
    for (const value of snapshot.value.shadow) {
      const record = parseRecord(value);
      if (record === null) {
        return MALFORMED;
      }
      records.push(record);
    }
    const taken: CompareShadowTickTakenAction[] = [];
    for (const value of snapshot.value.taken) {
      const action = parseTakenAction(value);
      if (action === null) {
        return MALFORMED;
      }
      taken.push(action);
    }
    return compare(records, taken, comparisonWindowMs(this.deps.compareWindowMs));
  }
}
