/**
 * What an unanswered park question does: the default the adapter sends, the
 * real ask and expiry use cases that act on it, and the real advance step that
 * reads the run afterwards. Stores are in memory or in a temporary folder.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AskOwnerQuestionUseCase,
  CoordinationRequestRepositoryAdapter,
  ExpireOwnerQuestionsUseCase,
  FindOwnerQuestionByKeyUseCase,
  OwnerQuestionRepositoryAdapter,
} from '@fleet/operator-coordination';

import { AdvanceLaneRunUseCase } from '../../../application/use-cases/AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../../../application/use-cases/AdvanceLaneRunUseCase.use-case.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import {
  LaneRunParkNoticeAdapter,
  PARK_QUESTION_REASONS,
  PARK_STOP_DEFAULT_REASONS,
  parkDefaultAnswer,
} from '../LaneRunParkNoticeAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';

const APPLIED = ['blocker-after-round-2', 'seat-plan-exhausted'] as const;

const ASKED_AT = '2026-10-27T10:00:00.000Z';
const BEFORE_EXPIRY = '2026-11-03T09:59:00.000Z';
const EXPIRES_AT = '2026-11-03T10:00:00.000Z';
const AFTER_EXPIRY = '2026-11-04T10:00:00.000Z';
const LEASE_MS = 300_000;
const RUN_ID = 'run-01JB0000000000000000000000';
const KEY = `${RUN_ID}/park@1`;
const QUESTION_ID = `park-question:${KEY}`;

function requestFor(reason: string) {
  return { key: KEY, projectId: 'proj-1', workOrderId: 'wo-example-1', runId: RUN_ID, reason, parkCount: 1 };
}

async function askedWith(reason: string): Promise<Record<string, unknown>> {
  const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
  const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
  await adapter.askParkQuestion(requestFor(reason));
  return askOwnerQuestion.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe('the default a park question carries', () => {
  it('asks a parked run with a default that leaves it parked', async () => {
    expect(PARK_STOP_DEFAULT_REASONS).toEqual(APPLIED);
    for (const reason of APPLIED) {
      const ask = await askedWith(reason);
      expect(ask.defaultAnswer, reason).toEqual({ optionId: 'stop', atExpiry: 'apply' });
      expect(ask, reason).not.toHaveProperty('expiresAt');
      expect(ask.recommendation, reason).toMatchObject({ optionId: 'resume' });
      expect(ask.options, reason).toContainEqual({
        id: 'stop',
        label: 'Stop the run',
        consequence: 'The lane run stops and stays parked.',
      });
    }
  });

  it('applies a default only where the stop option leaves the run parked', async () => {
    const applied: Record<string, unknown>[] = [];
    for (const reason of PARK_QUESTION_REASONS) {
      const ask = await askedWith(reason);
      if ((ask.defaultAnswer as { atExpiry: string }).atExpiry === 'apply') {
        applied.push(ask);
      }
    }
    expect(applied).toHaveLength(2);
    for (const ask of applied) {
      expect(ask.options).toContainEqual(expect.objectContaining({ id: 'stop', consequence: 'The lane run stops and stays parked.' }));
    }
  });

  it.each(['owner-merge', 'ambiguous'])(
    'escalates a merge and an ambiguous outcome instead of applying a default',
    async (reason) => {
      const ask = await askedWith(reason);
      expect(ask.defaultAnswer).toEqual({ optionId: 'resume', atExpiry: 'escalate' });
      expect(ask).not.toHaveProperty('expiresAt');
    },
  );

  it.each(['one-way-door', 'fix-seats-exhausted', 'fix-no-progress', 'escalation-seat-unavailable'])(
    'escalates a reason whose stop option releases the work order',
    async (reason) => {
      const ask = await askedWith(reason);
      expect(ask.defaultAnswer).toEqual({ optionId: 'stop', atExpiry: 'escalate' });
      expect(ask).not.toHaveProperty('expiresAt');
      expect((ask.options as { id: string }[]).map((option) => option.id)).toEqual(['stop', 'leave']);
    },
  );

  it('escalates a park reason that is not in the closed list', () => {
    expect(PARK_QUESTION_REASONS).not.toContain('a-later-reason');
    expect(parkDefaultAnswer('a-later-reason', 'resume')).toEqual({ optionId: 'resume', atExpiry: 'escalate' });
  });
});

describe('a park question nobody answers', () => {
  let stateDir: string;
  let nowIso: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'park-default-'));
    nowIso = ASKED_AT;
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  function questionStore() {
    const clock = { nowIso: () => nowIso };
    const ownerQuestionRepo = new OwnerQuestionRepositoryAdapter({ stateDir });
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo,
      requestRepo: new CoordinationRequestRepositoryAdapter({ stateDir }),
      clock,
    });
    const find = new FindOwnerQuestionByKeyUseCase({ ownerQuestionRepo });
    const expire = new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo, clock });
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      askOwnerQuestion: (request) => ask.execute(request),
      findOwnerQuestionByKey: (request) => find.findOwnerQuestionByKey(request),
    });
    return { ownerQuestionRepo, ask, expire, adapter };
  }

  /** A parked run whose notice has not landed yet, advanced by the real use case. */
  async function parkedRun(reason: string, adapter: LaneRunParkNoticeAdapter, qualifier: string | null = null) {
    const created = LaneRun.create({
      version: 1,
      runId: RUN_ID,
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: [],
      prNumber: null,
      parked: { reason, qualifier, parkedFrom: 'fixing', questionId: null },
      parkCount: 1,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    const runRepo = new LaneRunRepositoryAdapter();
    const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await runRepo.create(created.value.toRecord());
    await runJournal.append(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'parked', ASKED_AT));
    let minted = 1;
    const deps = {
      runRepo,
      runJournal,
      attemptRepo: new AttemptRepositoryAdapter(),
      executionJournal: new ExecutionJournalAdapter(),
      newUlid: () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0'),
      parkNotice: adapter,
      workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'proj-1' }) },
    } as unknown as AdvanceLaneRunDependencies;
    const useCase = new AdvanceLaneRunUseCase(deps);
    // Each advance takes its own lease, as a driver pass does: the earlier one has expired by then.
    let fence = 0;
    const advance = async () => {
      const leaseUntilIso = new Date(Date.parse(nowIso) + LEASE_MS).toISOString();
      const leased = await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: fence, leaseUntilIso, nowIso });
      expect(leased.outcome).toBe('saved');
      fence += 1;
      return useCase.advanceLaneRun({ runId: RUN_ID, lease: { holderId: 'driver', fence }, halted: false, nowIso });
    };
    const view = async () => {
      const stored = await runRepo.get(RUN_ID);
      return { parked: stored?.parked, parkCount: stored?.parkCount, journal: await runJournal.listForRun(RUN_ID) };
    };
    return { advance, view };
  }

  it.each(APPLIED)('is accepted by the ask use case with an expiry filled in', async (reason) => {
    const store = questionStore();
    const run = await parkedRun(reason, store.adapter);
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await store.ownerQuestionRepo.get(QUESTION_ID)).toMatchObject({
      state: 'open',
      expiresAt: EXPIRES_AT,
      defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    });
    const parked = await run.view();
    expect(parked.parked).toMatchObject({ reason, questionId: QUESTION_ID });

    nowIso = BEFORE_EXPIRY;
    expect((await store.expire.execute()).defaulted).toEqual([]);

    nowIso = AFTER_EXPIRY;
    expect((await store.expire.execute()).defaulted).toHaveLength(1);
    expect(await store.ownerQuestionRepo.get(QUESTION_ID)).toMatchObject({
      state: 'answered',
      answer: { optionId: 'stop', answeredVia: 'default', actor: 'default-rule' },
    });
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await run.view()).toEqual(parked);
  });

  it.each([
    ['owner-merge', null],
    ['ambiguous', 'code-review'],
    ['escalation-seat-unavailable', null],
  ])('leaves an escalated %s question open and the run parked', async (reason, qualifier) => {
    const store = questionStore();
    const run = await parkedRun(String(reason), store.adapter, qualifier);
    await run.advance();
    const parked = await run.view();

    nowIso = AFTER_EXPIRY;
    const swept = await store.expire.execute();
    expect(swept.defaulted).toEqual([]);
    expect(swept.overdue).toHaveLength(1);
    expect((await store.ownerQuestionRepo.get(QUESTION_ID))?.state).toBe('open');
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await run.view()).toEqual(parked);
  });

  it('finds a question recorded with the earlier default and keeps that default after expiry', async () => {
    const store = questionStore();
    // The earlier ask: the same question with a null expiry and no default named.
    const earlier = new LaneRunParkNoticeAdapter({
      askOwnerQuestion: (request) => {
        const { defaultAnswer: _later, ...rest } = request as Record<string, unknown>;
        void _later;
        return store.ask.execute({ ...rest, expiresAt: null });
      },
    });
    const request = requestFor('seat-plan-exhausted');
    expect(await earlier.askParkQuestion(request)).toEqual({ outcome: 'recorded', questionId: QUESTION_ID });

    nowIso = AFTER_EXPIRY;
    expect(await store.adapter.askParkQuestion(request)).toEqual({ outcome: 'exists', questionId: QUESTION_ID });
    const swept = await store.expire.execute();
    expect(swept.defaulted).toEqual([]);
    expect(swept.overdue).toHaveLength(1);
    expect(await store.ownerQuestionRepo.get(QUESTION_ID)).toMatchObject({
      state: 'open',
      expiresAt: EXPIRES_AT,
      defaultAnswer: { optionId: 'resume', atExpiry: 'escalate' },
    });
  });

  it('reports a refused ask as refused and records nothing', async () => {
    const store = questionStore();
    await store.adapter.askParkQuestion(requestFor('seat-plan-exhausted'));
    const changed = { ...requestFor('seat-plan-exhausted'), workOrderId: 'wo-other' };
    expect(await store.adapter.askParkQuestion(changed)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await store.ownerQuestionRepo.list({ state: 'open' })).toHaveLength(1);
  });
});
