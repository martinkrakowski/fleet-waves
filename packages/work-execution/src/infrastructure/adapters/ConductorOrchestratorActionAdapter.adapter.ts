/**
 * ConductorOrchestratorActionAdapter applies accepted orchestrator proposals
 * through the conductor's existing use cases. It records each action in the
 * injected action record store before and after the effect, never repeats an
 * action whose outcome is unknown, and answers with the port's fixed codes.
 */

import type { CloseWorkOrderPort, CloseWorkOrderResult } from '../../application/ports/in/CloseWorkOrderPort.in-port.js';
import type { RequestLaneRunStopPort, RequestLaneRunStopResult } from '../../application/ports/in/RequestLaneRunStopPort.in-port.js';
import type { ResumeLaneRunPort, RequestResumeResult } from '../../application/ports/in/ResumeLaneRunPort.in-port.js';
import type {
  StartLaneRunPort,
  StartLaneRunRequest,
  StartLaneRunResult,
} from '../../application/ports/in/StartLaneRunPort.in-port.js';
import type {
  OrchestratorActionPort,
  OrchestratorActionResult,
} from '../../application/ports/out/OrchestratorActionPort.out-port.js';
import type { OrchestratorTickActionRecord } from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import type { LaneRunJournalPort } from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../application/ports/out/LaneRunRepositoryPort.out-port.js';
import { laneRunResumeKey } from '../../domain/lane-run-keys.js';
import { laneRunJournalState, type LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { ORCHESTRATOR_STOPPABLE_STATES } from '../../domain/orchestrator-snapshot.js';
import type { OrchestratorProposal } from '../../domain/orchestrator-proposal.js';
import { seatParkStateOf } from '../../domain/park-label.js';

export interface ConductorOrchestratorActionRecordStore {
  list(tickId: string): Promise<readonly OrchestratorTickActionRecord[]>;
  append(tickId: string, record: OrchestratorTickActionRecord): Promise<boolean>;
}

export interface OrchestratorEscalationAttentionInput {
  readonly tickId: string;
  readonly index: number;
  readonly text: string;
  readonly reason: string;
}

export interface ConductorOrchestratorActionAdapterDependencies {
  readonly actionRecords: ConductorOrchestratorActionRecordStore;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun'>;
  readonly requestLaneRunStop: RequestLaneRunStopPort['requestLaneRunStop'];
  readonly requestResume: ResumeLaneRunPort['requestResume'];
  readonly closeWorkOrder: CloseWorkOrderPort['closeWorkOrder'];
  readonly startLaneRun: StartLaneRunPort['startLaneRun'];
  readonly resolveBriefRequest?: (
    lane: string,
  ) => Promise<StartLaneRunRequest | null | undefined> | StartLaneRunRequest | null | undefined;
  readonly raiseAttention?: (
    input: OrchestratorEscalationAttentionInput,
  ) => Promise<unknown> | unknown;
  readonly nowIso: () => string;
  readonly newUlid: () => string;
}

type ActionRecordResult = OrchestratorTickActionRecord['result'];

interface ActionContext {
  readonly tickId: string;
  readonly index: number;
  readonly kind: string;
}

function hasStringFields(record: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => typeof record[field] === 'string');
}

/**
 * Narrow an input to one of the six mapped proposal kinds. Merge, attest,
 * force stop and configuration have no mapping and are refused before any
 * action record is read or written.
 */
function readAcceptedProposal(input: unknown): OrchestratorProposal | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'stop') {
    if (record['mode'] !== undefined && record['mode'] !== 'graceful') {
      return null;
    }
    if (record['force'] === true) {
      return null;
    }
    return hasStringFields(record, ['runId', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  if (kind === 'resume') {
    return hasStringFields(record, ['runId', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  if (kind === 'close') {
    if (record['as'] !== 'stopped') {
      return null;
    }
    return hasStringFields(record, ['workOrderId', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  if (kind === 'dispatch') {
    return hasStringFields(record, ['lane', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  if (kind === 'ackFinding') {
    return hasStringFields(record, ['id', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  if (kind === 'escalateToOwner') {
    return hasStringFields(record, ['text', 'reason']) ? (input as OrchestratorProposal) : null;
  }
  return null;
}

function mapPriorFinal(result: ActionRecordResult): OrchestratorActionResult {
  if (result === 'applied' || result === 'already-applied') {
    return 'already-applied';
  }
  if (result === 'refused' || result === 'not-wired' || result === 'failed') {
    return result;
  }
  return 'failed';
}

const ACTION_RECORD_RESULTS: readonly ActionRecordResult[] = [
  'queued',
  'applied',
  'refused',
  'not-wired',
  'failed',
  'already-applied',
];

function isValidActionRecord(record: unknown): record is OrchestratorTickActionRecord {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return false;
  }
  const candidate = record as Record<string, unknown>;
  if (typeof candidate['index'] !== 'number' || !Number.isInteger(candidate['index'])) {
    return false;
  }
  if (typeof candidate['kind'] !== 'string' || typeof candidate['ref'] !== 'string') {
    return false;
  }
  const result = candidate['result'];
  if (!ACTION_RECORD_RESULTS.some((value) => value === result)) {
    return false;
  }
  const entryId = candidate['entryId'];
  return entryId === null || typeof entryId === 'string';
}

function priorResultForIndex(
  records: readonly OrchestratorTickActionRecord[],
  index: number,
): OrchestratorActionResult | null {
  let finalResult: ActionRecordResult | null = null;
  let sawQueued = false;
  for (const record of records) {
    if (record.index !== index) {
      continue;
    }
    if (record.result === 'queued') {
      sawQueued = true;
      continue;
    }
    finalResult = record.result;
  }
  if (finalResult !== null) {
    return mapPriorFinal(finalResult);
  }
  if (sawQueued) {
    return 'failed';
  }
  return null;
}

function isStoppableState(entries: readonly LaneRunJournalEntryRecord[], runId: string): boolean {
  const state = laneRunJournalState(entries, runId);
  return (ORCHESTRATOR_STOPPABLE_STATES as readonly string[]).includes(state);
}

function isSeatUnavailableReason(reason: string): boolean {
  return reason === 'review-seat-unavailable' || reason === 'second-review-unavailable';
}

function hasOrchestratorResumeKey(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  parkCount: number,
): boolean {
  const built = laneRunResumeKey(runId, parkCount, 'orchestrator');
  if (!built.ok) {
    return true;
  }
  return entries.some((entry) => entry.key === built.key);
}

function resumeAllowed(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): boolean {
  if (laneRunJournalState(entries, runId) !== 'parked') {
    return false;
  }
  if (record.parked === null) {
    return false;
  }
  if (
    isSeatUnavailableReason(record.parked.reason)
    && seatParkStateOf(entries, runId) !== 'counted'
  ) {
    return false;
  }
  return !hasOrchestratorResumeKey(entries, runId, record.parkCount);
}

function isAppliedRecord(result: ActionRecordResult): boolean {
  return result === 'applied' || result === 'already-applied';
}

function dispatchRef(request: StartLaneRunRequest, lane: string): string {
  return typeof request.runId === 'string' && request.runId.length > 0 ? request.runId : lane;
}

function mapStopResult(result: RequestLaneRunStopResult): OrchestratorActionResult {
  switch (result.outcome) {
    case 'stop-recorded':
      return 'applied';
    case 'already-requested':
      return 'already-applied';
    case 'not-found':
    case 'refused':
      return 'refused';
    default:
      return 'failed';
  }
}

function mapResumeResult(result: RequestResumeResult): OrchestratorActionResult {
  switch (result.outcome) {
    case 'resume-recorded':
      return 'applied';
    case 'already-requested':
    case 'not-found':
    case 'refused':
      return 'refused';
    default:
      return 'failed';
  }
}

function mapCloseResult(result: CloseWorkOrderResult): OrchestratorActionResult {
  switch (result.outcome) {
    case 'closed':
      return 'applied';
    case 'not-found':
    case 'refused':
      return 'refused';
    case 'closed-stop-unrecorded':
    case 'closed-late-run':
      return 'failed';
    default:
      return 'failed';
  }
}

function mapStartResult(result: StartLaneRunResult): OrchestratorActionResult {
  switch (result.outcome) {
    case 'started':
      return 'applied';
    case 'refused':
    case 'no-capacity':
      return 'refused';
    case 'incomplete':
      return 'failed';
    default:
      return 'failed';
  }
}

function mapEscalationResult(answer: unknown): OrchestratorActionResult {
  if (typeof answer !== 'object' || answer === null) {
    return 'failed';
  }
  const outcome = (answer as { readonly outcome?: unknown }).outcome;
  if (outcome === 'recorded' || outcome === 'raised' || outcome === 'refreshed' || outcome === 'reopened') {
    return 'applied';
  }
  if (outcome === 'refused') {
    return 'refused';
  }
  return 'failed';
}

/**
 * One queue per tick and index, shared by every adapter instance in the
 * process. It keeps two live adapters from reading the same empty record set
 * before either can append its queued record.
 */
const actionQueues = new Map<string, Promise<void>>();

async function withActionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = actionQueues.get(key) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  actionQueues.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (actionQueues.get(key) === tail) {
      actionQueues.delete(key);
    }
  }
}

export class ConductorOrchestratorActionAdapter implements OrchestratorActionPort {
  constructor(private readonly deps: ConductorOrchestratorActionAdapterDependencies) {}

  async apply(request: {
    tickId: string;
    index: number;
    proposal: OrchestratorProposal;
  }): Promise<OrchestratorActionResult> {
    try {
      const key = `${request.tickId}\u0000${request.index}`;
      return await withActionLock(key, () => this.applyUnlocked(request));
    } catch {
      return 'failed';
    }
  }

  private async applyUnlocked(request: {
    tickId: string;
    index: number;
    proposal: OrchestratorProposal;
  }): Promise<OrchestratorActionResult> {
    const accepted = readAcceptedProposal(request.proposal);
    if (accepted === null) {
      return 'refused';
    }
    const existing = await this.deps.actionRecords.list(request.tickId);
    if (!Array.isArray(existing) || !existing.every(isValidActionRecord)) {
      return 'failed';
    }
    const prior = priorResultForIndex(existing, request.index);
    if (prior !== null) {
      return prior;
    }
    return await this.applyAccepted(request.tickId, request.index, accepted, existing);
  }

  private applyAccepted(
    tickId: string,
    index: number,
    proposal: OrchestratorProposal,
    existing: readonly OrchestratorTickActionRecord[],
  ): Promise<OrchestratorActionResult> {
    const context: ActionContext = { tickId, index, kind: proposal.kind };
    switch (proposal.kind) {
      case 'stop':
        return this.applyStop(context, proposal);
      case 'resume':
        return this.applyResume(context, proposal);
      case 'close':
        return this.applyClose(context, proposal, existing);
      case 'dispatch':
        return this.applyDispatch(context, proposal);
      case 'ackFinding':
        return this.applyAckFinding(context, proposal);
      case 'escalateToOwner':
        return this.applyEscalation(context, proposal);
      default:
        return Promise.resolve('refused');
    }
  }

  private async appendRecord(
    context: ActionContext,
    ref: string,
    result: ActionRecordResult,
    entryId: string | null,
  ): Promise<boolean> {
    try {
      const written = await this.deps.actionRecords.append(context.tickId, {
        index: context.index,
        kind: context.kind,
        ref,
        result,
        entryId,
      });
      return written === true;
    } catch {
      return false;
    }
  }

  private appendQueued(
    context: ActionContext,
    ref: string,
    entryId: string | null,
  ): Promise<boolean> {
    return this.appendRecord(context, ref, 'queued', entryId);
  }

  private async recordOnly(
    context: ActionContext,
    ref: string,
    result: OrchestratorActionResult,
  ): Promise<OrchestratorActionResult> {
    const written = await this.appendRecord(context, ref, result, null);
    return written ? result : 'failed';
  }

  private async finish(
    context: ActionContext,
    ref: string,
    result: OrchestratorActionResult,
    entryId: string | null,
  ): Promise<OrchestratorActionResult> {
    const written = await this.appendRecord(context, ref, result, entryId);
    return written ? result : 'failed';
  }

  private async applyStop(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'stop' }>,
  ): Promise<OrchestratorActionResult> {
    const ref = proposal.runId;
    const record = await this.deps.runRepo.get(ref);
    const entries = await this.deps.runJournal.listForRun(ref);
    if (!Array.isArray(entries)) {
      return 'failed';
    }
    if (record === null || !isStoppableState(entries, ref)) {
      return this.recordOnly(context, ref, 'refused');
    }
    const entryId = this.deps.newUlid();
    if (!(await this.appendQueued(context, ref, entryId))) {
      return 'failed';
    }
    const result = await this.callStop(ref, record.revision, entryId);
    return this.finish(context, ref, result, entryId);
  }

  private async callStop(
    runId: string,
    expectedRevision: number,
    entryId: string,
  ): Promise<OrchestratorActionResult> {
    try {
      const result = await this.deps.requestLaneRunStop({
        runId,
        mode: 'graceful',
        via: 'orchestrator',
        expectedRevision,
        entryId,
        nowIso: this.deps.nowIso(),
      });
      return mapStopResult(result);
    } catch {
      return 'failed';
    }
  }

  private async applyResume(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'resume' }>,
  ): Promise<OrchestratorActionResult> {
    const ref = proposal.runId;
    const record = await this.deps.runRepo.get(ref);
    const entries = await this.deps.runJournal.listForRun(ref);
    if (!Array.isArray(entries)) {
      return 'failed';
    }
    if (record === null || !resumeAllowed(record, entries, ref)) {
      return this.recordOnly(context, ref, 'refused');
    }
    const entryId = this.deps.newUlid();
    if (!(await this.appendQueued(context, ref, entryId))) {
      return 'failed';
    }
    const result = await this.callResume(ref, record.revision, entryId);
    return this.finish(context, ref, result, entryId);
  }

  private async callResume(
    runId: string,
    expectedRevision: number,
    entryId: string,
  ): Promise<OrchestratorActionResult> {
    try {
      const result = await this.deps.requestResume({
        runId,
        via: 'orchestrator',
        expectedRevision,
        entryId,
        nowIso: this.deps.nowIso(),
      });
      return mapResumeResult(result);
    } catch {
      return 'failed';
    }
  }

  private async applyClose(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'close' }>,
    existing: readonly OrchestratorTickActionRecord[],
  ): Promise<OrchestratorActionResult> {
    const ref = proposal.workOrderId;
    if (!(await this.hasAppliedStopFor(existing, ref))) {
      return this.recordOnly(context, ref, 'refused');
    }
    if (!(await this.appendQueued(context, ref, null))) {
      return 'failed';
    }
    const result = await this.callClose(ref);
    return this.finish(context, ref, result, null);
  }

  private async hasAppliedStopFor(
    records: readonly OrchestratorTickActionRecord[],
    workOrderId: string,
  ): Promise<boolean> {
    for (const record of records) {
      if (typeof record !== 'object' || record === null) {
        continue;
      }
      if (record.kind !== 'stop' || !isAppliedRecord(record.result)) {
        continue;
      }
      const run = await this.deps.runRepo.get(record.ref);
      if (run !== null && run.workOrderId === workOrderId) {
        return true;
      }
    }
    return false;
  }

  private async callClose(workOrderId: string): Promise<OrchestratorActionResult> {
    try {
      const result = await this.deps.closeWorkOrder({
        workOrderId,
        state: 'stopped',
        nowIso: this.deps.nowIso(),
      });
      return mapCloseResult(result);
    } catch {
      return 'failed';
    }
  }

  private async applyDispatch(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'dispatch' }>,
  ): Promise<OrchestratorActionResult> {
    const lane = proposal.lane;
    const resolver = this.deps.resolveBriefRequest;
    if (resolver === undefined) {
      return this.recordOnly(context, lane, 'not-wired');
    }
    let resolved: StartLaneRunRequest | null | undefined;
    try {
      resolved = await resolver(lane);
    } catch {
      return this.recordOnly(context, lane, 'failed');
    }
    if (resolved === null || resolved === undefined) {
      return this.recordOnly(context, lane, 'not-wired');
    }
    const ref = dispatchRef(resolved, lane);
    if (!(await this.appendQueued(context, ref, null))) {
      return 'failed';
    }
    const result = await this.callStart(resolved);
    return this.finish(context, ref, result, null);
  }

  private async callStart(request: StartLaneRunRequest): Promise<OrchestratorActionResult> {
    try {
      const result = await this.deps.startLaneRun(request);
      return mapStartResult(result);
    } catch {
      return 'failed';
    }
  }

  private async applyAckFinding(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'ackFinding' }>,
  ): Promise<OrchestratorActionResult> {
    const ref = proposal.id;
    if (!(await this.appendQueued(context, ref, null))) {
      return 'failed';
    }
    return this.finish(context, ref, 'applied', null);
  }

  private async applyEscalation(
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'escalateToOwner' }>,
  ): Promise<OrchestratorActionResult> {
    const ref = 'owner';
    const raiseAttention = this.deps.raiseAttention;
    if (raiseAttention === undefined) {
      return this.recordOnly(context, ref, 'not-wired');
    }
    if (!(await this.appendQueued(context, ref, null))) {
      return 'failed';
    }
    const result = await this.callRaiseAttention(raiseAttention, context, proposal);
    return this.finish(context, ref, result, null);
  }

  private async callRaiseAttention(
    raiseAttention: NonNullable<ConductorOrchestratorActionAdapterDependencies['raiseAttention']>,
    context: ActionContext,
    proposal: Extract<OrchestratorProposal, { kind: 'escalateToOwner' }>,
  ): Promise<OrchestratorActionResult> {
    try {
      const answer = await raiseAttention({
        tickId: context.tickId,
        index: context.index,
        text: proposal.text,
        reason: proposal.reason,
      });
      return mapEscalationResult(answer);
    } catch {
      return 'failed';
    }
  }
}
