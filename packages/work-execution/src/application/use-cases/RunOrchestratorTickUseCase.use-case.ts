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
  MAX_ORCHESTRATOR_REASON_LENGTH,
  parseOrchestratorProposals,
  type OrchestratorProposal,
  type OrchestratorProposalJsonDecoder,
} from '../../domain/orchestrator-proposal.js';
import type { OrchestratorRedactionResult } from '../../domain/orchestrator-redaction.js';
import {
  buildOrchestratorSnapshot,
  ORCHESTRATOR_SNAPSHOT_TEXT_MAX_BYTES,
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
  readonly journal: Pick<OrchestratorTickJournalPort, 'append' | 'list'>;
  readonly nowIso: () => string;
  readonly newUlid: () => string;
  readonly sha256: OrchestratorSha256;
  readonly caps: OrchestratorTickCaps;
  readonly modelTimeoutMs: number;
  readonly tickDeadlineMs: number;
  readonly redact: OrchestratorTextRedactor;
  readonly decodeJson: OrchestratorProposalJsonDecoder;
  readonly isProxy: IsProxy;
  /** How old an unchanged result may be and still skip the model. */
  readonly maxSkipMinutes?: number;
  /** The bound of one journal list or append. */
  readonly appendTimeoutMs?: number;
}

interface TickBase {
  readonly tickId: string;
  readonly startedAt: string;
  readonly deadlineAtMs: number;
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

interface BoundedCall<T> {
  readonly ok: boolean;
  readonly value?: T;
}

interface BoundedOutcome<T> {
  readonly kind: 'done' | 'timeout';
  readonly value?: T;
}

interface ModelBudget {
  readonly ok: boolean;
  readonly timeoutMs?: number;
}

interface ValidatedModelAnswer {
  readonly ok: boolean;
  readonly seatId: string | null;
  readonly usage: OrchestratorModelUsage | null;
}

const TICK_ID_PATTERN = /^tick-[0-9A-Z]{26}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const REASONING_MAX_BYTES = 65_536;
const BASE_REASONING_MAX_BYTES = 60_000;
const WATCH_NOTE_MAX_BYTES = 2_048;
const NO_MODEL_ATTENTION = 'orchestrator-tick-no-model';
const JOURNAL_UNREADABLE_ATTENTION = 'orchestrator-tick-journal-unreadable';
const STALE_RELEASE_ATTENTION = 'orchestrator-release-stale';
const DEFAULT_MAX_SKIP_MINUTES = 120;
const DEFAULT_APPEND_TIMEOUT_MS = 10_000;
const JOURNAL_LIST_LIMIT = 64;
const MILLISECONDS_PER_MINUTE = 60_000;
const EMPTY: readonly never[] = Object.freeze([]);
/** A longer timer would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** What a proposal text becomes when its redacted form is not usable. */
const WITHHELD_TEXT = '[redacted]';
const PROPOSAL_TEXT_MAX_BYTES = 800;

function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function hasOptionalPositiveInt(value: unknown): boolean {
  return value === undefined || isPositiveInt(value);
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
    && typeof deps.journal?.list === 'function'
    && Array.isArray(deps.models)
    && isPositiveInt(deps.modelTimeoutMs)
    && isPositiveInt(deps.tickDeadlineMs)
    && hasOptionalPositiveInt(deps.maxSkipMinutes)
    && hasOptionalPositiveInt(deps.appendTimeoutMs)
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

function maxSkipMinutesOf(deps: RunOrchestratorTickDependencies): number {
  return deps.maxSkipMinutes ?? DEFAULT_MAX_SKIP_MINUTES;
}

function appendTimeoutMsOf(deps: RunOrchestratorTickDependencies): number {
  return deps.appendTimeoutMs ?? DEFAULT_APPEND_TIMEOUT_MS;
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
  deadlineAtMs: number,
  modeConfigured: 'shadow' | 'act',
): TickBase {
  return {
    tickId,
    startedAt,
    deadlineAtMs,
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
  const deadlineAtMs = Date.parse(start.startedAt) + deps.tickDeadlineMs;
  const base = emptyBase(start.tickId, start.startedAt, deadlineAtMs, request.mode);
  const built = buildOrchestratorSnapshot(request.input, deps.isProxy);
  if (!built.ok) {
    return { ...base, failureCode: `failed-snapshot-${built.reason}` };
  }
  const snapshotText = renderOrchestratorSnapshot(built.snapshot);
  if (snapshotText.length === 0) {
    return { ...base, snapshot: built.snapshot, failureCode: 'failed-render' };
  }
  const snapshotBytes = Buffer.byteLength(snapshotText, 'utf8');
  if (snapshotBytes > ORCHESTRATOR_SNAPSHOT_TEXT_MAX_BYTES) {
    return {
      ...base,
      snapshotText,
      snapshot: built.snapshot,
      snapshotBytes,
      failureCode: `snapshot-too-large bytes=${snapshotBytes}`,
    };
  }
  const hash = snapshotHash(built.snapshot, deps.sha256);
  if (hash === null || hash.length === 0) {
    return { ...base, snapshotText, snapshot: built.snapshot, failureCode: 'failed-hash' };
  }
  return {
    ...base,
    snapshotText,
    snapshot: built.snapshot,
    snapshotHash: hash,
    snapshotBytes,
  };
}

/** Starts one outbound call as a promise: a synchronous throw becomes a rejection. */
function startCall<T>(call: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(() => call());
}

/** One outbound promise under a timer deadline. A late rejection is consumed. */
async function boundedCall<T>(timeoutMs: number, call: () => Promise<T>): Promise<BoundedCall<T>> {
  // The call starts in a microtask, so a synchronous throw becomes a rejection
  // that the race below turns into one failed answer, never an escaping error.
  const pending = startCall(call);
  pending.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = new Promise<BoundedOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.min(timeoutMs, MAX_TIMER_MS));
  });
  try {
    const outcome = await Promise.race([
      pending.then((value): BoundedOutcome<T> => ({ kind: 'done', value })),
      bounded,
    ]);
    if (outcome.kind === 'timeout') {
      return { ok: false };
    }
    return { ok: true, value: outcome.value };
  } catch {
    return { ok: false };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function listJournalRecords(
  deps: RunOrchestratorTickDependencies,
): Promise<{ readonly ok: boolean; readonly records: readonly OrchestratorTickRecord[] }> {
  const answer = await boundedCall<readonly OrchestratorTickRecord[]>(
    appendTimeoutMsOf(deps),
    () => deps.journal.list({ limit: JOURNAL_LIST_LIMIT }),
  );
  if (!answer.ok || !Array.isArray(answer.value)) {
    return { ok: false, records: EMPTY };
  }
  return { ok: true, records: answer.value };
}

function canSkip(
  base: ReadyTickBase,
  records: readonly OrchestratorTickRecord[],
  deps: RunOrchestratorTickDependencies,
): boolean {
  const previous = records.find((record) => record.outcome !== 'skipped-unchanged');
  if (previous === undefined) {
    return false;
  }
  if (previous.outcome !== 'proposed' && previous.outcome !== 'no-op') {
    return false;
  }
  if (previous.snapshotHash !== base.snapshotHash) {
    return false;
  }
  const previousMs = Date.parse(previous.startedAt);
  const nowMs = Date.parse(base.startedAt);
  if (!Number.isFinite(previousMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const ageMs = nowMs - previousMs;
  if (ageMs < 0) {
    return false;
  }
  return ageMs / MILLISECONDS_PER_MINUTE < maxSkipMinutesOf(deps);
}

function skippedDecision(): TickDecision {
  return {
    outcome: 'skipped-unchanged',
    reasoning: 'snapshot-unchanged',
    attention: EMPTY,
    seatId: null,
    proposals: EMPTY,
    verdicts: EMPTY,
    usage: null,
  };
}

function readNowMs(deps: RunOrchestratorTickDependencies): number | null {
  try {
    const now = deps.nowIso();
    if (!isTimestamp(now)) {
      return null;
    }
    const parsed = Date.parse(now);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function modelBudget(
  base: TickBase,
  deps: RunOrchestratorTickDependencies,
): ModelBudget {
  const nowMs = readNowMs(deps);
  if (nowMs === null) {
    return { ok: false };
  }
  const remainingMs = base.deadlineAtMs - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return { ok: false };
  }
  const timeoutMs = Math.min(deps.modelTimeoutMs, remainingMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { ok: false };
  }
  return { ok: true, timeoutMs };
}

async function askModels(
  base: TickBase,
  deps: RunOrchestratorTickDependencies,
): Promise<OrchestratorModelAnswer | null> {
  for (const model of deps.models) {
    const budget = modelBudget(base, deps);
    if (!budget.ok || budget.timeoutMs === undefined) {
      return null;
    }
    const timeoutMs = budget.timeoutMs;
    const answer = await boundedCall(timeoutMs, () => model.ask({
      tickId: base.tickId,
      prompt: ORCHESTRATOR_TICK_PROMPT,
      snapshotText: base.snapshotText,
      timeoutMs,
    }));
    if (!answer.ok || answer.value === undefined) {
      continue;
    }
    const result = answer.value;
    if (result?.kind === 'answered') {
      return result;
    }
  }
  return null;
}

function failedDecision(
  code: string,
  seatId: string | null = null,
  usage: OrchestratorModelUsage | null = null,
  attention: readonly string[] = EMPTY,
): TickDecision {
  return {
    outcome: 'failed',
    reasoning: code,
    attention,
    seatId,
    proposals: EMPTY,
    verdicts: EMPTY,
    usage,
  };
}

function modelUnavailableDecision(): TickDecision {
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

function isNullableNonNegativeInteger(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function validUsage(usage: OrchestratorModelUsage | null | undefined): boolean {
  if (usage === null || usage === undefined) {
    return true;
  }
  const cost = usage.costUsd;
  const costValid = cost === null
    || cost === undefined
    || (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0);
  return costValid
    && isNullableNonNegativeInteger(usage.inputTokens)
    && isNullableNonNegativeInteger(usage.outputTokens)
    && typeof usage.durationMs === 'number'
    && Number.isSafeInteger(usage.durationMs)
    && usage.durationMs >= 0;
}

function normalizedUsage(
  usage: OrchestratorModelUsage | null | undefined,
): OrchestratorModelUsage | null {
  if (usage === null || usage === undefined) {
    return null;
  }
  const cost = usage.costUsd;
  const normalizedCost = cost === undefined ? null : cost;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: normalizedCost,
    durationMs: usage.durationMs,
  };
}

function validateModelAnswer(answer: OrchestratorModelAnswer): ValidatedModelAnswer {
  const seatValid = typeof answer.seatId === 'string'
    && answer.seatId.length > 0
    && answer.seatId.length <= 128;
  const usageValid = validUsage(answer.usage);
  if (!seatValid || !usageValid) {
    return {
      ok: false,
      seatId: null,
      usage: null,
    };
  }
  return { ok: true, seatId: answer.seatId, usage: normalizedUsage(answer.usage) };
}

/**
 * A metadata label at the start of a line, behind any blanks, control or
 * invisible characters. The prefix never crosses a line end, so the scan is linear.
 */
const CONTROL_LINE_PATTERN =
  /^((?:(?![\n\r\u2028\u2029])[\s\p{Cc}\p{Cf}])*)(watch|dropped)-(next|acks):/gmu;

/**
 * Escapes a model line that would otherwise look like appended metadata. It runs
 * on redacted text, because the redactor removes characters that hid a label
 * before; the escape keeps the length, so every byte bound still holds.
 */
function sanitizeControlLines(text: string): string {
  return text.replace(CONTROL_LINE_PATTERN, '$1$2~$3:');
}

function redactText(
  text: string,
  maxBytes: number,
  redact: OrchestratorTextRedactor,
): string | null {
  try {
    const result = redact(text, maxBytes);
    if (result === null || result === undefined || typeof result.text !== 'string') {
      return null;
    }
    if (result.text === '' && result.truncated === true) {
      return null;
    }
    if (Buffer.byteLength(result.text, 'utf8') > maxBytes) {
      return null;
    }
    return result.text;
  } catch {
    return null;
  }
}

function composeReasoning(
  reasoning: string,
  watchNext: string | null,
  droppedAcks: number,
  redact: OrchestratorTextRedactor,
): string | null {
  const base = redactText(reasoning, BASE_REASONING_MAX_BYTES, redact);
  if (base === null) {
    return null;
  }
  const lines = [sanitizeControlLines(base)];
  if (watchNext !== null) {
    const note = redactText(watchNext, WATCH_NOTE_MAX_BYTES, redact);
    if (note === null) {
      return null;
    }
    lines.push(`watch-next: ${sanitizeControlLines(note)}`);
  }
  if (droppedAcks > 0) {
    lines.push(`dropped-acks: ${droppedAcks}`);
  }
  const combined = lines.join('\n');
  if (Buffer.byteLength(combined, 'utf8') > REASONING_MAX_BYTES) {
    return null;
  }
  return combined;
}

/** One free text of a proposal, redacted and still a line within the bound of a proposal text. */
function redactProposalText(text: string, redact: OrchestratorTextRedactor): string {
  const redacted = redactText(text, PROPOSAL_TEXT_MAX_BYTES, redact)?.trim() ?? '';
  return redacted === '' || redacted.length > MAX_ORCHESTRATOR_REASON_LENGTH ? WITHHELD_TEXT : redacted;
}

/** The proposal as it is recorded: its ids stay, its free texts are redacted. */
function redactProposal(proposal: OrchestratorProposal, redact: OrchestratorTextRedactor): OrchestratorProposal {
  const reason = redactProposalText(proposal.reason, redact);
  return proposal.kind === 'escalateToOwner'
    ? { ...proposal, reason, text: redactProposalText(proposal.text, redact) }
    : { ...proposal, reason };
}

function decideAnswer(
  base: ReadyTickBase,
  answer: OrchestratorModelAnswer,
  deps: RunOrchestratorTickDependencies,
): TickDecision {
  const validated = validateModelAnswer(answer);
  if (!validated.ok) {
    return failedDecision('failed-model-port', validated.seatId, validated.usage);
  }
  const seatId = validated.seatId;
  const usage = validated.usage;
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
  const reasoning = composeReasoning(parsed.reasoning, parsed.watchNext, parsed.droppedAcks, deps.redact);
  if (reasoning === null || (reasoning === '' && parsed.proposals.length > 0)) {
    return failedDecision('failed-redaction', seatId, usage);
  }
  return {
    outcome: parsed.proposals.length === 0 ? 'no-op' : 'proposed',
    reasoning,
    attention: EMPTY,
    seatId,
    proposals: parsed.proposals.map((proposal) => redactProposal(proposal, deps.redact)),
    verdicts: policy.verdicts,
    usage,
  };
}

function isReadyBase(base: TickBase): base is ReadyTickBase {
  return base.failureCode === null && base.snapshot !== null;
}

function hasStaleRelease(base: TickBase): boolean {
  const notes = base.snapshot?.ops?.notes;
  if (notes === undefined || notes === null) {
    return false;
  }
  return notes.some((note) => typeof note === 'string' && note.startsWith('release-stale:'));
}

function withStaleAttention(base: TickBase, attention: readonly string[]): readonly string[] {
  if (!hasStaleRelease(base) || attention.includes(STALE_RELEASE_ATTENTION)) {
    return attention;
  }
  return [...attention, STALE_RELEASE_ATTENTION];
}

async function decideReady(
  base: ReadyTickBase,
  deps: RunOrchestratorTickDependencies,
): Promise<TickDecision> {
  const listed = await listJournalRecords(deps);
  if (!listed.ok) {
    return failedDecision(
      'failed-journal-unreadable',
      null,
      null,
      [JOURNAL_UNREADABLE_ATTENTION],
    );
  }
  if (canSkip(base, listed.records, deps)) {
    return skippedDecision();
  }
  const answer = await askModels(base, deps);
  if (answer === null) {
    return modelUnavailableDecision();
  }
  return decideAnswer(base, answer, deps);
}

async function decide(
  base: TickBase,
  deps: RunOrchestratorTickDependencies,
): Promise<TickDecision> {
  let decision: TickDecision;
  if (isReadyBase(base)) {
    decision = await decideReady(base, deps);
  } else {
    decision = failedDecision(base.failureCode ?? 'failed-snapshot');
  }
  return { ...decision, attention: withStaleAttention(base, decision.attention) };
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

async function appendRecord(
  base: TickBase,
  decision: TickDecision,
  deps: RunOrchestratorTickDependencies,
): Promise<'written' | 'refused' | 'failed'> {
  const answer = await boundedCall(
    appendTimeoutMsOf(deps),
    () => deps.journal.append(recordOf(base, decision)),
  );
  if (!answer.ok || answer.value?.ok !== true) {
    return answer.ok && answer.value?.ok === false && answer.value.reason === 'invalid-record' ? 'refused' : 'failed';
  }
  return 'written';
}

/**
 * Records the tick. A journal that refuses the record has certainly written
 * nothing, so a short failed record without any model text takes its place.
 * After any other failure the write is uncertain and is not repeated.
 */
async function recordTick(
  base: TickBase,
  decision: TickDecision,
  deps: RunOrchestratorTickDependencies,
): Promise<RunOrchestratorTickResult> {
  const first = await appendRecord(base, decision, deps);
  if (first !== 'refused') {
    return resultOf(base, decision, first);
  }
  const replacement = failedDecision('failed-record-refused', null, decision.usage, decision.attention);
  const second = await appendRecord(base, replacement, deps);
  return resultOf(base, replacement, second === 'written' ? 'written' : 'failed');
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
    let base: TickBase | null;
    try {
      base = prepareTick(request, deps);
    } catch {
      return earlyFailure();
    }
    if (base === null) {
      return earlyFailure();
    }
    let decision: TickDecision;
    try {
      decision = await decide(base, deps);
    } catch {
      decision = {
        ...failedDecision('failed-internal'),
        attention: withStaleAttention(base, EMPTY),
      };
    }
    return recordTick(base, decision, deps);
  }
}
