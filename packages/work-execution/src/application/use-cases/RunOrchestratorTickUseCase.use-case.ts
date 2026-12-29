/**
 * RunOrchestratorTickUseCase: one shadow tick of the orchestrator. Builds the
 * bounded snapshot, asks the model seats in order, parses the answer once
 * through the domain parser, evaluates the proposals through the policy and
 * appends exactly one journal record. It loads no state, takes no lock and
 * never throws.
 */

import type { IsProxy } from '@fleet/shared';

import { isCalendarDateTime } from '../../domain/plain-record-reads.js';
import {
  evaluateProposals,
  type OrchestratorTickCaps,
  type OrchestratorVerdict,
} from '../../domain/orchestrator-policy.js';
import {
  parseOrchestratorProposals,
  type OrchestratorProposal,
  type OrchestratorProposalJsonDecoder,
} from '../../domain/orchestrator-proposal.js';
import type { OrchestratorRedactionResult } from '../../domain/orchestrator-redaction.js';
import {
  buildOrchestratorSnapshot,
  renderOrchestratorSnapshot,
  snapshotHash,
  type OrchestratorSha256,
  type OrchestratorSnapshot,
} from '../../domain/orchestrator-snapshot.js';
import { ORCHESTRATOR_TICK_PROMPT } from '../../domain/orchestrator-tick-prompt.js';

import type {
  RunOrchestratorTickPort,
  RunOrchestratorTickRequest,
  RunOrchestratorTickResult,
} from '../ports/in/RunOrchestratorTickPort.in-port.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
  OrchestratorModelUsage,
} from '../ports/out/OrchestratorModelPort.out-port.js';

type OrchestratorModelAnswer = Extract<OrchestratorModelResult, { kind: 'answered' }>;
import type {
  OrchestratorTickJournalPort,
  OrchestratorTickOutcome,
  OrchestratorTickRecord,
} from '../ports/out/OrchestratorTickJournalPort.out-port.js';

/** Same signature as the domain's redactor. */
export type OrchestratorTextRedactor = (text: unknown, maxBytes: unknown) => OrchestratorRedactionResult;

export interface RunOrchestratorTickDependencies {
  readonly models: readonly OrchestratorModelPort[];
  readonly journal: Pick<OrchestratorTickJournalPort, 'append'>;
  readonly nowIso: () => string;
  readonly newUlid: () => string;
  readonly sha256: OrchestratorSha256;
  readonly caps: OrchestratorTickCaps;
  readonly modelTimeoutMs: number;
  readonly tickDeadlineMs: number;
  readonly redact: OrchestratorTextRedactor;
  readonly decodeJson: OrchestratorProposalJsonDecoder;
  readonly isProxy: IsProxy;
}

interface TickBase {
  readonly tickId: string;
  readonly startedAt: string;
  readonly modeConfigured: 'shadow' | 'act';
  readonly snapshotHash: string;
  readonly snapshotBytes: number;
  readonly snapshotText: string;
  readonly snapshot: OrchestratorSnapshot | null;
  readonly failureCode: string | null;
}

interface TickDecision {
  readonly outcome: OrchestratorTickOutcome;
  readonly reasoning: string;
  readonly attention: readonly string[];
  readonly seatId: string | null;
  readonly proposals: readonly OrchestratorProposal[];
  readonly verdicts: readonly OrchestratorVerdict[];
  readonly usage: OrchestratorModelUsage | null;
}

interface ReadyTickBase extends TickBase {
  readonly snapshot: OrchestratorSnapshot;
  readonly failureCode: null;
}

const TICK_ID_PATTERN = /^tick-[0-9A-Z]{26}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const REASONING_MAX_BYTES = 65_536;
const BASE_REASONING_MAX_BYTES = 60_000;
const WATCH_NOTE_MAX_BYTES = 2_048;
const NO_MODEL_ATTENTION = 'orchestrator-tick-no-model';
const EMPTY: readonly never[] = Object.freeze([]);

function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function hasFunctions(deps: RunOrchestratorTickDependencies): boolean {
  return (
    typeof deps.nowIso === 'function'
    && typeof deps.newUlid === 'function'
    && typeof deps.sha256 === 'function'
    && typeof deps.redact === 'function'
    && typeof deps.isProxy === 'function'
    && typeof deps.decodeJson === 'function'
  );
}

function hasRequiredDeps(
  deps: RunOrchestratorTickDependencies | undefined,
): deps is RunOrchestratorTickDependencies {
  if (deps === undefined || deps === null) {
    return false;
  }
  return (
    hasFunctions(deps)
    && typeof deps.journal?.append === 'function'
    && Array.isArray(deps.models)
    && isPositiveInt(deps.modelTimeoutMs)
    && isPositiveInt(deps.tickDeadlineMs)
  );
}

function isMode(value: unknown): value is 'shadow' | 'act' {
  return value === 'shadow' || value === 'act';
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  if (!isCalendarDateTime(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  const year = new Date(parsed).getUTCFullYear();
  return year >= 1_000 && year <= 9_999;
}

function startTick(deps: RunOrchestratorTickDependencies): { tickId: string; startedAt: string } | null {
  try {
    const tickId = `tick-${deps.newUlid()}`;
    const startedAt = deps.nowIso();
    return TICK_ID_PATTERN.test(tickId) && isTimestamp(startedAt)
      ? { tickId, startedAt }
      : null;
  } catch {
    return null;
  }
}

function emptyBase(
  tickId: string,
  startedAt: string,
  modeConfigured: 'shadow' | 'act',
): TickBase {
  return {
    tickId,
    startedAt,
    modeConfigured,
    snapshotHash: 'none',
    snapshotBytes: 0,
    snapshotText: '',
    snapshot: null,
    failureCode: null,
  };
}

function prepareTick(
  request: RunOrchestratorTickRequest,
  deps: RunOrchestratorTickDependencies,
): TickBase | null {
  const start = startTick(deps);
  if (start === null) {
    return null;
  }
  const base = emptyBase(start.tickId, start.startedAt, request.mode);
  const built = buildOrchestratorSnapshot(request.input, deps.isProxy);
  if (!built.ok) {
    return { ...base, failureCode: `failed-snapshot-${built.reason}` };
  }
  const snapshotText = renderOrchestratorSnapshot(built.snapshot);
  if (snapshotText.length === 0) {
    return { ...base, failureCode: 'failed-render' };
  }
  const hash = snapshotHash(built.snapshot, deps.sha256);
  if (hash === null || hash.length === 0) {
    return { ...base, snapshotText, failureCode: 'failed-hash' };
  }
  return {
    ...base,
    snapshotText,
    snapshot: built.snapshot,
    snapshotHash: hash,
    snapshotBytes: Buffer.byteLength(snapshotText, 'utf8'),
  };
}

async function askModels(
  base: TickBase,
  deps: RunOrchestratorTickDependencies,
): Promise<OrchestratorModelAnswer | null> {
  for (const model of deps.models) {
    try {
      const result = await model.ask({
        tickId: base.tickId,
        prompt: ORCHESTRATOR_TICK_PROMPT,
        snapshotText: base.snapshotText,
        timeoutMs: deps.modelTimeoutMs,
      });
      if (result !== null && result !== undefined && result.kind === 'answered') {
        return result;
      }
    } catch {
      // An unavailable seat or a throw tries the next model.
    }
  }
  return null;
}

function failedDecision(
  code: string,
  seatId: string | null = null,
  usage: OrchestratorModelUsage | null = null,
): TickDecision {
  return {
    outcome: 'failed',
    reasoning: code,
    attention: EMPTY,
    seatId,
    proposals: EMPTY,
    verdicts: EMPTY,
    usage,
  };
}

function composeReasoning(
  reasoning: string,
  watchNext: string | null,
  droppedAcks: number,
  redact: OrchestratorTextRedactor,
): string {
  const base = redact(reasoning, BASE_REASONING_MAX_BYTES);
  if (typeof base.text !== 'string') {
    throw new Error('invalid redaction result');
  }
  const lines = [base.text];
  if (watchNext !== null) {
    const note = redact(watchNext, WATCH_NOTE_MAX_BYTES);
    if (typeof note.text !== 'string') {
      throw new Error('invalid redaction result');
    }
    lines.push(`watch-next: ${note.text}`);
  }
  if (droppedAcks > 0) {
    lines.push(`dropped-acks: ${droppedAcks}`);
  }
  const combined = lines.join('\n');
  if (Buffer.byteLength(combined, 'utf8') > REASONING_MAX_BYTES) {
    throw new Error('reasoning exceeds journal bound');
  }
  return combined;
}

function decideAnswer(
  base: ReadyTickBase,
  answer: OrchestratorModelAnswer,
  deps: RunOrchestratorTickDependencies,
): TickDecision {
  const { seatId, usage } = answer;
  const parsed = parseOrchestratorProposals(answer.text, deps.decodeJson, deps.isProxy);
  if (!parsed.ok) {
    return {
      outcome: 'unparseable',
      reasoning: `parse-${parsed.reason}`,
      attention: EMPTY,
      seatId,
      proposals: EMPTY,
      verdicts: EMPTY,
      usage,
    };
  }
  const policy = evaluateProposals({
    proposals: parsed.proposals,
    snapshot: base.snapshot,
    mode: 'shadow',
    caps: deps.caps,
  }, deps.isProxy);
  if (!policy.ok) {
    return failedDecision(`failed-policy-${policy.reason}`, seatId, usage);
  }
  try {
    return {
      outcome: parsed.proposals.length === 0 ? 'no-op' : 'proposed',
      reasoning: composeReasoning(parsed.reasoning, parsed.watchNext, parsed.droppedAcks, deps.redact),
      attention: EMPTY,
      seatId,
      proposals: parsed.proposals,
      verdicts: policy.verdicts,
      usage,
    };
  } catch {
    return failedDecision('failed-redaction', seatId, usage);
  }
}

function isReadyBase(base: TickBase): base is ReadyTickBase {
  return base.failureCode === null && base.snapshot !== null;
}

async function decide(
  base: TickBase,
  deps: RunOrchestratorTickDependencies,
): Promise<TickDecision> {
  if (!isReadyBase(base)) {
    return failedDecision(base.failureCode ?? 'failed-snapshot');
  }
  const answer = await askModels(base, deps);
  if (answer === null) {
    return {
      outcome: 'model-unavailable',
      reasoning: 'model-unavailable',
      attention: [NO_MODEL_ATTENTION],
      seatId: null,
      proposals: EMPTY,
      verdicts: EMPTY,
      usage: null,
    };
  }
  return decideAnswer(base, answer, deps);
}

function recordOf(base: TickBase, decision: TickDecision): OrchestratorTickRecord {
  return {
    tickId: base.tickId,
    startedAt: base.startedAt,
    modeConfigured: base.modeConfigured,
    modeApplied: 'shadow',
    snapshotHash: base.snapshotHash,
    snapshotBytes: base.snapshotBytes,
    seatId: decision.seatId,
    outcome: decision.outcome,
    reasoning: decision.reasoning,
    proposals: decision.proposals,
    verdicts: decision.verdicts,
    actions: EMPTY,
    usage: decision.usage,
    appliedFor: null,
  };
}

function resultOf(
  base: TickBase,
  decision: TickDecision,
  journal: 'written' | 'failed',
): RunOrchestratorTickResult {
  return {
    tickId: base.tickId,
    outcome: decision.outcome,
    journal,
    attention: decision.attention,
    seatId: decision.seatId,
    proposals: decision.proposals.length,
    accepted: decision.verdicts.filter((verdict) => verdict.accepted).length,
    costUsd: typeof decision.usage?.costUsd === 'number' ? decision.usage.costUsd : null,
  };
}

function earlyFailure(): RunOrchestratorTickResult {
  return {
    tickId: null,
    outcome: 'failed',
    journal: 'not-attempted',
    attention: EMPTY,
    seatId: null,
    proposals: 0,
    accepted: 0,
    costUsd: null,
  };
}

export class RunOrchestratorTickUseCase implements RunOrchestratorTickPort {
  constructor(private readonly deps?: RunOrchestratorTickDependencies) {}

  async execute(request: RunOrchestratorTickRequest): Promise<RunOrchestratorTickResult> {
    if (!hasRequiredDeps(this.deps) || !isMode(request?.mode)) {
      return earlyFailure();
    }
    const deps = this.deps;
    const base = prepareTick(request, deps);
    if (base === null) {
      return earlyFailure();
    }
    let decision: TickDecision;
    try {
      decision = await decide(base, deps);
    } catch {
      decision = failedDecision('failed-internal');
    }
    let journal: 'written' | 'failed' = 'failed';
    try {
      const write = await deps.journal.append(recordOf(base, decision));
      journal = write?.ok === true ? 'written' : 'failed';
    } catch {
      journal = 'failed';
    }
    return resultOf(base, decision, journal);
  }
}
