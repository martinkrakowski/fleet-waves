/**
 * Tests for `laneRunSpans` (OT1b-1): the conducted run's trace — root, rounds,
 * keyed steps, stop requests, CI waits — with deterministic ids, prefix
 * stability and the never-sent rule for raw operator ids. The fixture salt
 * lives here only; the domain never imports `node:crypto`.
 */

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  attemptIdentity,
  attemptTraceRoot,
  journalKeyIdentity,
  ciWaitIdentity,
  reviewReceiptIdentity,
  roundIdentity,
  runRootIdentity,
  runTraceRoot,
  telemetryDigest,
  telemetryHashInput,
  telemetrySpanId,
  usageIdentity,
  verificationReceiptIdentity,
  type TelemetryHmac,
  type TelemetryHashInput,
} from '../run-telemetry-ids.js';
import { attemptTraceSpans, laneRunSpans } from '../run-telemetry-spans.js';
import type {
  AttemptTraceTelemetryFacts,
  LaneRunTelemetryFacts,
  TelemetryGateReceiptFact,
  TelemetryReviewReceiptFact,
} from '../run-telemetry-spans.js';
import {
  buildLaneRunStepKey,
  laneRunStopKey,
  requestKey,
  reaperRepairKey,
} from '../lane-run-keys.js';
import { LANE_RUN_RECORD_VERSION, type LaneRunRecord } from '../lane-run-records.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalEntryKind, LaneRunJournalOutcome } from '../lane-run-journal.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';
import { pricingSafe, type TelemetrySpan } from '../run-telemetry.js';
import type { AgyGuardCheckRecord } from '../agy-guard-check.js';
import type { AttemptRecord } from '../execution-records.js';

const SALT = 'example-telemetry-salt-0123456789abcdef0123456789abcdef';
const hmac: TelemetryHmac = (message) => createHmac('sha256', SALT).update(message, 'utf8').digest();
const RUN_ID = 'run-01JB0000000000000000000000';
const RUN_ID2 = 'run-01JC0000000000000000000000';
const REQUEST_ID = '01JD0000000000000000000000';
const FINDING_ID = '01JE0000000000000000000000';
const HEAD12 = '0123456789ab';
const WORK_ORDER_ID = 'work-order-example-1';
const ATTEMPT_ID = 'attempt-example-1';
function sessionDigestOf(text: string): string {
  const digest = telemetryDigest(hmac, 'work-order', asInput(text));
  expect(digest).not.toBeNull();
  return digest as string;
}

const SESSION_DIGEST = sessionDigestOf(WORK_ORDER_ID);

function asInput(text: string): TelemetryHashInput {
  const token = telemetryHashInput(text);
  expect(token).not.toBeNull();
  return token as TelemetryHashInput;
}

function stepKey(step: string, extra: string, round = 0, runId = RUN_ID): string {
  const attemptRule = ['prepare', 'dispatch', 'collect'].includes(step);
  const headRule = ['gate', 'brief-check', 'code-review', 'pre-merge', 'accept', 'open-pr', 'push', 'merge'].includes(step);
  const built = buildLaneRunStepKey({
    runId,
    round,
    step: step as never,
    seatIndex: 0,
    attemptOrdinal: attemptRule ? 1 : null,
    head12: headRule ? HEAD12 : null,
    retry: null,
  });
  expect(built.ok).toBe(true);
  const base = built.ok ? built.key : '';
  return extra === '' ? base : base + extra;
}

const PREPARE_KEY = stepKey('prepare', '');
const DISPATCH_KEY = stepKey('dispatch', '');
const COLLECT_KEY = stepKey('collect', '');
const COLLECT_RETRY_KEY = stepKey('collect', '').replace('/a1', '/retry1');
const GATE_KEY = stepKey('gate', '');
const CODE_REVIEW_KEY = stepKey('code-review', '');
const ACCEPT_KEY = stepKey('accept', '');
const OPEN_PR_KEY = stepKey('open-pr', '');
const PUSH_KEY = stepKey('push', '');
const MERGE_KEY = stepKey('merge', '');
function stopKeyOf(runId: string): string {
  const result = laneRunStopKey(runId, 'web');
  expect(result.ok).toBe(true);
  return result.ok ? result.key : '';
}

const STOP_KEY = stopKeyOf(RUN_ID);
const STOP_KEY2 = stopKeyOf(RUN_ID2);
const PREPARE_KEY2 = stepKey('prepare', '', 0, RUN_ID2);

function requestKeyOf(id: string): string {
  const result = requestKey(id);
  expect(result.ok).toBe(true);
  return result.ok ? result.key : '';
}

const REQUEST_KEY = requestKeyOf(REQUEST_ID);

function reaperKeyOf(subjectId: string, findingId: string): string {
  const result = reaperRepairKey(subjectId, 'orphan-session', findingId);
  expect(result.ok).toBe(true);
  return result.ok ? result.key : '';
}

const REAPER_KEY = reaperKeyOf('wt-000000000000', FINDING_ID);
const OTHER_RUN_KEYS = [PREPARE_KEY2, STOP_KEY2, REQUEST_KEY, REAPER_KEY];

function time(second: number): string {
  return `2026-10-29T10:00:${String(second).padStart(2, '0')}.000Z`;
}

let entryCounter = 0;
function entry(kind: LaneRunJournalEntryKind, fields: Partial<LaneRunJournalEntryRecord>): LaneRunJournalEntryRecord {
  entryCounter += 1;
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: `01JB00000000000000000000${String(entryCounter).padStart(2, '0')}`,
    kind,
    key: null,
    runId: RUN_ID,
    recordedAtIso: time(entryCounter),
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...fields,
  };
}

function stepIntent(key: string, second: number): LaneRunJournalEntryRecord {
  return entry('intent', { key, recordedAtIso: time(second), mintedId: ATTEMPT_ID });
}

function stepResult(
  key: string,
  second: number,
  outcome: LaneRunJournalOutcome = 'completed',
  reasonCode: string | null = null,
): LaneRunJournalEntryRecord {
  return entry('result', { key, recordedAtIso: time(second), outcome, reasonCode });
}

function conductOf(state: LaneRunStateValue, second: number): LaneRunJournalEntryRecord {
  return entry('conduct', { recordedAtIso: time(second), state });
}

/** The full terminal run: 9 keyed steps, 6 conduct entries, 24 journal entries. */
function baseJournal(): LaneRunJournalEntryRecord[] {
  entryCounter = 0;
  return [
    stepIntent(PREPARE_KEY, 1), stepResult(PREPARE_KEY, 2),
    stepIntent(DISPATCH_KEY, 3), stepResult(DISPATCH_KEY, 4),
    conductOf('running', 5),
    stepIntent(COLLECT_KEY, 6), stepResult(COLLECT_KEY, 7),
    conductOf('gating', 8),
    stepIntent(GATE_KEY, 9), stepResult(GATE_KEY, 10),
    stepIntent(CODE_REVIEW_KEY, 11), stepResult(CODE_REVIEW_KEY, 12),
    conductOf('accepting', 13),
    stepIntent(ACCEPT_KEY, 14), stepResult(ACCEPT_KEY, 15),
    stepIntent(OPEN_PR_KEY, 16), stepResult(OPEN_PR_KEY, 17),
    stepIntent(PUSH_KEY, 18), stepResult(PUSH_KEY, 19),
    conductOf('watching-ci', 20),
    conductOf('merging', 21),
    stepIntent(MERGE_KEY, 22), stepResult(MERGE_KEY, 23),
    conductOf('merged', 24),
  ];
}

function makeRun(): LaneRunRecord {
  return {
    version: LANE_RUN_RECORD_VERSION,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  };
}

function factsOf(
  journal: readonly LaneRunJournalEntryRecord[],
  project: string | null = 'example',
  attempts: readonly AttemptRecord[] = [],
): LaneRunTelemetryFacts {
  return { run: makeRun(), journal, project, tags: ['conducted', 'tier-2'], attempts };
}

function spanNamed(spans: readonly TelemetrySpan[], name: string): TelemetrySpan | undefined {
  return spans.find((span) => span.name === name);
}

describe('laneRunSpans (OT1b-1)', () => {
  it('maps a keyed step to a CHAIN span with round parent and digest identity', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const prepare = spanNamed(result.spans, 'prepare');
    expect(prepare).toBeDefined();
    const span = prepare as unknown as NonNullable<typeof prepare>;
    expect(span.kind).toBe('CHAIN');
    expect(span.startIso).toBe(time(1));
    expect(span.endIso).toBe(time(2));
    expect(span.status).toEqual({ code: 'ok', reasonCode: null });
    expect(span.attributes['fleet.step']).toBe('prepare');
    expect(span.attributes['fleet.round']).toBe(0);
    expect(span.attributes['session.id']).toBe(SESSION_DIGEST);
    expect(span.attributes['fleet.work_order.digest']).toBe(SESSION_DIGEST);
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(span.parentSpanId).toBe(telemetrySpanId(hmac, root, roundIdentity(0) as never));
  });

  it('emits a GUARDRAIL gate span', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const gate = spanNamed(result.spans, 'gate');
    expect(gate).toBeDefined();
    expect((gate as { kind: string }).kind).toBe('GUARDRAIL');
  });

  it('emits an EVALUATOR code-review span', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const review = spanNamed(result.spans, 'code-review');
    expect(review).toBeDefined();
    expect((review as { kind: string }).kind).toBe('EVALUATOR');
  });

  it('emits a DECISION accept span under the root', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const accept = spanNamed(result.spans, 'accept');
    expect(accept).toBeDefined();
    expect((accept as { kind: string }).kind).toBe('DECISION');
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect((accept as { parentSpanId: string }).parentSpanId).toBe(telemetrySpanId(hmac, root, runRootIdentity()));
  });

  it('emits TOOL spans for the forge actions', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    for (const name of ['open-pr', 'push', 'merge']) {
      const span = spanNamed(result.spans, name);
      expect(span).toBeDefined();
      expect((span as { kind: string }).kind).toBe('TOOL');
    }
  });

  it('emits the round span closed, from the first step start to the last step end', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const round = spanNamed(result.spans, 'round');
    expect(round).toBeDefined();
    expect((round as { kind: string }).kind).toBe('CHAIN');
    expect((round as { startIso: string }).startIso).toBe(time(1));
    expect((round as { endIso: string }).endIso).toBe(time(12));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect((round as { parentSpanId: string }).parentSpanId).toBe(telemetrySpanId(hmac, root, runRootIdentity()));
  });

  it('emits a ci-wait span from the watching-ci entry to the next conduct entry', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const ciWait = spanNamed(result.spans, 'ci-wait');
    expect(ciWait).toBeDefined();
    expect((ciWait as { kind: string }).kind).toBe('CHAIN');
    expect((ciWait as { startIso: string }).startIso).toBe(time(20));
    expect((ciWait as { endIso: string }).endIso).toBe(time(21));
  });

  it('emits a stop-request instant DECISION span with the stop mode', () => {
    entryCounter = 0;
    const journal = [stepIntent(STOP_KEY, 1), conductOf('stopped', 2)];
    const result = laneRunSpans(hmac, factsOf(journal));
    const stop = spanNamed(result.spans, 'stop-request');
    expect(stop).toBeDefined();
    expect((stop as { kind: string }).kind).toBe('DECISION');
    expect((stop as { startIso: string }).startIso).toBe(time(1));
    expect((stop as { endIso: string }).endIso).toBe(time(1));
    expect((stop as { attributes: Record<string, unknown> }).attributes['fleet.stop.mode']).toBe('graceful');
  });

  it('emits the root span only when the run is terminal, with conduct events and run attributes', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const rootSpan = spanNamed(result.spans, 'lane-run');
    expect(rootSpan).toBeDefined();
    const span = rootSpan as unknown as {
      kind: string; startIso: string; endIso: string;
      status: { code: string; reasonCode: string | null };
      attributes: Record<string, unknown>;
      events: readonly { name: string; timeIso: string; state: string }[];
      parentSpanId: string | null;
    };
    expect(span.kind).toBe('CHAIN');
    expect(span.startIso).toBe(time(1));
    expect(span.endIso).toBe(time(24));
    expect(span.status).toEqual({ code: 'ok', reasonCode: null });
    expect(span.attributes['fleet.run.id']).toBe(RUN_ID);
    expect(span.attributes['fleet.tier']).toBe(2);
    expect(span.attributes['tag.tags']).toEqual(['conducted', 'tier-2']);
    expect(span.attributes['fleet.project']).toBe('example');
    expect(span.attributes['session.id']).toBe(SESSION_DIGEST);
    expect(span.events.map((event) => event.state)).toEqual([
      'running', 'gating', 'accepting', 'watching-ci', 'merging', 'merged',
    ]);
    expect(span.parentSpanId).toBeNull();
  });

  it('marks a stopped run with an unset status and the stopped reason code', () => {
    entryCounter = 0;
    const journal = [
      stepIntent(STOP_KEY, 1), conductOf('stopped', 2),
    ];
    const result = laneRunSpans(hmac, factsOf(journal));
    const rootSpan = spanNamed(result.spans, 'lane-run');
    expect(rootSpan).toBeDefined();
    expect((rootSpan as { status: { code: string; reasonCode: string | null } }).status).toEqual({
      code: 'unset', reasonCode: 'stopped',
    });
  });

  it('derives the root span id from the §3.4 table, built independently', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(spanNamed(result.spans, 'lane-run')?.spanId).toBe(
      telemetrySpanId(hmac, root, runRootIdentity()),
    );
  });

  it('derives the round span id from the §3.4 table, built independently', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(spanNamed(result.spans, 'round')?.spanId).toBe(
      telemetrySpanId(hmac, root, roundIdentity(0) as never),
    );
  });

  it('derives the keyed step span id from the §3.4 table, a retry key included', () => {
    entryCounter = 0;
    const journal = [stepIntent(COLLECT_RETRY_KEY, 1), stepResult(COLLECT_RETRY_KEY, 2)];
    const result = laneRunSpans(hmac, factsOf(journal));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(spanNamed(result.spans, 'collect')?.spanId).toBe(
      telemetrySpanId(hmac, root, journalKeyIdentity(asInput(COLLECT_RETRY_KEY)) as never),
    );
  });

  it('gives a receive step a span of its own in its round', () => {
    entryCounter = 0;
    const key = `${RUN_ID}/r0/receive/0/a1@${HEAD12}`;
    const result = laneRunSpans(hmac, factsOf([
      stepIntent(COLLECT_KEY, 1), stepResult(COLLECT_KEY, 2), stepIntent(key, 3), stepResult(key, 4),
    ]));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    const receive = spanNamed(result.spans, 'receive');
    expect(receive?.spanId).toBe(telemetrySpanId(hmac, root, journalKeyIdentity(asInput(key)) as never));
    expect(receive?.parentSpanId).toBe(spanNamed(result.spans, 'collect')?.parentSpanId);
  });

  it('derives the stop-request span id from the §3.4 table, built independently', () => {
    entryCounter = 0;
    const journal = [stepIntent(STOP_KEY, 1), conductOf('stopped', 2)];
    const result = laneRunSpans(hmac, factsOf(journal));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(spanNamed(result.spans, 'stop-request')?.spanId).toBe(
      telemetrySpanId(hmac, root, journalKeyIdentity(asInput(STOP_KEY)) as never),
    );
  });

  it('derives the ci-wait span id from the §3.4 table, built independently', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    const watching = baseJournal().find((e) => e.state === 'watching-ci') as NonNullable<
      ReturnType<typeof baseJournal>[number]
    >;
    expect(spanNamed(result.spans, 'ci-wait')?.spanId).toBe(
      telemetrySpanId(hmac, root, ciWaitIdentity(watching.entryId) as never),
    );
  });

  it('gives a retry key its own span id', () => {
    entryCounter = 0;
    const journal = [
      stepIntent(COLLECT_RETRY_KEY, 1), stepResult(COLLECT_RETRY_KEY, 2),
    ];
    const result = laneRunSpans(hmac, factsOf(journal));
    const retry = spanNamed(result.spans, 'collect');
    expect(retry).toBeDefined();
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect((retry as { spanId: string }).spanId).toBe(
      telemetrySpanId(hmac, root, journalKeyIdentity(asInput(COLLECT_RETRY_KEY)) as never),
    );
    expect((retry as { spanId: string }).spanId).not.toBe(
      telemetrySpanId(hmac, root, journalKeyIdentity(asInput(COLLECT_KEY)) as never),
    );
  });

  it('emits nothing for an intent with no final result, and the ambiguous count once it arrives', () => {
    entryCounter = 0;
    const ambiguousOnly = [
      stepIntent(COLLECT_KEY, 1),
      stepResult(COLLECT_KEY, 2, 'ambiguous'),
      stepResult(COLLECT_KEY, 3, 'ambiguous'),
    ];
    const before = laneRunSpans(hmac, factsOf(ambiguousOnly));
    expect(spanNamed(before.spans, 'collect')).toBeUndefined();
    expect(before.spans).toEqual([]);

    const withFinal = [
      ...ambiguousOnly,
      stepResult(COLLECT_KEY, 4),
    ];
    const after = laneRunSpans(hmac, factsOf(withFinal));
    const collect = spanNamed(after.spans, 'collect');
    expect(collect).toBeDefined();
    expect((collect as { attributes: Record<string, unknown> }).attributes['fleet.ambiguous_results']).toBe(2);
    expect((collect as { startIso: string }).startIso).toBe(time(1));
    expect((collect as { endIso: string }).endIso).toBe(time(4));
  });

  it('emits a non-terminal run without a root and without an open round', () => {
    const full = baseJournal();
    const prefix = full.slice(0, 21); // through the merging conduct entry: non-terminal
    const result = laneRunSpans(hmac, factsOf(prefix));
    expect(spanNamed(result.spans, 'lane-run')).toBeUndefined();
    expect(spanNamed(result.spans, 'round')).toBeUndefined();
    expect(spanNamed(result.spans, 'ci-wait')).toBeDefined();
    expect(result.spans.length).toBeGreaterThan(0);
  });

  it('maps a journal prefix and the full journal to identical shared spans', () => {
    const full = baseJournal();
    const prefix = full.slice(0, 21);
    const prefixResult = laneRunSpans(hmac, factsOf(prefix));
    const fullResult = laneRunSpans(hmac, factsOf(full));
    const fullById = new Map(fullResult.spans.map((span) => [span.spanId, span]));
    expect(prefixResult.spans.length).toBeGreaterThan(0);
    for (const span of prefixResult.spans) {
      const counterpart = fullById.get(span.spanId);
      expect(counterpart).toBeDefined();
      expect(counterpart?.attributes).toEqual(span.attributes);
      expect(counterpart?.name).toBe(span.name);
      expect(counterpart?.startIso).toBe(span.startIso);
      expect(counterpart?.endIso).toBe(span.endIso);
      expect(counterpart?.status).toEqual(span.status);
    }
  });

  it('never sends the raw work order id, an attempt id or a journal key', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal()));
    const text = JSON.stringify(result.spans);
    expect(text).not.toContain(WORK_ORDER_ID);
    expect(text).not.toContain(ATTEMPT_ID);
    for (const key of [PREPARE_KEY, DISPATCH_KEY, COLLECT_KEY, GATE_KEY, CODE_REVIEW_KEY, ACCEPT_KEY, OPEN_PR_KEY, PUSH_KEY, MERGE_KEY, STOP_KEY]) {
      expect(text).not.toContain(key);
    }
  });

  it('maps a stop intent alone and the full journal with an overtaken stop result to the identical stop-request span', () => {
    entryCounter = 0;
    const prefix = laneRunSpans(hmac, factsOf([stepIntent(STOP_KEY, 1)]));
    const full = laneRunSpans(hmac, factsOf([
      stepIntent(STOP_KEY, 1),
      stepResult(STOP_KEY, 2, 'overtaken'),
    ]));
    const stop = spanNamed(prefix.spans, 'stop-request');
    expect(stop).toBeDefined();
    expect(spanNamed(full.spans, 'stop-request')).toEqual(stop);
    expect((stop as { status: { code: string; reasonCode: string | null } }).status).toEqual({
      code: 'unset', reasonCode: null,
    });
  });

  it('yields no spans and rejectedInvalid 1 when the work-order id cannot be digested', () => {
    entryCounter = 0;
    const run = { ...makeRun(), workOrderId: '\uD800' };
    const result = laneRunSpans(hmac, { run, journal: baseJournal(), project: 'example', tags: ['conducted'], attempts: [] });
    expect(result.spans).toEqual([]);
    expect(result.rejectedInvalid).toBe(1);
  });

  it('drops a child span that cannot be built and counts it in rejectedInvalid', () => {
    entryCounter = 0;
    const journal = [
      stepIntent(COLLECT_KEY, 2),
      stepResult(COLLECT_KEY, 1), // a result recorded before its intent: no span can be built
    ];
    const result = laneRunSpans(hmac, factsOf(journal));
    expect(result.spans).toEqual([]);
    expect(result.rejectedInvalid).toBe(1);
  });

  it('maps a journal mixed with another run and control keys to exactly the same spans as the own entries alone', () => {
    entryCounter = 0;
    const own = baseJournal();
    // Foreign entries lead the journal: the root's start must come from the
    // first entry that survives this run's scoping, so a foreign run entry and
    // a null-state conduct entry before the run's own entries are exercised.
    const foreignLead = [
      stepIntent(PREPARE_KEY2, 30), stepResult(PREPARE_KEY2, 31),
      entry('conduct', { state: null, recordedAtIso: time(32) }),
    ];
    const foreignTail = [
      stepIntent(STOP_KEY2, 33), stepResult(STOP_KEY2, 34, 'overtaken'),
      entry('conduct', { runId: RUN_ID2, recordedAtIso: time(35), state: 'merged' }),
      entry('intent', { key: REQUEST_KEY, runId: null, recordedAtIso: time(36) }),
      entry('intent', { key: REAPER_KEY, runId: null, recordedAtIso: time(37) }),
    ];
    const mixed = laneRunSpans(hmac, factsOf([...foreignLead, ...own, ...foreignTail]));
    const alone = laneRunSpans(hmac, factsOf(own));
    expect(mixed.spans).toEqual(alone.spans);
    expect(mixed.rejectedInvalid).toBe(alone.rejectedInvalid);
    const text = JSON.stringify(mixed.spans);
    for (const key of OTHER_RUN_KEYS) {
      expect(text).not.toContain(key);
    }
  });

  it('gives an errored step result an error status and its fleet.reason_code', () => {
    entryCounter = 0;
    const journal = [
      stepIntent(COLLECT_KEY, 1),
      stepResult(COLLECT_KEY, 2, 'refused', 'gate-refused'),
    ];
    const result = laneRunSpans(hmac, factsOf(journal));
    const collect = spanNamed(result.spans, 'collect');
    expect(collect).toBeDefined();
    expect((collect as { status: { code: string; reasonCode: string | null } }).status).toEqual({
      code: 'error', reasonCode: 'gate-refused',
    });
    expect((collect as { attributes: Record<string, unknown> }).attributes['fleet.reason_code']).toBe('gate-refused');
  });

  it('closes round 0 once round 1 starts on a non-terminal run, and withholds round 1', () => {
    entryCounter = 0;
    const journal = [
      stepIntent(COLLECT_KEY, 1), stepResult(COLLECT_KEY, 2),
      stepIntent(stepKey('collect', '', 1), 3), stepResult(stepKey('collect', '', 1), 4),
    ];
    const result = laneRunSpans(hmac, factsOf(journal));
    expect(spanNamed(result.spans, 'lane-run')).toBeUndefined();
    const roundSpans = result.spans.filter((span) => span.name === 'round');
    expect(roundSpans).toHaveLength(1);
    expect((roundSpans[0] as { startIso: string }).startIso).toBe(time(1));
    expect((roundSpans[0] as { endIso: string }).endIso).toBe(time(2));
  });
});

describe('laneRunSpans attempt and usage spans (OT1b-2)', () => {
  function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return {
      id: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/worktree/path',
      baseCommit: 'a'.repeat(40),
      state: 'collected',
      revision: 1,
      dispatchRevision: 1,
      outcome: 'done',
      briefDigest: null,
      briefPackagePath: null,
      sessionId: null,
      completionReceipt: {
        attemptId: ATTEMPT_ID,
        sessionId: 'ses-1',
        endedAtIso: time(25),
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: false,
      },
      artifacts: null,
      runner: { kind: 'opencode', remotePort: null, host: null, agent: null, model: 'example-model', variant: null },
      seatPlan: null,
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'seat-1',
        model: 'example-model',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
      reviewerSeat: null,
      stopReason: 'none',
      createdAtIso: time(1),
      updatedAtIso: time(25),
      usage: {
        source: 'opencode-db',
        readAtIso: time(7),
        sessionId: null,
        steps: 12,
        wallSeconds: 45.5,
        tokensInput: 100,
        tokensOutput: 80,
        tokensReasoning: 20,
        tokensCacheRead: 10,
        tokensCacheWrite: 5,
        costUsd: 0.25,
        model: 'example-model',
        agent: 'first-pass',
        reason: null,
      },
      ...overrides,
    };
  }

  it('emits the attempt span under its round, from dispatch result to collect result, only when terminal', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [makeAttempt()]));
    const attempt = spanNamed(result.spans, 'attempt');
    expect(attempt).toBeDefined();
    const span = attempt as {
      kind: string; startIso: string; endIso: string; parentSpanId: string; attributes: Record<string, unknown>;
    };
    expect(span.kind).toBe('AGENT');
    expect(span.startIso).toBe(time(4));
    expect(span.endIso).toBe(time(7));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(span.parentSpanId).toBe(telemetrySpanId(hmac, root, roundIdentity(0) as never));
    expect(span.attributes['fleet.attempt.digest']).toBe(telemetryDigest(hmac, 'attempt', asInput(ATTEMPT_ID)));
    expect(span.attributes['agent.name']).toBe('first-pass');
    expect(span.attributes['fleet.seat.billing']).toBe('metered');
    expect(span.attributes['fleet.outcome']).toBe('done');
    expect(span.attributes['session.id']).toBe(SESSION_DIGEST);

    const notTerminal = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [makeAttempt({ state: 'running' })]));
    expect(spanNamed(notTerminal.spans, 'attempt')).toBeUndefined();
  });

  it("ends a later attempt's span at its own collect, not an earlier attempt's in the same round and seat (CX8)", () => {
    entryCounter = 0;
    const dispatchA3 = DISPATCH_KEY.replace('/a1', '/a3');
    const collectA3 = COLLECT_KEY.replace('/a1', '/a3');
    const journal = [
      entry('intent', { key: DISPATCH_KEY, recordedAtIso: time(3), mintedId: 'attempt-earlier-1' }),
      stepResult(DISPATCH_KEY, 4),
      stepIntent(COLLECT_KEY, 6), stepResult(COLLECT_KEY, 7),
      stepIntent(dispatchA3, 30), stepResult(dispatchA3, 31),
      stepIntent(collectA3, 40), stepResult(collectA3, 41),
      conductOf('merged', 42),
    ];
    const result = laneRunSpans(hmac, factsOf(journal, 'example', [makeAttempt()]));
    const attempt = spanNamed(result.spans, 'attempt') as { startIso: string; endIso: string } | undefined;
    expect(attempt).toBeDefined();
    expect(attempt?.startIso).toBe(time(31));
    expect(attempt?.endIso).toBe(time(41));
  });

  it("never gives a later attempt an earlier attempt's legacy ordinal-less collect (CX8)", () => {
    entryCounter = 0;
    const legacyCollect = COLLECT_KEY.replace('/a1', '');
    const dispatchA3 = DISPATCH_KEY.replace('/a1', '/a3');
    const journal = [
      entry('intent', { key: DISPATCH_KEY, recordedAtIso: time(3), mintedId: 'attempt-earlier-1' }),
      stepResult(DISPATCH_KEY, 4),
      stepIntent(legacyCollect, 6), stepResult(legacyCollect, 7),
      stepIntent(dispatchA3, 30), stepResult(dispatchA3, 31),
      conductOf('merged', 42),
    ];
    const result = laneRunSpans(hmac, factsOf(journal, 'example', [makeAttempt()]));
    expect(spanNamed(result.spans, 'attempt')).toBeUndefined();
    expect(result.rejectedInvalid).toBe(0);
  });

  it('still pairs a legacy ordinal-less collect recorded after the dispatch (CX8)', () => {
    entryCounter = 0;
    const legacyCollect = COLLECT_KEY.replace('/a1', '');
    const journal = [
      stepIntent(DISPATCH_KEY, 3), stepResult(DISPATCH_KEY, 4),
      stepIntent(legacyCollect, 6), stepResult(legacyCollect, 7),
      conductOf('merged', 42),
    ];
    const result = laneRunSpans(hmac, factsOf(journal, 'example', [makeAttempt()]));
    const attempt = spanNamed(result.spans, 'attempt') as { endIso: string } | undefined;
    expect(attempt?.endIso).toBe(time(7));
  });

  it('emits the usage span under the attempt only for opencode-db usage, with token counts and metered cost', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [makeAttempt()]));
    const usage = spanNamed(result.spans, 'usage');
    expect(usage).toBeDefined();
    const span = usage as {
      kind: string; parentSpanId: string; attributes: Record<string, unknown>; startIso: string; endIso: string;
    };
    expect(span.kind).toBe('LLM');
    const attempt = spanNamed(result.spans, 'attempt') as { spanId: string };
    expect(span.parentSpanId).toBe(attempt.spanId);
    expect(span.attributes['fleet.usage.steps']).toBe(12);
    expect(span.attributes['fleet.usage.wall_seconds']).toBe(45.5);
    expect(span.attributes['llm.token_count.prompt']).toBe(100);
    expect(span.attributes['llm.token_count.completion']).toBe(80);
    expect(span.attributes['llm.model_name']).toBe('example-model');
    expect(span.attributes['llm.cost.total']).toBe(0.25);

    const unavailable = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [makeAttempt({
      usage: {
        source: 'unavailable', readAtIso: time(7), sessionId: null, steps: null, wallSeconds: null,
        tokensInput: null, tokensOutput: null, tokensReasoning: null, tokensCacheRead: null, tokensCacheWrite: null,
        costUsd: null, model: null, agent: null, reason: 'read-failed',
      },
    })]));
    expect(spanNamed(unavailable.spans, 'usage')).toBeUndefined();
  });

  it('emits the usage span for agy-run usage, with its source and wall time', () => {
    const attempt = makeAttempt({
      runner: { kind: 'agy', remotePort: null, host: null, agent: null, model: 'example-model', variant: null },
      usage: {
        source: 'agy-run', readAtIso: time(7), sessionId: null, steps: null, wallSeconds: 3.5, runnerMinutes: 1,
        tokensInput: null, tokensOutput: null, tokensTotal: 120, tokensReasoning: null, tokensCacheRead: null,
        tokensCacheWrite: null, costUsd: null, model: null, agent: null, reason: null,
      },
    });
    const result = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [attempt]));
    const usage = spanNamed(result.spans, 'usage') as TelemetrySpan;
    expect(usage).toBeDefined();
    expect(usage.attributes['fleet.usage.source']).toBe('agy-run');
    expect(usage.attributes['fleet.usage.wall_seconds']).toBe(3.5);
    expect(result.rejectedInvalid).toBe(0);
  });

  it('derives the attempt and usage span ids from the §3.4 table', () => {
    const result = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [makeAttempt()]));
    const root = runTraceRoot(RUN_ID) as NonNullable<ReturnType<typeof runTraceRoot>>;
    expect(spanNamed(result.spans, 'attempt')?.spanId).toBe(
      telemetrySpanId(hmac, root, attemptIdentity(asInput(ATTEMPT_ID)) as never),
    );
    expect(spanNamed(result.spans, 'usage')?.spanId).toBe(
      telemetrySpanId(hmac, root, usageIdentity(asInput(ATTEMPT_ID)) as never),
    );
  });

  it('a plan-billed attempt usage span carries no llm model or cost and pricingSafe passes', () => {
    const attempt = makeAttempt({
      runner: { kind: 'agy', remotePort: null, host: null, agent: null, model: 'example-canary-model', variant: null },
      seatSelection: {
        role: 'first-pass', seatIndex: 0, seatId: 'seat-2',
        model: 'example-canary-model', tool: 'agy', variant: null, agent: null,
      },
    });
    const result = laneRunSpans(hmac, factsOf(baseJournal(), 'example', [attempt]));
    const usage = spanNamed(result.spans, 'usage') as TelemetrySpan;
    expect(usage).toBeDefined();
    expect(usage.attributes['llm.model_name']).toBeUndefined();
    expect(Object.keys(usage.attributes).some((key) => key.startsWith('llm.cost.'))).toBe(false);
    expect(pricingSafe(usage)).toBe(true);
    expect(usage.attributes['fleet.cost.basis']).toBe('plan-estimate');
    expect(usage.attributes['fleet.cost.estimate_usd']).toBe(0.25);
  });
});

const GUARD_REFUSED: AgyGuardCheckRecord = {
  callPoint: 'before-run',
  outcome: 'failed',
  hostName: 'example-host',
  checkedAtIso: time(3),
  durationMs: 1500,
  exitCode: 1,
  checks: ['settings-rule', 'process-left'],
};

describe('agy-guard spans', () => {
  const refusedAttempt = {
    id: ATTEMPT_ID,
    state: 'cancelled',
    dispatchRevision: 1,
    agyGuardChecks: [GUARD_REFUSED],
  } as unknown as AttemptRecord;

  function dispatchJournal(): LaneRunJournalEntryRecord[] {
    entryCounter = 0;
    return [
      entry('intent', { key: DISPATCH_KEY, recordedAtIso: time(3), mintedId: ATTEMPT_ID }),
      stepResult(DISPATCH_KEY, 5),
      conductOf('stopped', 6),
    ];
  }

  it('a start the guard refused gets one guard span under its dispatch step, without the host', () => {
    const { spans } = laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [refusedAttempt]));
    const guard = spans.filter((span) => span.name === 'agy-guard');
    expect(guard).toHaveLength(1);
    expect(guard[0]).toMatchObject({
      kind: 'GUARDRAIL',
      parentSpanId: spanNamed(spans, 'dispatch')?.spanId,
      startIso: time(3),
      endIso: '2026-10-29T10:00:04.500Z',
      status: { code: 'error', reasonCode: null },
    });
    expect(guard[0]?.attributes).toMatchObject({
      'fleet.guard.call_point': 'before-run',
      'fleet.guard.outcome': 'failed',
      'fleet.guard.exit_code': 1,
      'fleet.guard.duration_ms': 1500,
      'fleet.guard.failed_checks': 'settings-rule+process-left',
    });
    expect(JSON.stringify(spans)).not.toContain('example-host');
  });

  it('gives the checks before and after a run their own ids and no failed checks to a clean one', () => {
    const clean: AgyGuardCheckRecord = { ...GUARD_REFUSED, outcome: 'clean', exitCode: 0, checks: [] };
    const attempt = { ...refusedAttempt, agyGuardChecks: [clean, { ...GUARD_REFUSED, callPoint: 'after-run' as const }] };
    const { spans } = laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [attempt]));
    const guard = spans.filter((span) => span.name === 'agy-guard');
    expect(new Set(guard.map((span) => span.spanId)).size).toBe(2);
    expect(guard[0]?.status.code).toBe('ok');
    expect(guard[0]?.attributes).not.toHaveProperty('fleet.guard.failed_checks');
  });

  it('gives two checks at one call point their own ids, the same on every export', () => {
    const attempt = { ...refusedAttempt, agyGuardChecks: [GUARD_REFUSED, { ...GUARD_REFUSED, durationMs: 800 }] };
    const ids = () =>
      laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [attempt]))
        .spans.filter((span) => span.name === 'agy-guard')
        .map((span) => span.spanId);
    expect(new Set(ids()).size).toBe(2);
    expect(ids()).toEqual(ids());
  });

  it('drops a check whose duration is out of bounds and keeps the rest of the trace', () => {
    const huge = { ...GUARD_REFUSED, durationMs: Number.MAX_SAFE_INTEGER };
    const attempt = { ...refusedAttempt, agyGuardChecks: [huge, GUARD_REFUSED] };
    const { spans } = laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [attempt]));
    expect(spans.filter((span) => span.name === 'agy-guard')).toHaveLength(1);
    expect(spanNamed(spans, 'dispatch')).toBeDefined();
  });

  it('sends none for an attempt that is not terminal or that no dispatch key minted', () => {
    const control = laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [refusedAttempt]));
    expect(spanNamed(control.spans, 'agy-guard')).toBeDefined();
    const running = { ...refusedAttempt, state: 'running' as const };
    const other = { ...refusedAttempt, id: 'attempt-example-2' };
    const { spans } = laneRunSpans(hmac, factsOf(dispatchJournal(), 'example', [running, other]));
    expect(spanNamed(spans, 'agy-guard')).toBeUndefined();
  });
});

describe('attemptTraceSpans (OT1b-2)', () => {
  const HAND_ATTEMPT_ID = 'attempt-hand-run-1';

  function makeHandAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return {
      id: HAND_ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/worktree/path',
      baseCommit: 'a'.repeat(40),
      state: 'collected',
      revision: 1,
      dispatchRevision: 1,
      outcome: 'done',
      briefDigest: null,
      briefPackagePath: null,
      sessionId: null,
      completionReceipt: {
        attemptId: HAND_ATTEMPT_ID,
        sessionId: 'ses-1',
        endedAtIso: time(30),
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: false,
      },
      artifacts: null,
      runner: { kind: 'opencode', remotePort: null, host: null, agent: null, model: 'example-model', variant: null },
      seatPlan: null,
      seatSelection: {
        role: 'first-pass', seatIndex: 0, seatId: 'seat-1',
        model: 'example-model', tool: 'opencode', variant: null, agent: null,
      },
      reviewerSeat: null,
      stopReason: 'none',
      createdAtIso: time(1),
      updatedAtIso: time(30),
      usage: {
        source: 'opencode-db', readAtIso: time(10), sessionId: null, steps: 8, wallSeconds: 20,
        tokensInput: 50, tokensOutput: 40, tokensReasoning: 10, tokensCacheRead: 5, tokensCacheWrite: 2,
        costUsd: 0.12, model: 'example-model', agent: 'first-pass', reason: null,
      },
      ...overrides,
    };
  }

  function gateReceipt(id: string, result: 'pass' | 'fail' = 'pass', exitCode = 0): TelemetryGateReceiptFact {
    return { receiptId: asInput(id), result, exitCode, completedAtIso: time(32) };
  }

  function reviewReceipt(id: string, kind: 'brief-check' | 'code-review' = 'code-review'): TelemetryReviewReceiptFact {
    return {
      receiptId: asInput(id),
      kind,
      result: 'pass',
      findings: { blocker: 0, major: 1, minor: 2, nit: 3 },
      completedAtIso: time(33),
    };
  }

  function handFacts(overrides: Partial<AttemptTraceTelemetryFacts> = {}): AttemptTraceTelemetryFacts {
    return {
      attempt: makeHandAttempt(),
      receipts: { verification: [gateReceipt('receipt-gate-1')], review: [reviewReceipt('receipt-review-1')] },
      conductedAttemptIds: new Set<string>(),
      ...overrides,
    };
  }

  it('emits the attempt root span and its usage, gate and review children', () => {
    const result = attemptTraceSpans(hmac, handFacts());
    const attempt = spanNamed(result.spans, 'attempt');
    expect(attempt).toBeDefined();
    const span = attempt as { kind: string; parentSpanId: string | null; startIso: string; endIso: string };
    expect(span.kind).toBe('AGENT');
    expect(span.parentSpanId).toBeNull();
    expect(span.startIso).toBe(time(1));
    expect(span.endIso).toBe(time(30));
    const root = attemptTraceRoot(asInput(HAND_ATTEMPT_ID)) as NonNullable<ReturnType<typeof attemptTraceRoot>>;
    const attemptSpan = attempt as { spanId: string };
    expect(attemptSpan.spanId).toBe(telemetrySpanId(hmac, root, attemptIdentity(asInput(HAND_ATTEMPT_ID)) as never));

    const usage = spanNamed(result.spans, 'usage') as { kind: string; parentSpanId: string };
    expect(usage.kind).toBe('LLM');
    expect(usage.parentSpanId).toBe(attemptSpan.spanId);

    const gate = spanNamed(result.spans, 'gate') as {
      kind: string; parentSpanId: string; attributes: Record<string, unknown>; startIso: string; endIso: string;
    };
    expect(gate.kind).toBe('GUARDRAIL');
    expect(gate.parentSpanId).toBe(attemptSpan.spanId);
    expect(gate.attributes['fleet.gate.result']).toBe('pass');
    expect(gate.attributes['fleet.gate.exit_code']).toBe(0);
    expect(gate.startIso).toBe(time(32));
    expect(gate.endIso).toBe(time(32));

    const review = spanNamed(result.spans, 'review') as { kind: string; parentSpanId: string; attributes: Record<string, unknown> };
    expect(review.kind).toBe('EVALUATOR');
    expect(review.parentSpanId).toBe(attemptSpan.spanId);
    expect(review.attributes['fleet.review.kind']).toBe('code-review');
    expect(review.attributes['fleet.review.result']).toBe('pass');
    expect(review.attributes['fleet.review.findings.major']).toBe(1);
    expect(review.attributes['fleet.review.findings.nit']).toBe(3);
  });

  it('hangs a guard check of a hand-run attempt under the attempt span', () => {
    const attempt = makeHandAttempt({ agyGuardChecks: [GUARD_REFUSED] });
    const { spans } = attemptTraceSpans(hmac, handFacts({ attempt }));
    expect(spanNamed(spans, 'agy-guard')?.parentSpanId).toBe(spanNamed(spans, 'attempt')?.spanId);
  });

  it('derives the attempt, usage, gate receipt and review receipt span ids from the §3.4 table', () => {
    const result = attemptTraceSpans(hmac, handFacts());
    const root = attemptTraceRoot(asInput(HAND_ATTEMPT_ID)) as NonNullable<ReturnType<typeof attemptTraceRoot>>;
    expect(spanNamed(result.spans, 'attempt')?.spanId).toBe(
      telemetrySpanId(hmac, root, attemptIdentity(asInput(HAND_ATTEMPT_ID)) as never),
    );
    expect(spanNamed(result.spans, 'usage')?.spanId).toBe(
      telemetrySpanId(hmac, root, usageIdentity(asInput(HAND_ATTEMPT_ID)) as never),
    );
    expect(spanNamed(result.spans, 'gate')?.spanId).toBe(
      telemetrySpanId(hmac, root, verificationReceiptIdentity(asInput('receipt-gate-1')) as never),
    );
    expect(spanNamed(result.spans, 'review')?.spanId).toBe(
      telemetrySpanId(hmac, root, reviewReceiptIdentity(asInput('receipt-review-1')) as never),
    );
  });

  it('falls back to updatedAtIso for the root end when there is no completion receipt', () => {
    const attempt = makeHandAttempt({ completionReceipt: null, updatedAtIso: time(40) });
    const result = attemptTraceSpans(hmac, handFacts({ attempt }));
    const attemptSpan = spanNamed(result.spans, 'attempt') as { endIso: string };
    expect(attemptSpan.endIso).toBe(time(40));
  });

  it('returns no spans for a conducted attempt or a non-terminal attempt', () => {
    const conducted = attemptTraceSpans(hmac, handFacts({ conductedAttemptIds: new Set([HAND_ATTEMPT_ID]) }));
    expect(conducted.spans).toEqual([]);
    const running = attemptTraceSpans(hmac, handFacts({ attempt: makeHandAttempt({ state: 'running' }) }));
    expect(running.spans).toEqual([]);
  });

  it('a receipt arriving after the root keeps the same span id and parent as when mapped together', () => {
    const lateGate = gateReceipt('receipt-gate-late', 'fail', 3);
    const early = attemptTraceSpans(hmac, handFacts({ receipts: { verification: [gateReceipt('receipt-gate-1')], review: [] } }));
    const late = attemptTraceSpans(hmac, handFacts({ receipts: { verification: [gateReceipt('receipt-gate-1'), lateGate], review: [] } }));
    const together = attemptTraceSpans(hmac, handFacts({ receipts: { verification: [gateReceipt('receipt-gate-1'), lateGate], review: [] } }));
    const root = attemptTraceRoot(asInput(HAND_ATTEMPT_ID)) as NonNullable<ReturnType<typeof attemptTraceRoot>>;
    const expectedLateId = telemetrySpanId(hmac, root, verificationReceiptIdentity(asInput('receipt-gate-late')) as never);
    const inLate = late.spans.find((span) => span.spanId === expectedLateId);
    const inTogether = together.spans.find((span) => span.spanId === expectedLateId);
    expect(inLate).toBeDefined();
    expect(inTogether).toBeDefined();
    expect(inLate?.parentSpanId).toBe(inTogether?.parentSpanId);
    expect(inLate?.attributes).toEqual(inTogether?.attributes);
    const earlyAttempt = spanNamed(early.spans, 'attempt') as { spanId: string };
    const lateAttempt = spanNamed(late.spans, 'attempt') as { spanId: string };
    expect(lateAttempt.spanId).toBe(earlyAttempt.spanId);
  });
});
