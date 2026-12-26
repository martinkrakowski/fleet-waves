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

const DISPATCH_KEY = 'run-01JB0000000000000000000000/r0/dispatch/0/a1';

/** The journal of a run whose latest step result refused the dispatch that minted `attempt-2`. */
const REFUSED_START = [
  { kind: 'intent', key: DISPATCH_KEY, mintedId: 'attempt-2', outcome: null },
  { kind: 'result', key: DISPATCH_KEY, mintedId: null, outcome: 'refused' },
  { kind: 'conduct', key: null, mintedId: null, outcome: null },
];

async function noticeFor(
  findAttemptById: (id: string) => Promise<Partial<AttemptRecord> | null>,
  reason: Parameters<typeof raiseParkNotice>[2] = 'seat-plan-exhausted',
  entries: readonly object[] = REFUSED_START,
): Promise<LaneRunParkRequest | undefined> {
  const sent: LaneRunParkRequest[] = [];
  const ctx = {
    deps: {
      workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'project-1' }) },
      attemptRepo: { findAttemptById },
      runJournal: { listForRun: async () => entries },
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
  await raiseParkNotice(ctx, record, reason, null, {} as AdvanceLaneRunRequest);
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
      const asked: string[] = [];
      const notice = await noticeFor((id) => {
        asked.push(id);
        return read();
      });
      expect(asked).toEqual(['attempt-2']);
      expect(notice).toMatchObject({ runId: 'run-1', reason: 'seat-plan-exhausted' });
      expect(notice).not.toHaveProperty('agyGuardCheck');
    }
  });

  it('adds no check to a park that does not follow from the refused start', async () => {
    const read = async () => ({ agyGuardChecks: [FAILED] });
    expect((await noticeFor(read))?.agyGuardCheck).toEqual(FAILED);
    const collectKey = DISPATCH_KEY.replace('/dispatch/', '/collect/');
    const parks = [
      noticeFor(read, 'cost-ceiling'),
      noticeFor(read, 'seat-plan-exhausted', [
        ...REFUSED_START,
        { kind: 'result', key: collectKey, mintedId: null, outcome: 'refused' },
      ]),
      noticeFor(read, 'step-refused', [
        REFUSED_START[0]!,
        { kind: 'result', key: DISPATCH_KEY, mintedId: null, outcome: 'completed' },
      ]),
    ];
    for (const notice of await Promise.all(parks)) {
      expect(notice).toMatchObject({ runId: 'run-1' });
      expect(notice).not.toHaveProperty('agyGuardCheck');
    }
  });
});
