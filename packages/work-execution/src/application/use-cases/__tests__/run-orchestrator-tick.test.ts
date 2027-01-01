import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  buildOrchestratorSnapshot,
  ORCHESTRATOR_SNAPSHOT_TEXT_MAX_BYTES,
  renderOrchestratorSnapshot,
  snapshotHash,
  type OrchestratorSha256,
} from '../../../domain/orchestrator-snapshot.js';
import {
  DEFAULT_ORCHESTRATOR_TICK_CAPS,
  type OrchestratorTickCaps,
} from '../../../domain/orchestrator-policy.js';
import {
  MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH,
  parseOrchestratorProposals,
  type OrchestratorProposalJsonDecoder,
} from '../../../domain/orchestrator-proposal.js';
import { redactOrchestratorText } from '../../../domain/orchestrator-redaction.js';
import { ORCHESTRATOR_TICK_PROMPT } from '../../../domain/orchestrator-tick-prompt.js';
import { FileOrchestratorTickJournalAdapter } from '../../../infrastructure/adapters/FileOrchestratorTickJournalAdapter.adapter.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
  OrchestratorModelUnavailableReason,
  OrchestratorModelUsage,
} from '../../ports/out/OrchestratorModelPort.out-port.js';
import type {
  OrchestratorJournalWrite,
  OrchestratorTickJournalPort,
  OrchestratorTickRecord,
} from '../../ports/out/OrchestratorTickJournalPort.out-port.js';
import {
  RunOrchestratorTickUseCase,
  type OrchestratorTextRedactor,
  type RunOrchestratorTickDependencies,
} from '../RunOrchestratorTickUseCase.use-case.js';

const NOW = '2026-12-29T10:00:00.000Z';
const ULID = 'A'.repeat(26);
const TICK_ID = `tick-${ULID}`;
const COST_USD = 0.0042;
const SEAT_A = 'seat-a';
const SEAT_B = 'seat-b';
const SEAT_C = 'seat-c';
const PREFIX = 'SHADOW-PROPOSALS ';

const isProxy = (value: unknown): boolean => types.isProxy(value);
const decodeJson: OrchestratorProposalJsonDecoder = (payload: string): unknown => JSON.parse(payload);
const sha256: OrchestratorSha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

function passInput(): Record<string, unknown> {
  return {
    takenAt: NOW,
    halt: 'clear',
    runs: [],
    crashedStarts: 0,
    openPrs: [],
    units: [{
      lane: 'lane-ot-a',
      ready: true,
      hold: false,
      tier2: true,
      fableReviewedBrief: true,
    }],
    findings: [],
    sourcesUnavailable: [],
    ops: {
      releaseRunning: false,
      capacity: [{ host: 'host-a', lanesInUse: 1, lanesMax: 4, gateSlots: 8 }],
    },
  };
}

function oversizedPassInput(): Record<string, unknown> {
  const longValue = 'x'.repeat(128);
  const runs = Array.from({ length: 200 }, (_value, index) => ({
    runId: `run-${String(index).padStart(26, '0')}`,
    workOrderId: longValue,
    state: 'code-review',
    round: 1,
    parkReason: longValue,
    pendingIntent: { step: longValue, reconciliation: 'unread' },
    minutesInState: 0,
    stageLimitMinutes: 0,
    minutesSinceActivity: 0,
  }));
  return {
    ...passInput(),
    runs,
    ops: {
      releaseRunning: false,
      dayState: 'é'.repeat(4_000),
    },
  };
}

function staleReleaseInput(): Record<string, unknown> {
  return {
    ...passInput(),
    ops: {
      releaseRunning: false,
      notes: ['release-stale:60', 'release-stale:90'],
    },
  };
}

function journalRecord(
  overrides: Partial<OrchestratorTickRecord> = {},
): OrchestratorTickRecord {
  return {
    tickId: `tick-${'B'.repeat(26)}`,
    startedAt: NOW,
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: SNAPSHOT_HASH,
    snapshotBytes: Buffer.byteLength(SNAPSHOT_TEXT, 'utf8'),
    seatId: SEAT_A,
    outcome: 'no-op',
    reasoning: 'previous tick',
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

function builtSnapshot() {
  const built = buildOrchestratorSnapshot(passInput(), isProxy);
  if (!built.ok) {
    throw new Error(`test snapshot refused: ${built.reason}`);
  }
  return built.snapshot;
}

const SNAPSHOT = builtSnapshot();
const SNAPSHOT_TEXT = renderOrchestratorSnapshot(SNAPSHOT);
const SNAPSHOT_HASH = snapshotHash(SNAPSHOT, sha256) ?? '';
if (SNAPSHOT_TEXT.length === 0 || SNAPSHOT_HASH.length === 0) {
  throw new Error('test snapshot did not render or hash');
}

function keyed(
  lists: Record<string, unknown> = {},
  rest: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    dispatch: [],
    stop: [],
    resume: [],
    close: [],
    acks: [],
    escalate_to_owner: [],
    ...lists,
    ...rest,
  };
}

function proposalLine(payload: string): string {
  return `${PREFIX}${payload}`;
}

function answer(reasoning: string, payload: Record<string, unknown>): string {
  return `${reasoning}\n${proposalLine(JSON.stringify(payload))}`;
}

function usage(costUsd: number | null = COST_USD): OrchestratorModelUsage {
  return { inputTokens: 120, outputTokens: 40, costUsd, durationMs: 750 };
}

function answered(seatId: string, text: string, u = usage()): OrchestratorModelResult {
  return { kind: 'answered', seatId, text, usage: u };
}

function unavailable(
  seatId: string,
  reason: OrchestratorModelUnavailableReason = 'quota',
): OrchestratorModelResult {
  return { kind: 'unavailable', seatId, reason };
}

interface AskCall {
  readonly seatId: string;
  readonly request: Parameters<OrchestratorModelPort['ask']>[0];
}

function fakeModel(
  seatId: string,
  respond: (request: AskCall['request']) => OrchestratorModelResult | Promise<OrchestratorModelResult>,
  calls: AskCall[],
): OrchestratorModelPort {
  return {
    seatId,
    ask: async (request) => {
      calls.push({ seatId, request });
      return respond(request);
    },
  };
}

interface HarnessOptions {
  readonly models?: (calls: AskCall[]) => readonly OrchestratorModelPort[];
  readonly appendResult?: OrchestratorJournalWrite;
  readonly appendThrows?: boolean;
  readonly appendNever?: boolean;
  readonly journalRecords?: readonly OrchestratorTickRecord[];
  readonly journalListThrows?: boolean;
  readonly journalListNever?: boolean;
  readonly overrides?: Partial<RunOrchestratorTickDependencies>;
  readonly omit?: readonly (keyof RunOrchestratorTickDependencies)[];
}

interface Harness {
  readonly useCase: RunOrchestratorTickUseCase;
  readonly askCalls: AskCall[];
  readonly records: OrchestratorTickRecord[];
  readonly appendCalls: number;
  readonly listCalls: number;
  readonly listQueries: Array<{ limit: number }>;
  readonly redactCalls: Array<{ text: unknown; maxBytes: unknown }>;
}

function harness(options: HarnessOptions = {}): Harness {
  const askCalls: AskCall[] = [];
  const records: OrchestratorTickRecord[] = [];
  const listQueries: Array<{ limit: number }> = [];
  let appendCalls = 0;
  let listCalls = 0;
  const redactCalls: Array<{ text: unknown; maxBytes: unknown }> = [];
  const redact: typeof redactOrchestratorText = (text, maxBytes) => {
    redactCalls.push({ text, maxBytes });
    return redactOrchestratorText(text, maxBytes);
  };
  const defaultAnswer = answer('The queue is calm; one unit can start.', keyed({
    dispatch: [{ lane: 'lane-ot-a', reason: 'ready for dispatch' }],
  }));
  const models = options.models
    ? options.models(askCalls)
    : [fakeModel(SEAT_A, () => answered(SEAT_A, defaultAnswer), askCalls)];
  const journal: Pick<OrchestratorTickJournalPort, 'append' | 'list'> = {
    list: async (query) => {
      listCalls += 1;
      listQueries.push({ limit: query.limit });
      if (options.journalListNever) {
        return await new Promise<readonly OrchestratorTickRecord[]>(() => {});
      }
      if (options.journalListThrows) {
        throw new Error('MARK-JOURNAL-LIST');
      }
      return options.journalRecords ?? [];
    },
    append: async (record) => {
      appendCalls += 1;
      records.push(record);
      if (options.appendNever) {
        return await new Promise<OrchestratorJournalWrite>(() => {});
      }
      if (options.appendThrows) {
        throw new Error('MARK-JOURNAL-IO');
      }
      return options.appendResult ?? { ok: true };
    },
  };
  const deps: Record<string, unknown> = {
    models,
    journal,
    nowIso: () => NOW,
    newUlid: () => ULID,
    sha256,
    caps: { ...DEFAULT_ORCHESTRATOR_TICK_CAPS },
    modelTimeoutMs: 1_000,
    tickDeadlineMs: 5_000,
    redact,
    decodeJson,
    isProxy,
    ...options.overrides,
  };
  for (const key of options.omit ?? []) {
    delete deps[key];
  }
  return {
    useCase: new RunOrchestratorTickUseCase(deps as unknown as RunOrchestratorTickDependencies),
    askCalls,
    records,
    get appendCalls() {
      return appendCalls;
    },
    get listCalls() {
      return listCalls;
    },
    listQueries,
    redactCalls,
  };
}

function expectedAsk(seatId: string): AskCall {
  return {
    seatId,
    request: {
      tickId: TICK_ID,
      prompt: ORCHESTRATOR_TICK_PROMPT,
      snapshotText: SNAPSHOT_TEXT,
      timeoutMs: 1_000,
    },
  };
}

describe('RunOrchestratorTickUseCase', () => {
  it('falls back to the next model when one is unavailable or throws', async () => {
    const text = answer('One unit is ready; the halt is clear.', keyed({
      dispatch: [{ lane: 'lane-ot-a', reason: 'ready for dispatch' }],
    }));
    const h = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => unavailable(SEAT_A, 'quota'), calls),
        fakeModel(SEAT_B, () => {
          throw new Error('MARK-MODEL-TRANSPORT');
        }, calls),
        fakeModel(SEAT_C, () => answered(SEAT_C, text, usage(0.007)), calls),
      ],
    });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'proposed',
      journal: 'written',
      attention: [],
      seatId: SEAT_C,
      proposals: 1,
      accepted: 1,
      costUsd: 0.007,
    });
    expect(h.askCalls).toEqual([expectedAsk(SEAT_A), expectedAsk(SEAT_B), expectedAsk(SEAT_C)]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      tickId: TICK_ID,
      startedAt: NOW,
      modeConfigured: 'shadow',
      modeApplied: 'shadow',
      snapshotHash: SNAPSHOT_HASH,
      snapshotBytes: Buffer.byteLength(SNAPSHOT_TEXT, 'utf8'),
      seatId: SEAT_C,
      outcome: 'proposed',
      proposals: [{ kind: 'dispatch', lane: 'lane-ot-a', reason: 'ready for dispatch' }],
      verdicts: [{ index: 0, accepted: true, code: 'accepted' }],
      actions: [],
      usage: usage(0.007),
      appliedFor: null,
    });
    expect(h.records[0].reasoning).toContain('One unit is ready; the halt is clear.');
  });

  it('turns a synchronously thrown model call into one failed answer and asks the next model', async () => {
    const text = answer('The queue is calm; one unit can start.', keyed({
      dispatch: [{ lane: 'lane-ot-a', reason: 'ready for dispatch' }],
    }));
    const h = harness({
      models: (askCalls) => [
        {
          seatId: SEAT_A,
          ask: (request) => {
            askCalls.push({ seatId: SEAT_A, request });
            throw new Error('MARK-MODEL-SYNCHRONOUS-THROW');
          },
        },
        fakeModel(SEAT_B, () => answered(SEAT_B, text), askCalls),
      ],
    });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('proposed');
    expect(result.seatId).toBe(SEAT_B);
    expect(h.askCalls.map((call) => call.seatId)).toEqual([SEAT_A, SEAT_B]);
    expect(h.appendCalls).toBe(1);
  });

  it('records model-unavailable with one attention signal when every model fails', async () => {
    const h = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => unavailable(SEAT_A, 'timeout'), calls),
        fakeModel(SEAT_B, () => {
          throw new Error('MARK-MODEL-TRANSPORT');
        }, calls),
        fakeModel(SEAT_C, () => unavailable(SEAT_C, 'empty'), calls),
      ],
    });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'model-unavailable',
      journal: 'written',
      attention: ['orchestrator-tick-no-model'],
      seatId: null,
      proposals: 0,
      accepted: 0,
      costUsd: null,
    });
    expect(h.askCalls).toEqual([expectedAsk(SEAT_A), expectedAsk(SEAT_B), expectedAsk(SEAT_C)]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      tickId: TICK_ID,
      startedAt: NOW,
      modeConfigured: 'shadow',
      modeApplied: 'shadow',
      snapshotHash: SNAPSHOT_HASH,
      snapshotBytes: Buffer.byteLength(SNAPSHOT_TEXT, 'utf8'),
      seatId: null,
      outcome: 'model-unavailable',
      reasoning: 'model-unavailable',
      proposals: [],
      verdicts: [],
      actions: [],
      usage: null,
      appliedFor: null,
    });
  });

  it('records an unparseable answer and takes no action', async () => {
    // Every hostile answer below is refused by parseOrchestratorProposals as a
    // typed result `{ ok: false, reason }` — never a thrown error. The use case
    // makes no second reader of the answer and maps each refusal to
    // `unparseable` with one fixed `parse-<reason>` reasoning line, no retry.
    const hostile: ReadonlyArray<{ readonly category: string; readonly text: string; readonly reason: string }> = [
      // Bounded bytes: an answer over the parser's bound.
      {
        category: 'bounded bytes',
        text: 'x'.repeat(MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH + 1),
        reason: 'too-long',
      },
      // Schema validation: text that does not parse, a missing field, a null, a wrong type.
      {
        category: 'schema: text that does not parse',
        text: `${PREFIX}{not json`,
        reason: 'malformed-json',
      },
      {
        category: 'schema: a missing field',
        text: proposalLine(JSON.stringify({
          dispatch: [], stop: [], resume: [], close: [], escalate_to_owner: [],
        })),
        reason: 'malformed-item',
      },
      {
        category: 'schema: a null',
        text: proposalLine('null'),
        reason: 'malformed-item',
      },
      {
        category: 'schema: a wrong type',
        text: proposalLine(JSON.stringify(keyed({ dispatch: 7 }))),
        reason: 'malformed-item',
      },
      // Exact keys: an unknown key.
      {
        category: 'exact keys: an unknown key',
        text: proposalLine(JSON.stringify(keyed({ merge: [] }))),
        reason: 'unknown-key',
      },
      // Reserved keys: __proto__, constructor, prototype.
      {
        category: 'reserved keys: __proto__',
        text: `${PREFIX}{"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"__proto__":{"polluted":true}}`,
        reason: 'unknown-key',
      },
      {
        category: 'reserved keys: constructor',
        text: proposalLine(JSON.stringify(keyed({}, { constructor: [] }))),
        reason: 'unknown-key',
      },
      {
        category: 'reserved keys: prototype',
        text: proposalLine(JSON.stringify(keyed({}, { prototype: [] }))),
        reason: 'unknown-key',
      },
      // An array-like object where an array is declared.
      {
        category: 'array-like object',
        text: proposalLine(JSON.stringify(keyed({
          acks: { 0: { id: '2026-12-18 14:05 ET', reason: 'seen' }, length: 1 },
        }))),
        reason: 'malformed-item',
      },
    ];

    const reasonings: string[] = [];
    for (const sample of hostile) {
      // The parser's own contract is a typed refusal with a named reason.
      expect(parseOrchestratorProposals(sample.text, decodeJson, isProxy), sample.category).toEqual({
        ok: false,
        reason: sample.reason,
      });

      const h = harness({
        models: (calls) => [
          fakeModel(SEAT_A, () => answered(SEAT_A, sample.text, usage()), calls),
          fakeModel(SEAT_B, () => answered(SEAT_B, answer('retry', keyed()), usage()), calls),
        ],
      });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

      expect(result, sample.category).toEqual({
        tickId: TICK_ID,
        outcome: 'unparseable',
        journal: 'written',
        attention: [],
        seatId: SEAT_A,
        proposals: 0,
        accepted: 0,
        costUsd: COST_USD,
      });
      // No retry: the second model is never asked and one append happens.
      expect(h.askCalls.map((call) => call.seatId), sample.category).toEqual([SEAT_A]);
      expect(h.appendCalls, sample.category).toBe(1);
      expect(h.records[0].reasoning, sample.category).toBe(`parse-${sample.reason}`);
      expect(h.records[0].proposals, sample.category).toEqual([]);
      expect(h.records[0].verdicts, sample.category).toEqual([]);
      expect(h.records[0].actions, sample.category).toEqual([]);
      expect(h.records[0].appliedFor, sample.category).toBeNull();
      expect(h.records[0].usage, sample.category).toEqual(usage());
      reasonings.push(h.records[0].reasoning);
    }
    // Distinct parser refusals yield distinct fixed lines, so a constant
    // implementation cannot satisfy this test.
    expect(new Set(reasonings).size).toBeGreaterThan(2);
  });

  it('runs a request for act mode as shadow and says so', async () => {
    const h = harness();

    const result = await h.useCase.execute({ mode: 'act', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'proposed',
      journal: 'written',
      attention: [],
      seatId: SEAT_A,
      proposals: 1,
      accepted: 1,
      costUsd: COST_USD,
    });
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      modeConfigured: 'act',
      modeApplied: 'shadow',
      actions: [],
      appliedFor: null,
    });
  });

  it('fails closed without a detector, a decoder or a timeout', async () => {
    for (const omit of ['isProxy', 'decodeJson', 'modelTimeoutMs', 'tickDeadlineMs'] as const) {
      const h = harness({ omit: [omit] });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result, omit).toEqual({
        tickId: null,
        outcome: 'failed',
        journal: 'not-attempted',
        attention: [],
        seatId: null,
        proposals: 0,
        accepted: 0,
        costUsd: null,
      });
      expect(h.askCalls, omit).toEqual([]);
      expect(h.appendCalls, omit).toBe(0);
    }
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const h = harness({ overrides: { modelTimeoutMs: bad, tickDeadlineMs: bad } });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome, String(bad)).toBe('failed');
      expect(result.journal, String(bad)).toBe('not-attempted');
      expect(h.askCalls, String(bad)).toEqual([]);
      expect(h.appendCalls, String(bad)).toBe(0);
    }
    for (const overrides of [
      { maxSkipMinutes: 0 },
      { maxSkipMinutes: 1.5 },
      { appendTimeoutMs: 0 },
      { appendTimeoutMs: Number.NaN },
    ]) {
      const h = harness({ overrides });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome, JSON.stringify(overrides)).toBe('failed');
      expect(result.journal, JSON.stringify(overrides)).toBe('not-attempted');
      expect(h.askCalls, JSON.stringify(overrides)).toEqual([]);
      expect(h.appendCalls, JSON.stringify(overrides)).toBe(0);
    }
    // Control: the complete dependency set does run.
    const control = harness();
    expect((await control.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('proposed');
  });

  it('records failed and calls no model when the snapshot cannot be built', async () => {
    const h = harness();

    const result = await h.useCase.execute({ mode: 'shadow', input: null });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'failed',
      journal: 'written',
      attention: [],
      seatId: null,
      proposals: 0,
      accepted: 0,
      costUsd: null,
    });
    expect(h.askCalls).toEqual([]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      tickId: TICK_ID,
      startedAt: NOW,
      modeConfigured: 'shadow',
      modeApplied: 'shadow',
      snapshotHash: 'none',
      snapshotBytes: 0,
      seatId: null,
      outcome: 'failed',
      proposals: [],
      verdicts: [],
      actions: [],
      usage: null,
      appliedFor: null,
    });
    expect(h.records[0].reasoning).toBe('failed-snapshot-malformed-input');
  });

  it('returns a failed journal append instead of throwing', async () => {
    const io = harness({ appendResult: { ok: false, reason: 'io' } });
    expect(await io.useCase.execute({ mode: 'shadow', input: passInput() })).toEqual({
      tickId: TICK_ID,
      outcome: 'proposed',
      journal: 'failed',
      attention: [],
      seatId: SEAT_A,
      proposals: 1,
      accepted: 1,
      costUsd: COST_USD,
    });
    expect(io.appendCalls).toBe(1);
    const refusing = harness({ appendResult: { ok: false, reason: 'invalid-record' } });
    expect(await refusing.useCase.execute({ mode: 'shadow', input: passInput() })).toEqual({
      tickId: TICK_ID,
      outcome: 'failed',
      journal: 'failed',
      attention: [],
      seatId: null,
      proposals: 0,
      accepted: 0,
      costUsd: COST_USD,
    });
    expect(refusing.appendCalls).toBe(2);
    const throwing = harness({ appendThrows: true });
    const result = await throwing.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(result.journal).toBe('failed');
    expect(throwing.appendCalls).toBe(1);
  });

  it('journals reasoning redacted with the watch note and dropped acks', async () => {
    const SECRET = ['sk', '-', 'A'.repeat(24)].join('');
    const WATCH_SECRET = ['gh', 'p_', 'A'.repeat(30)].join('');
    const reasoning = `Checked the queue; token ${SECRET} was present.`;
    const watchNote = `Inspect ${WATCH_SECRET} next`;
    const text = answer(reasoning, keyed({
      acks: [{ id: 'header (with brackets)', reason: 'seen' }],
    }, { watch_next: watchNote }));
    const parsed = parseOrchestratorProposals(text, decodeJson, isProxy);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error('test answer did not parse');
    }
    expect(parsed.droppedAcks).toBe(1);

    const h = harness({
      models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, text), calls)],
    });
    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('no-op');
    expect(result.proposals).toBe(0);
    expect(h.appendCalls).toBe(1);
    const record = h.records[0];
    expect(record.reasoning).toContain('[redacted:openai-style-key]');
    expect(record.reasoning).toContain('[redacted:github-token]');
    expect(record.reasoning).not.toContain(SECRET);
    expect(record.reasoning).not.toContain(WATCH_SECRET);
    expect(record.reasoning).toContain(`watch-next: Inspect [redacted:github-token] next`);
    expect(record.reasoning).toContain('dropped-acks: 1');
    expect(Buffer.byteLength(record.reasoning, 'utf8')).toBeLessThanOrEqual(65_536);
    // The base reasoning and the watch note are each redacted on their own.
    expect(h.redactCalls).toContainEqual({ text: parsed.reasoning, maxBytes: 60_000 });
    expect(h.redactCalls).toContainEqual({ text: watchNote, maxBytes: 2_048 });
  });

  it('records no-op with empty proposals and verdicts', async () => {
    const h = harness({
      models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, answer('Nothing to do.', keyed())), calls)],
    });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'no-op',
      journal: 'written',
      attention: [],
      seatId: SEAT_A,
      proposals: 0,
      accepted: 0,
      costUsd: COST_USD,
    });
    expect(h.records[0].proposals).toEqual([]);
    expect(h.records[0].verdicts).toEqual([]);
    expect(h.records[0].actions).toEqual([]);
  });

  it('records failed and skips models when the hash cannot be computed', async () => {
    const h = harness({ overrides: { sha256: () => '' } });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('failed');
    expect(result.journal).toBe('written');
    expect(result.tickId).toBe(TICK_ID);
    expect(h.askCalls).toEqual([]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      snapshotHash: 'none',
      snapshotBytes: 0,
      outcome: 'failed',
      proposals: [],
      verdicts: [],
      actions: [],
      usage: null,
      appliedFor: null,
    });
    expect(h.records[0].reasoning).toBe('failed-hash');
  });

  it('records failed when the policy refuses', async () => {
    const caps: OrchestratorTickCaps = { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, dispatch: -1 };
    const h = harness({ overrides: { caps } });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('failed');
    expect(result.journal).toBe('written');
    expect(result.proposals).toBe(0);
    expect(result.accepted).toBe(0);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      outcome: 'failed',
      reasoning: 'failed-policy-malformed-input',
      proposals: [],
      verdicts: [],
      actions: [],
      appliedFor: null,
    });
  });

  it('appends nothing without a valid tick id or time', async () => {
    for (const overrides of [
      { newUlid: () => 'short' },
      { newUlid: () => 'lower' + 'a'.repeat(21) },
      { nowIso: () => 'not a time' },
      { nowIso: () => '2026' },
      { nowIso: () => '2026-02-30T10:00:00.000Z' },
      { newUlid: () => {
        throw new Error('MARK-ID');
      } },
      { nowIso: () => {
        throw new Error('MARK-CLOCK');
      } },
    ]) {
      const h = harness({ overrides });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome).toBe('failed');
      expect(result.journal).toBe('not-attempted');
      expect(h.askCalls).toEqual([]);
      expect(h.appendCalls).toBe(0);
    }
  });

  it('skips the model call when the snapshot is unchanged inside the skip window', async () => {
    const previous = journalRecord({
      outcome: 'proposed',
      startedAt: '2026-12-29T09:59:00.000Z',
    });
    const skipped = journalRecord({
      outcome: 'skipped-unchanged',
      startedAt: NOW,
    });
    const h = harness({ journalRecords: [skipped, previous] });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'skipped-unchanged',
      journal: 'written',
      attention: [],
      seatId: null,
      proposals: 0,
      accepted: 0,
      costUsd: null,
    });
    expect(h.listQueries).toEqual([{ limit: 64 }]);
    expect(h.askCalls).toEqual([]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      outcome: 'skipped-unchanged',
      seatId: null,
      proposals: [],
      verdicts: [],
      usage: null,
    });
  });

  it('asks again after a failed tick and when no record proves a skip', async () => {
    const old = journalRecord({
      outcome: 'proposed',
      startedAt: '2026-12-29T07:58:00.000Z',
    });
    const otherHash = journalRecord({
      outcome: 'no-op',
      snapshotHash: 'f'.repeat(64),
    });
    const cases: readonly (readonly OrchestratorTickRecord[])[] = [
      [journalRecord({ outcome: 'failed' })],
      [journalRecord({ outcome: 'model-unavailable' })],
      [journalRecord({ outcome: 'unparseable' })],
      [journalRecord({ outcome: 'failed' }), journalRecord({ outcome: 'proposed' })],
      [],
      [old],
      [otherHash],
      [journalRecord({
        outcome: 'proposed',
        startedAt: '2026-12-29T10:01:00.000Z',
      })],
    ];

    for (const journalRecords of cases) {
      const h = harness({ journalRecords });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

      expect(result.outcome).toBe('proposed');
      expect(h.askCalls).toHaveLength(1);
      expect(h.appendCalls).toBe(1);
    }

    const shortWindow = harness({
      journalRecords: [journalRecord({
        outcome: 'no-op',
        startedAt: '2026-12-29T09:55:00.000Z',
      })],
      overrides: { maxSkipMinutes: 5 },
    });
    expect((await shortWindow.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('proposed');
    expect(shortWindow.askCalls).toHaveLength(1);
  });

  it('records failed when the journal list throws', async () => {
    const h = harness({ journalListThrows: true });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toEqual({
      tickId: TICK_ID,
      outcome: 'failed',
      journal: 'written',
      attention: ['orchestrator-tick-journal-unreadable'],
      seatId: null,
      proposals: 0,
      accepted: 0,
      costUsd: null,
    });
    expect(h.listCalls).toBe(1);
    expect(h.askCalls).toEqual([]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0]).toMatchObject({
      outcome: 'failed',
      seatId: null,
      proposals: [],
      verdicts: [],
      usage: null,
    });
  });

  it('records failed with snapshot-too-large without calling a model', async () => {
    const input = oversizedPassInput();
    const built = buildOrchestratorSnapshot(input, isProxy);
    if (!built.ok) {
      throw new Error(`test snapshot refused: ${built.reason}`);
    }
    const rendered = renderOrchestratorSnapshot(built.snapshot);
    const bytes = Buffer.byteLength(rendered, 'utf8');
    expect(bytes).toBeGreaterThan(ORCHESTRATOR_SNAPSHOT_TEXT_MAX_BYTES);
    const h = harness();

    const result = await h.useCase.execute({ mode: 'shadow', input });

    expect(result.outcome).toBe('failed');
    expect(result.journal).toBe('written');
    expect(result.attention).toEqual([]);
    expect(h.listCalls).toBe(0);
    expect(h.askCalls).toEqual([]);
    expect(h.appendCalls).toBe(1);
    expect(h.records[0].reasoning).toBe(`snapshot-too-large bytes=${bytes}`);
    expect(h.records[0].snapshotBytes).toBe(bytes);

    const hashThrow = harness({
      overrides: { sha256: () => {
        throw new Error('MARK-HASH');
      } },
    });
    const hashResult = await hashThrow.useCase.execute({ mode: 'shadow', input });
    expect(hashResult.outcome).toBe('failed');
    expect(hashThrow.records[0].reasoning).toBe(`snapshot-too-large bytes=${bytes}`);
    expect(hashThrow.askCalls).toEqual([]);
  });

  it('asks no further model after the tick deadline', async () => {
    let reads = 0;
    const h = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => new Promise<OrchestratorModelResult>(() => {}), calls),
        fakeModel(SEAT_B, () => new Promise<OrchestratorModelResult>(() => {}), calls),
      ],
      overrides: {
        tickDeadlineMs: 20,
        nowIso: () => {
          reads += 1;
          if (reads < 3) {
            return NOW;
          }
          return new Date(Date.parse(NOW) + 20).toISOString();
        },
      },
    });

    const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('model-unavailable');
    expect(result.attention).toEqual(['orchestrator-tick-no-model']);
    expect(h.askCalls.map((call) => call.seatId)).toEqual([SEAT_A]);
    expect(h.appendCalls).toBe(1);

    const bounded = harness({
      overrides: { modelTimeoutMs: 1_000, tickDeadlineMs: 500 },
    });
    expect((await bounded.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('proposed');
    expect(bounded.askCalls[0]?.request.timeoutMs).toBe(500);

    let unreadableReads = 0;
    const unreadableClock = harness({
      overrides: {
        nowIso: () => {
          unreadableReads += 1;
          if (unreadableReads === 1) {
            return NOW;
          }
          throw new Error('MARK-CLOCK');
        },
      },
    });
    expect((await unreadableClock.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('model-unavailable');
    expect(unreadableClock.askCalls).toEqual([]);
  }, 1_000);

  it('raises one stale release attention signal per tick', async () => {
    const h = harness();

    const result = await h.useCase.execute({ mode: 'shadow', input: staleReleaseInput() });

    expect(result.attention).toEqual(['orchestrator-release-stale']);
    expect(result.attention.filter((signal) => signal === 'orchestrator-release-stale')).toHaveLength(1);

    const failed = harness({ journalListThrows: true });
    const failedResult = await failed.useCase.execute({ mode: 'shadow', input: staleReleaseInput() });
    expect(failedResult.outcome).toBe('failed');
    expect(failedResult.attention.filter((signal) => signal === 'orchestrator-release-stale')).toHaveLength(1);

    const hashFailure = harness({
      overrides: { sha256: () => {
        throw new Error('MARK-HASH');
      } },
    });
    const hashResult = await hashFailure.useCase.execute({ mode: 'shadow', input: staleReleaseInput() });
    expect(hashResult.outcome).toBe('failed');
    expect(hashResult.attention.filter((signal) => signal === 'orchestrator-release-stale')).toHaveLength(1);
  });

  it('enforces deadlines on never-resolving ask and append without making a second append', async () => {
    const unreadable = harness({
      journalListNever: true,
      overrides: { appendTimeoutMs: 10 },
    });
    const unreadableResult = await unreadable.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(unreadableResult.outcome).toBe('failed');
    expect(unreadableResult.attention).toContain('orchestrator-tick-journal-unreadable');
    expect(unreadable.askCalls).toEqual([]);
    expect(unreadable.appendCalls).toBe(1);

    const waitingModel = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => new Promise<OrchestratorModelResult>(() => {}), calls),
      ],
      overrides: { modelTimeoutMs: 10, tickDeadlineMs: 1_000 },
    });
    const waitingResult = await waitingModel.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(waitingResult.outcome).toBe('model-unavailable');
    expect(waitingModel.askCalls).toHaveLength(1);
    expect(waitingModel.appendCalls).toBe(1);

    const waitingJournal = harness({
      appendNever: true,
      overrides: { appendTimeoutMs: 10 },
    });
    const waitingJournalResult = await waitingJournal.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(waitingJournalResult.journal).toBe('failed');
    expect(waitingJournal.appendCalls).toBe(1);
  }, 2_000);

  it('records failed on redactor failure answer, throwing redact or sha256, invalid costUsd, or oversized seatId', async () => {
    const text = answer('Nothing should be accepted.', keyed());

    const redactorFailure = harness({
      models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, text), calls)],
      overrides: { redact: () => ({ text: '', truncated: true, redactions: 0 }) },
    });
    expect((await redactorFailure.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('failed');
    expect(redactorFailure.records[0]).toMatchObject({ outcome: 'failed', proposals: [] });

    const redactorThrow = harness({
      models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, text), calls)],
      overrides: { redact: () => {
        throw new Error('MARK-REDACTOR');
      } },
    });
    expect((await redactorThrow.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('failed');

    const hashThrow = harness({
      overrides: { sha256: () => {
        throw new Error('MARK-HASH');
      } },
    });
    const hashResult = await hashThrow.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(hashResult.outcome).toBe('failed');
    expect(hashThrow.askCalls).toEqual([]);

    const usageWithoutCost = {
      inputTokens: 120,
      outputTokens: 40,
      durationMs: 750,
    } as unknown as OrchestratorModelUsage;
    const absentCost = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => answered(SEAT_A, text, usageWithoutCost), calls),
      ],
    });
    expect((await absentCost.useCase.execute({ mode: 'shadow', input: passInput() })).outcome).toBe('no-op');
    expect(absentCost.records[0].usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      costUsd: null,
      durationMs: 750,
    });

    for (const costUsd of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalidCost = harness({
        models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, text, usage(costUsd)), calls)],
      });
      const result = await invalidCost.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome, String(costUsd)).toBe('failed');
      expect(invalidCost.records[0]).toMatchObject({ outcome: 'failed', seatId: null, usage: null });
    }

    for (const invalidUsage of [
      { ...usage(), inputTokens: -1 },
      { ...usage(), outputTokens: -1 },
      { ...usage(), durationMs: -1 },
      { ...usage(), durationMs: 1.5 },
      { ...usage(), durationMs: Number.NaN },
    ]) {
      const badUsage = harness({
        models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, text, invalidUsage), calls)],
      });
      const result = await badUsage.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome, JSON.stringify(invalidUsage)).toBe('failed');
      expect(badUsage.records[0]).toMatchObject({ outcome: 'failed', seatId: null, usage: null });
    }

    for (const seatId of ['', 's'.repeat(129)]) {
      const invalidSeat = harness({
        models: (calls) => [fakeModel(SEAT_A, () => answered(seatId, text), calls)],
      });
      const result = await invalidSeat.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result.outcome, seatId).toBe('failed');
      expect(invalidSeat.records[0]).toMatchObject({ outcome: 'failed', seatId: null, usage: null });
    }
  });

  it('prevents model text lines starting with dropped-acks or watch-next from mimicking appended metadata and bounds long answers at 60000 bytes', async () => {
    const forgedWatch = '  watch-next: forged-note';
    const forgedReasoning = [
      'watch-next: forged-reasoning',
      '  dropped-acks: 7',
      'dropped-acks: 8',
      '\rwatch-next: carriage-return',
      '\u2028watch-next: line-separator',
      '\u2029  dropped-acks: paragraph-separator',
    ].join('\n');
    const forged = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => answered(SEAT_A, answer(forgedReasoning, keyed({}, { watch_next: forgedWatch }))), calls),
      ],
    });

    const forgedResult = await forged.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(forgedResult.outcome).toBe('no-op');
    const reasoning = forged.records[0].reasoning;
    const lines = reasoning.split(/\r\n|[\n\r\u2028\u2029]/);
    expect(lines.filter((line) => /^[ \t]*dropped-acks:/.test(line))).toEqual([]);
    expect(lines.filter((line) => /^[ \t]*watch-next:/.test(line))).toHaveLength(1);
    expect(lines.some((line) => line.includes('carriage-return'))).toBe(true);
    expect(lines.some((line) => line.includes('line-separator'))).toBe(true);
    expect(lines.some((line) => line.includes('paragraph-separator'))).toBe(true);
    expect(Buffer.byteLength(reasoning, 'utf8')).toBeLessThanOrEqual(65_536);

    const long = harness({
      models: (calls) => [
        fakeModel(SEAT_A, () => answered(SEAT_A, answer('z'.repeat(70_000), keyed())), calls),
      ],
    });
    const longResult = await long.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(longResult.outcome).toBe('no-op');
    expect(Buffer.byteLength(long.records[0].reasoning, 'utf8')).toBe(60_000);
  });

  it('keeps a label hidden behind invisible characters from becoming a metadata line', async () => {
    const hidden = ['\u200Bwatch-next: zero-width', ' \u2060\u200B dropped-acks: 9'].join('\n');
    const strips = (text: unknown): string => String(text).replace(/\p{Cf}/gu, '');
    const metadata = (reasoning: string): string[] =>
      strips(reasoning).split(/[\n\r\u2028\u2029]/).filter((line) => /^\s*(?:watch-next|dropped-acks):/.test(line));
    const redactors: readonly OrchestratorTextRedactor[] = [
      redactOrchestratorText,
      (text) => ({ text: String(text), redactions: 0, truncated: false }),
    ];

    const split = 'wat\u200Bch-next: split';
    const setupSplit = harness({
      models: (calls) => [fakeModel(SEAT_A, () => answered(SEAT_A, answer(split, keyed())), calls)],
    });
    await setupSplit.useCase.execute({ mode: 'shadow', input: passInput() });
    expect(setupSplit.records[0].reasoning.trimEnd()).toBe('watch~next: split');

    for (const redact of redactors) {
      const setup = harness({
        overrides: { redact },
        models: (calls) => [
          fakeModel(SEAT_A, () => answered(SEAT_A, answer(hidden, keyed({}, { watch_next: 'ordinary' }))), calls),
        ],
      });

      const result = await setup.useCase.execute({ mode: 'shadow', input: passInput() });

      expect(result.outcome).toBe('no-op');
      expect(metadata(setup.records[0].reasoning)).toEqual(['watch-next: ordinary']);
    }
  });

  it('escapes labels in an answer of blank lines without a long scan', async () => {
    const setup = harness({
      models: (calls) => [
        // The blank lines before a line that is no label are the slow case for a prefix that crosses line ends.
        fakeModel(SEAT_A, () => answered(SEAT_A, answer(`x${'\n'.repeat(50_000)}x${'\u2028'.repeat(500)}${' '.repeat(5_000)}watch-next: x`, keyed())), calls),
      ],
    });
    const startedMs = performance.now();

    const result = await setup.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result.outcome).toBe('no-op');
    expect(setup.records[0].reasoning).toContain('watch~next: x');
    // Takes milliseconds; a prefix that crosses line ends takes more than half a minute.
    expect(performance.now() - startedMs).toBeLessThan(10_000);
  }, 60_000);

  it('redacts the free texts of a proposal so that the real journal accepts the record', async () => {
    const sample = ['AKIA', '0123456789ABCDEF'].join('');
    const journal = new FileOrchestratorTickJournalAdapter();
    const setup = harness({
      overrides: { journal },
      models: (calls) => [
        fakeModel(SEAT_A, () => answered(SEAT_A, answer('Two proposals.', keyed({
          dispatch: [{ lane: 'lane-ot-a', reason: `start it with ${sample}` }],
          escalate_to_owner: [{ text: `look at ${sample}`, reason: 'needs a decision' }],
        }))), calls),
      ],
    });

    const result = await setup.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toMatchObject({ outcome: 'proposed', journal: 'written', proposals: 2 });
    const [stored] = await journal.list({ limit: 1 });
    expect(JSON.stringify(stored)).not.toContain(sample);
    expect(stored.proposals[0]).toMatchObject({ kind: 'dispatch', lane: 'lane-ot-a' });
    expect(stored.proposals[0].reason).toMatch(/^start it with \[redacted/);
    expect(stored.proposals[1]).toMatchObject({ kind: 'escalateToOwner', reason: 'needs a decision' });
  });

  it('records a short failed tick when the real journal refuses the record', async () => {
    const journal = new FileOrchestratorTickJournalAdapter();
    const setup = harness({
      overrides: { journal },
      models: (calls) => [
        fakeModel(SEAT_A, () => answered(SEAT_A, answer(['xAKIA', '0123456789ABCDEF'].join(''), keyed())), calls),
      ],
    });

    const result = await setup.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toMatchObject({ outcome: 'failed', journal: 'written', proposals: 0, seatId: null });
    const stored = await journal.list({ limit: 5 });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ outcome: 'failed', reasoning: 'failed-record-refused', proposals: [] });
  });

  it('waits for the model when a timeout is longer than a timer can be', async () => {
    const setup = harness({
      overrides: { modelTimeoutMs: 2 ** 40, tickDeadlineMs: 2 ** 40, appendTimeoutMs: 2 ** 40 },
      models: (calls) => [
        fakeModel(SEAT_A, async () => {
          await new Promise((resolve) => { setTimeout(resolve, 20); });
          return answered(SEAT_A, answer('Slow but fine.', keyed()));
        }, calls),
      ],
    });

    const result = await setup.useCase.execute({ mode: 'shadow', input: passInput() });

    expect(result).toMatchObject({ outcome: 'no-op', journal: 'written' });
  });
});
