/**
 * `questions digest` tests: the pure selection over the open questions, the
 * lane runs and the work orders at a fixed clock, and the command's refusals
 * (any flag, an unknown work-order state, an unreadable store).
 */

import { describe, expect, it } from 'vitest';

import type { OwnerQuestionRecord } from '@fleet/operator-coordination';
import { LaneRun, type LaneRunRecord, type WorkOrderRecord } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import {
  MAX_DIGEST_ITEMS,
  selectQuestionsDigest,
  type QuestionsDigestResult,
} from '../commands/questions-digest.js';

const NOW_MS = Date.parse('2026-12-20T00:00:00.000Z');
const NOW_ISO = '2026-12-01T00:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const LIVE_RUN_ID = 'run-01JB0000000000000000000001';
const STOPPED_RUN_ID = 'run-01JB0000000000000000000002';

/** One plain question record; the fields a test does not care about stay fixed. */
function question(id: string, overrides: Partial<OwnerQuestionRecord> = {}): OwnerQuestionRecord {
  return {
    questionId: id,
    revision: 1,
    askedBy: 'orchestrator',
    title: `Title of ${id}`,
    body: `Body of ${id}`,
    options: [{ id: 'keep', label: 'Keep it', consequence: 'Nothing changes' }],
    recommendation: { optionId: 'keep', because: 'It is the safe option' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [],
    state: 'open',
    askedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
}

/** One valid stored lane run for a work order. */
function laneRun(runId: string, workOrderId: string): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  });
  if (!created.success) {
    throw new Error('fixture must be a valid lane run');
  }
  return created.value.toRecord();
}

/** One stored work-order record in a given state. */
function workOrder(id: string, state: WorkOrderRecord['state']): WorkOrderRecord {
  return {
    id,
    projectId: 'project-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/repo',
    baseCommit: 'a'.repeat(40),
    ownedPaths: [],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
  };
}

interface Invocation {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** One in-process CLI invocation over an injected runtime. */
async function invoke(runtime: FleetCliRuntime, argv: readonly string[]): Promise<Invocation> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = await runCli([...argv], io, runtime);
  return { code, stdout: out.join(''), stderr: err.join('') };
}

function runDigest(runtime: FleetCliRuntime, flags: readonly string[] = []): Promise<Invocation> {
  return invoke(runtime, ['questions', 'digest', ...flags]);
}

/** Store one open question through its repository, as a separate process would have. */
async function seedQuestion(
  runtime: FleetCliRuntime,
  id: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const record = {
    questionId: id,
    revision: 1,
    askedBy: 'orchestrator',
    title: `Title of ${id}`,
    body: `Body of ${id}`,
    options: [
      { id: 'keep', label: 'Keep it', consequence: 'Nothing changes' },
      { id: 'drop', label: 'Drop it', consequence: 'It is removed' },
    ],
    recommendation: { optionId: 'keep', because: 'It is the safe option' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [],
    state: 'open',
    askedAt: NOW_ISO,
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
  await runtime.coordination.ownerQuestionRepository.save(
    record as unknown as OwnerQuestionRecord,
    0,
  );
}

describe('questions digest selection', () => {
  it('lists at most five questions with overdue ones first', () => {
    const questions = [
      question('q-a', { askedAt: '2026-12-01T00:00:00Z' }),
      question('q-b', { askedAt: '2026-12-02T00:00:00Z' }),
      question('q-c', { doorKind: 'one-way', askedAt: '2026-12-03T00:00:00Z' }),
      question('q-d', { askedAt: '2026-12-19T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' }),
      question('q-e', { askedAt: '2026-12-18T00:00:00Z', expiresAt: '2026-12-05T00:00:00Z' }),
      question('q-f', { doorKind: 'one-way', askedAt: '2026-12-04T00:00:00Z' }),
      question('q-g', { askedAt: '2026-12-06T00:00:00Z' }),
    ];
    const result = selectQuestionsDigest(questions, [], [], NOW_MS);
    expect(result.items.map((item) => item.questionId)).toEqual([
      'q-e',
      'q-d',
      'q-c',
      'q-f',
      'q-a',
    ]);
    expect(result.items).toHaveLength(MAX_DIGEST_ITEMS);
    expect(result.overdue).toBe(2);
    expect(result.waiting).toBe(2);
    expect(result.endedWork).toBe(0);
    expect(result.unknownWork).toBe(0);
  });

  it('counts a question whose work has ended and never lists it', () => {
    const blocked = question('q-blocked', { blocks: [{ kind: 'lane', ref: RUN_ID }] });
    const result = selectQuestionsDigest(
      [blocked, question('q-open')],
      [laneRun(RUN_ID, 'wo-merged')],
      [workOrder('wo-merged', 'merged')],
      NOW_MS,
    );
    expect(result.endedWork).toBe(1);
    expect(result.items.map((item) => item.questionId)).toEqual(['q-open']);
    expect(result.text.join('\n')).not.toContain(blocked.title);
  });

  it('counts a question whose run has no record apart from the ended ones', () => {
    const ended = question('q-ended', { blocks: [{ kind: 'lane', ref: RUN_ID }] });
    const missing = question('q-missing', { blocks: [{ kind: 'lane', ref: LIVE_RUN_ID }] });
    const result = selectQuestionsDigest(
      [ended, missing],
      [laneRun(RUN_ID, 'wo-stopped')],
      [workOrder('wo-stopped', 'stopped')],
      NOW_MS,
    );
    expect(result.endedWork).toBe(1);
    expect(result.unknownWork).toBe(1);
    expect(result.items).toEqual([]);
  });

  it('keeps a question that also blocks a lane still at work', () => {
    const runs = [
      laneRun(RUN_ID, 'wo-merged'),
      laneRun(LIVE_RUN_ID, 'wo-live'),
      laneRun(STOPPED_RUN_ID, 'wo-stopped'),
    ];
    const orders = [
      workOrder('wo-merged', 'merged'),
      workOrder('wo-live', 'implementing'),
      workOrder('wo-stopped', 'stopped'),
    ];
    const partly = question('q-partly', {
      blocks: [
        { kind: 'lane', ref: RUN_ID },
        { kind: 'lane', ref: LIVE_RUN_ID },
      ],
    });
    const allEnded = question('q-all-ended', {
      blocks: [
        { kind: 'lane', ref: RUN_ID },
        { kind: 'lane', ref: STOPPED_RUN_ID },
      ],
    });
    const result = selectQuestionsDigest([partly, allEnded], runs, orders, NOW_MS);
    expect(result.items.map((item) => item.questionId)).toEqual(['q-partly']);
    expect(result.endedWork).toBe(1);
    expect(result.unknownWork).toBe(0);
  });

  it('shows what happens at expiry for each question', () => {
    const applied = question('q-apply', {
      askedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2026-12-10T00:00:00Z',
      recommendation: { optionId: 'rollback', because: 'It is reversible' },
      defaultAnswer: { optionId: 'keep', atExpiry: 'apply' },
    });
    const escalated = question('q-escalate', {
      askedAt: '2026-12-02T00:00:00Z',
      expiresAt: '2026-12-11T00:00:00Z',
      defaultAnswer: { optionId: 'keep', atExpiry: 'escalate' },
    });
    const plain = question('q-none', {
      askedAt: '2026-12-03T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
    });
    const result = selectQuestionsDigest([applied, escalated, plain], [], [], NOW_MS);
    expect(
      result.items.map((item) => [
        item.questionId,
        item.atExpiry,
        item.overdue,
        item.expiresAt,
        item.recommendedOptionId,
      ]),
    ).toEqual([
      ['q-apply', 'apply', true, '2026-12-10T00:00:00Z', 'rollback'],
      ['q-escalate', 'escalate', true, '2026-12-11T00:00:00Z', 'keep'],
      ['q-none', null, false, '2027-01-01T00:00:00Z', 'keep'],
    ]);
  });

  it('keeps a reserved id from matching an inherited record', () => {
    const blocked = question('q-blocked', { blocks: [{ kind: 'lane', ref: RUN_ID }] });
    const result = selectQuestionsDigest([blocked], [laneRun(RUN_ID, 'constructor')], [], NOW_MS);
    expect(result.unknownWork).toBe(1);
    expect(result.items).toEqual([]);
  });
});

describe('questions digest command', () => {
  it('never prints the body of a question', async () => {
    const runtime = createFleetCliRuntime({});
    await seedQuestion(runtime, 'q-body', {
      title: 'A short title',
      body: 'SECRET-BODY-SENTINEL',
    });
    const invocation = await runDigest(runtime);
    expect(invocation.code).toBe(0);
    expect(invocation.stdout).toContain('A short title');
    expect(invocation.stdout).not.toContain('SECRET-BODY-SENTINEL');
    const result = JSON.parse(invocation.stdout) as QuestionsDigestResult;
    expect(result.outcome).toBe('listed');
    expect(result.text.join('\n')).not.toContain('SECRET-BODY-SENTINEL');
  });

  it('refuses any flag with a usage error', async () => {
    const runtime = createFleetCliRuntime({});
    for (const flags of [
      ['--json', '{"state":"open"}'],
      ['--state', 'open'],
      ['--limit', '5'],
    ]) {
      const invocation = await runDigest(runtime, flags);
      expect(invocation.code, `exit code for ${flags.join(' ')}`).toBe(2);
      expect(invocation.stdout, `stdout for ${flags.join(' ')}`).toBe('');
      expect(invocation.stderr, `stderr for ${flags.join(' ')}`).toContain('takes no flags');
    }
  });

  it('reads an empty --json as no flag and keeps the global --state-dir valid', async () => {
    const runtime = createFleetCliRuntime({});
    const emptyJson = await runDigest(runtime, ['--json', '{}']);
    expect(emptyJson.code).toBe(0);
    const withStateDir = await invoke(runtime, [
      '--state-dir',
      '/tmp/opencode/questions-digest-state',
      'questions',
      'digest',
    ]);
    expect(withStateDir.code).toBe(0);
  });

  it('fails on a work order with an unknown state', async () => {
    for (const badState of ['bogus', null, undefined, ['merged']] as const) {
      const runtime = createFleetCliRuntime({});
      await runtime.execution.workOrderRepository.saveWorkOrder({
        ...workOrder('wo-bad', 'approved'),
        state: badState,
      } as unknown as WorkOrderRecord);
      const invocation = await runDigest(runtime);
      expect(invocation.code, `exit code for state ${String(badState)}`).toBe(1);
      expect(invocation.stdout, `stdout for state ${String(badState)}`).toBe('');
    }
  });

  it('fails when a store cannot be read instead of printing a partial digest', async () => {
    const base = createFleetCliRuntime({});
    await seedQuestion(base, 'q-readable');
    const runtime = {
      ...base,
      execution: {
        ...base.execution,
        workOrderRepository: {
          listWorkOrdersByProject: async () => {
            throw new Error('the work order store is unreadable');
          },
        },
      },
    } as unknown as FleetCliRuntime;
    const invocation = await runDigest(runtime);
    expect(invocation.code).toBe(1);
    expect(invocation.stdout).toBe('');
    expect(invocation.stderr).toContain('unreadable');
  });
});
