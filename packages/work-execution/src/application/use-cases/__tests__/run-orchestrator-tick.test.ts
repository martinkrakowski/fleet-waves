import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  buildOrchestratorSnapshot,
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
  readonly overrides?: Partial<RunOrchestratorTickDependencies>;
  readonly omit?: readonly (keyof RunOrchestratorTickDependencies)[];
}

interface Harness {
  readonly useCase: RunOrchestratorTickUseCase;
  readonly askCalls: AskCall[];
  readonly records: OrchestratorTickRecord[];
  readonly appendCalls: number;
  readonly redactCalls: Array<{ text: unknown; maxBytes: unknown }>;
}

function harness(options: HarnessOptions = {}): Harness {
  const askCalls: AskCall[] = [];
  const records: OrchestratorTickRecord[] = [];
  let appendCalls = 0;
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
  const journal: Pick<OrchestratorTickJournalPort, 'append'> = {
    append: async (record) => {
      appendCalls += 1;
      records.push(record);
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
    for (const write of [
      { ok: false, reason: 'io' },
      { ok: false, reason: 'invalid-record' },
    ] as const) {
      const h = harness({ appendResult: write });
      const result = await h.useCase.execute({ mode: 'shadow', input: passInput() });
      expect(result, write.reason).toEqual({
        tickId: TICK_ID,
        outcome: 'proposed',
        journal: 'failed',
        attention: [],
        seatId: SEAT_A,
        proposals: 1,
        accepted: 1,
        costUsd: COST_USD,
      });
      expect(h.appendCalls, write.reason).toBe(1);
    }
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
});
