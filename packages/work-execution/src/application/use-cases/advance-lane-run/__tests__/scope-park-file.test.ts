import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord } from '../../../../domain/execution-records.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { parkCauseText, parkCausesOf } from '../../../../domain/park-causes.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { AdvanceLaneRunRequest } from '../../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRunParkRequest } from '../../../ports/out/LaneRunParkNoticePort.out-port.js';
import { raiseParkNotice, type AdvanceStepContext } from '../step-context.js';

const RUN = 'run-01JB0000000000000000000000';
const NOW = '2026-12-19T10:00:00.000Z';
// Built from parts so the source holds no credential-shaped literal.
const SECRET_TOKEN = ['ghp_', 'abcdefghij', '0123456789'].join('');

function stepKey(step: 'collect' | 'gate'): string {
  const built = buildLaneRunStepKey({
    runId: RUN,
    round: 2,
    step,
    seatIndex: 0,
    attemptOrdinal: step === 'collect' ? 1 : null,
    head12: step === 'gate' ? 'abcdef012345' : null,
    retry: null,
  });
  if (!built.ok) throw new Error('fixture key ' + built.error);
  return built.key;
}

const COLLECT_REFUSAL = [
  laneRunIntentEntry('i1', RUN, stepKey('collect'), null, NOW),
  laneRunResultEntry('r1', RUN, stepKey('collect'), 'refused', 'edit-only-diff-findings', NOW),
];

const GATE_REFUSAL = [
  laneRunIntentEntry('i2', RUN, stepKey('gate'), null, NOW),
  laneRunResultEntry('r2', RUN, stepKey('gate'), 'completed', 'gate-failed', NOW, 'diff-check-outside-owned-paths'),
];

function entry(
  detail: string,
  action: ActionJournalEntryRecord['action'] = 'collect',
  status: ActionJournalEntryRecord['status'] = 'refused',
): ActionJournalEntryRecord {
  return {
    id: 'e1',
    attemptId: 'attempt-2',
    workOrderId: 'wo-1',
    action,
    status,
    baseCommit: 'a'.repeat(40),
    recordedAtIso: NOW,
    sessionId: null,
    detail,
  };
}

/** A gate predicate row as the gate journals it: an `accept` row whose detail is the stored result. */
function gateRow(findings: string): ActionJournalEntryRecord {
  return entry(
    JSON.stringify({
      predicate: 'diff-check',
      kind: 'diff-check',
      verdict: 'fail',
      exitCode: null,
      durationMs: 12,
      detail: findings,
    }),
    'accept',
    'refused',
  );
}

async function noticeFor(
  runEntries: readonly object[],
  executionJournal?: { listJournalEntriesForAttempt: (id: string) => Promise<readonly object[]> },
): Promise<LaneRunParkRequest> {
  const sent: LaneRunParkRequest[] = [];
  const ctx = {
    deps: {
      workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'project-1' }) },
      runJournal: { listForRun: async () => runEntries },
      parkCauses: (entries: unknown, runId: unknown, round: unknown) => parkCausesOf(entries, runId, round, types.isProxy),
      ...(executionJournal === undefined ? {} : { executionJournal }),
      parkNotice: {
        recordParkAttention: async (request: LaneRunParkRequest) => {
          sent.push(request);
          return { outcome: 'recorded' };
        },
      },
    },
  } as unknown as AdvanceStepContext;
  const record = {
    runId: RUN,
    workOrderId: 'wo-1',
    round: 2,
    parkCount: 1,
    attemptIds: ['attempt-1', 'attempt-2'],
    parked: null,
  } as unknown as LaneRunRecord;
  await raiseParkNotice(ctx, record, 'gate-unrelated', null, {} as AdvanceLaneRunRequest);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

describe('outside-scope file in the park notice', () => {
  it('attaches the offending outside-scope file from the attempt journal to the park notice cause', async () => {
    const asked: string[] = [];
    const notice = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async (id) => {
        asked.push(id);
        return [
          entry('2 finding(s): outside/first.ts outside-allowed-paths'),
          entry(`4 finding(s): outside/first.ts:7 outside-allowed-paths; ${SECRET_TOKEN} secret-pattern:aws; outside/first.ts outside-allowed-paths; outside/second.ts:12 outside-owned-paths`),
        ];
      },
    });
    expect(asked).toEqual(['attempt-2']);
    expect(notice.causesState).toBe('listed');
    expect(notice.causes).toEqual([{
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
      file: 'outside/first.ts', more: 1,
    }]);
    expect(parkCauseText(notice.causes![0]!)).toBe(
      'collect/edit-only-diff-findings, resume does not help, outside-scope file: outside/first.ts (+1 more)',
    );

    const gate = await noticeFor(GATE_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        gateRow('1 finding(s): leftover/x.ts:3 outside-owned-paths'),
      ],
    });
    expect(gate.causes).toEqual([{
      step: 'gate', reasonCode: 'gate-failed', detail: 'diff-check-outside-owned-paths', resumeHelps: true,
      file: 'leftover/x.ts',
    }]);
    expect(parkCauseText(gate.causes![0]!)).toBe(
      'gate/gate-failed (diff-check-outside-owned-paths), resume may help, outside-scope file: leftover/x.ts',
    );
  });

  it('reads the offending file of a failed gate diff check from the stored gate predicate row', async () => {
    const several = await noticeFor(GATE_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        gateRow('3 finding(s): leftover/one.ts:3 outside-owned-paths; leftover/two.ts outside-allowed-paths; leftover/three.ts outside-owned-paths'),
      ],
    });
    expect(several.causes![0]).toMatchObject({ file: 'leftover/one.ts', more: 2 });

    const other = await noticeFor(GATE_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        entry(
          JSON.stringify({
            predicate: 'build',
            kind: 'command',
            verdict: 'fail',
            exitCode: 1,
            durationMs: 12,
            detail: '1 finding(s): leftover/other.ts outside-owned-paths',
          }),
          'accept',
          'refused',
        ),
      ],
    });
    expect(other.causes![0]).not.toHaveProperty('file');

    const unreadable = await noticeFor(GATE_REFUSAL, {
      listJournalEntriesForAttempt: async () => [entry('{not json', 'accept', 'refused')],
    });
    expect(unreadable.causesState).toBe('listed');
    expect(unreadable.causes![0]).not.toHaveProperty('file');
  });

  it('reads production rule-at-path diff-findings details and keeps the file and extra count', async () => {
    const single = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        entry('edit-only commit refused: diff-findings (outside-owned-paths@packages/example/other.ts)'),
      ],
    });
    expect(single.causes).toEqual([{
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
      file: 'packages/example/other.ts',
    }]);
    expect(parkCauseText(single.causes![0]!)).toBe(
      'collect/edit-only-diff-findings, resume does not help, outside-scope file: packages/example/other.ts',
    );

    const multiple = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        entry('edit-only commit refused: diff-findings (outside-owned-paths@packages/example/a.ts, secret-shape@packages/example/b.ts, outside-allowed-paths@packages/example/c.ts, outside-owned-paths@packages/example/a.ts...)'),
      ],
    });
    expect(multiple.causes).toEqual([{
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
      file: 'packages/example/a.ts', more: 1,
    }]);

    const omitted = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        entry('edit-only commit refused: diff-findings (outside-owned-paths@<path-omitted>, secret-shape@packages/example/secret.txt)'),
      ],
    });
    expect(omitted.causes![0]).not.toHaveProperty('file');
  });

  it('ignores secret-pattern findings and falls back cleanly when the attempt journal is absent or throws', async () => {
    const withSecrets = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async () => [
        entry(`2 finding(s): ${SECRET_TOKEN} secret-pattern:aws; dir with space/a.ts outside-allowed-paths`),
      ],
    });
    expect(withSecrets.causesState).toBe('listed');
    expect(withSecrets.causes![0]).not.toHaveProperty('file');
    expect(parkCauseText(withSecrets.causes![0]!)).toBe('collect/edit-only-diff-findings, resume does not help');
    expect(parkCauseText(withSecrets.causes![0]!)).not.toContain(SECRET_TOKEN);

    const missing = await noticeFor(COLLECT_REFUSAL);
    expect(missing.causes![0]).not.toHaveProperty('file');
    const empty = await noticeFor(COLLECT_REFUSAL, { listJournalEntriesForAttempt: async () => [] });
    expect(empty.causes![0]).not.toHaveProperty('file');
    const throwing = await noticeFor(COLLECT_REFUSAL, {
      listJournalEntriesForAttempt: async () => { throw new Error('unreadable'); },
    });
    expect(throwing.causesState).toBe('listed');
    expect(throwing.causes![0]).not.toHaveProperty('file');
    expect(parkCauseText(throwing.causes![0]!)).toBe('collect/edit-only-diff-findings, resume does not help');
  });
});
