import { describe, expect, it } from 'vitest';

import type { AgyGuardCheckRecord } from '../../../domain/agy-guard-check.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import { raiseParkNotice, type AdvanceStepContext } from './step-context.js';

const FAILED: AgyGuardCheckRecord = {
  callPoint: 'before-run',
  outcome: 'failed',
  hostName: 'example-host',
  checkedAtIso: '2026-12-26T10:00:00.000Z',
  durationMs: 900,
  exitCode: 1,
  checks: ['process-left'],
};

async function noticeFor(
  findAttemptById: (id: string) => Promise<Partial<AttemptRecord> | null>,
): Promise<LaneRunParkRequest | undefined> {
  const sent: LaneRunParkRequest[] = [];
  const ctx = {
    deps: {
      workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'project-1' }) },
      attemptRepo: { findAttemptById },
      parkNotice: {
        recordParkAttention: async (request: LaneRunParkRequest) => {
          sent.push(request);
          return { outcome: 'recorded' };
        },
      },
    },
  } as unknown as AdvanceStepContext;
  const record = {
    runId: 'run-1',
    workOrderId: 'wo-1',
    parkCount: 1,
    attemptIds: ['attempt-1', 'attempt-2'],
    parked: null,
  } as unknown as LaneRunRecord;
  await raiseParkNotice(ctx, record, 'seat-plan-exhausted', null, {} as AdvanceLaneRunRequest);
  return sent[0];
}

describe('raiseParkNotice guard check', () => {
  it("carries the newest attempt's last guard check when it was not clean", async () => {
    const asked: string[] = [];
    const notice = await noticeFor(async (id) => {
      asked.push(id);
      return { agyGuardChecks: [{ ...FAILED, outcome: 'clean', exitCode: 0, checks: [] }, FAILED] };
    });
    expect(asked).toEqual(['attempt-2']);
    expect(notice?.agyGuardCheck).toEqual(FAILED);
  });

  it('still raises the notice, without a check, when there is none, it was clean or the attempt cannot be read', async () => {
    const reads: readonly (() => Promise<Partial<AttemptRecord> | null>)[] = [
      async () => null,
      async () => ({}),
      async () => ({ agyGuardChecks: [{ ...FAILED, outcome: 'clean', exitCode: 0, checks: [] }] }),
      async () => { throw new Error('unreadable'); },
    ];
    for (const read of reads) {
      const notice = await noticeFor(read);
      expect(notice).toMatchObject({ runId: 'run-1', reason: 'seat-plan-exhausted' });
      expect(notice).not.toHaveProperty('agyGuardCheck');
    }
  });
});
