import { describe, expect, it } from 'vitest';

import type { CapacityReservationRecord, WorkOrderRecord } from '../execution-records.js';
import type { HeldWorkOrderRecord } from '../held-work-order.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { PARKED_HOLD_MAX_FILES, parkedHoldCandidates, parkedHoldsOf, type ParkedHoldFacts } from '../parked-holds.js';

const [R1, R2, R3] = ['1', '2', '3'].map((digit) => `run-${digit.padStart(26, '0')}`) as [string, string, string];
const NOW = '2026-01-01T12:00:00.000Z';

const order = (id: string, extra: Partial<WorkOrderRecord> = {}): WorkOrderRecord =>
  ({ id, state: 'approved', ownedPaths: ['src/a.ts'], prerequisiteWorkOrderIds: [], createdAtIso: '2026-01-01T11:00:00.000Z', ...extra }) as WorkOrderRecord;
const run = (runId: string, workOrderId: string, parked = true): LaneRunRecord =>
  ({ runId, workOrderId, attemptIds: [`attempt-${runId}`], parked: parked ? { reason: 'blocker-after-round-2' } : null }) as unknown as LaneRunRecord;
const held = (workOrderId: string, blockerId: string, ownedPaths: readonly string[] | null, extra: object = {}): HeldWorkOrderRecord =>
  ({
    workOrderId, blockerId, blockerKind: 'active-work-order', stage: 'held', heldAtIso: '2026-01-01T11:30:00.000Z',
    ...(ownedPaths === null ? {} : { request: { ownedPaths } }), ...extra,
  }) as unknown as HeldWorkOrderRecord;
const conduct = (runId: string, state: string, recordedAtIso = '2026-01-01T10:00:00.000Z'): LaneRunJournalEntryRecord =>
  ({ version: 1, entryId: `${runId}-${state}`, runId, kind: 'conduct', key: null, state, outcome: null, reasonCode: null, detail: null, recordedAtIso }) as unknown as LaneRunJournalEntryRecord;

function holds(facts: Partial<ParkedHoldFacts>, states: Record<string, readonly LaneRunJournalEntryRecord[]>) {
  const candidates = parkedHoldCandidates({ runs: [], workOrders: [], held: [], reservations: [], ...facts }, NOW);
  return parkedHoldsOf(candidates, new Map(Object.entries(states)), NOW);
}

describe('parked holds', () => {
  it('names the parked run, the waiting registration, the shared files and both kinds of wait', () => {
    const facts = { runs: [run(R1, 'a')], workOrders: [order('a', { ownedPaths: ['src/a.ts', 'src/dir'] }), order('c', { prerequisiteWorkOrderIds: ['a'] })], held: [held('b', 'a', ['src/dir/x.ts', 'src/other.ts'])] };
    expect(holds(facts, { [R1]: [conduct(R1, 'parked')] })).toEqual([
      {
        runId: R1, workOrderId: 'a', state: 'parked', parkedMinutes: 120, laneSlot: 'none',
        waiting: [
          { workOrderId: 'b', waitsFor: 'files', files: ['src/dir/x.ts'], waitedMinutes: 30 },
          { workOrderId: 'c', waitsFor: 'prerequisite', waitedMinutes: 60 },
        ],
      },
    ]);
  });

  it('names an order that waits for the merge, and not one that has started or ended', () => {
    const needs = { prerequisiteWorkOrderIds: ['a'] };
    const facts = {
      runs: [run(R1, 'a'), run(R2, 'started', false)],
      workOrders: [order('a'), order('b', needs), order('started', needs), order('ended', { ...needs, state: 'stopped' })],
    };
    expect(holds(facts, { [R1]: [conduct(R1, 'parked')], [R2]: [conduct(R2, 'gating')] })[0]?.waiting).toEqual([
      { workOrderId: 'b', waitsFor: 'prerequisite', waitedMinutes: 60 },
    ]);
  });

  it('names a parked run that still has a lane slot, and no parked run that holds nothing', () => {
    const reservations = [{ attemptId: `attempt-${R1}`, held: true }, { attemptId: `attempt-${R2}`, held: false }] as CapacityReservationRecord[];
    const facts = { runs: [run(R1, 'a'), run(R2, 'b')], workOrders: [order('a'), order('b')], reservations };
    const found = holds(facts, { [R1]: [conduct(R1, 'parked')], [R2]: [conduct(R2, 'parked')] });
    expect(found.map(({ runId, laneSlot }) => [runId, laneSlot])).toEqual([[R1, 'held']]);
  });

  it('leaves out a working run, an ended run and an order that has ended', () => {
    const facts = {
      runs: [run(R1, 'a', false), run(R2, 'b'), run(R3, 'c')],
      workOrders: [order('a'), order('b'), order('c', { state: 'merged' })],
      held: [held('x', 'a', ['src/a.ts']), held('y', 'b', ['src/a.ts']), held('z', 'c', ['src/a.ts'])],
    };
    expect(holds(facts, { [R1]: [conduct(R1, 'gating')], [R2]: [conduct(R2, 'stopped')], [R3]: [conduct(R3, 'parked')] })).toEqual([]);
  });

  it('is unknown, never absent, when the record and the journal disagree', () => {
    const facts = { runs: [run(R1, 'a'), run(R2, 'b', false)], workOrders: [order('a'), order('b')], held: [held('x', 'a', ['src/a.ts']), held('y', 'b', ['src/a.ts'])] };
    const found = holds(facts, { [R2]: [conduct(R2, 'parked')] });
    expect(found.map(({ runId, state, parkedMinutes }) => [runId, state, parkedMinutes])).toEqual([
      [R1, 'unknown', 'unknown'],
      [R2, 'unknown', 120],
    ]);
  });

  it.each([
    ['no request on record', null],
    ['a path that cannot be trusted', ['src/a.ts', '../escape']],
    ['a control character', ['src/a\u0007.ts']],
    ['no shared file', ['src/z.ts']],
  ])('says the files are unknown with %s', (_name, paths) => {
    const facts = { runs: [run(R1, 'a')], workOrders: [order('a')], held: [held('b', 'a', paths)] };
    expect(holds(facts, { [R1]: [conduct(R1, 'parked')] })[0]?.waiting[0]?.files).toBe('unknown');
  });

  it('bounds the files and gives no age for an unreadable or a future time', () => {
    const paths = Array.from({ length: PARKED_HOLD_MAX_FILES + 3 }, (_, index) => `src/f${index}.ts`);
    const facts = {
      runs: [run(R1, 'a')], workOrders: [order('a', { ownedPaths: ['src'] })],
      held: [held('b', 'a', paths, { heldAtIso: 'never' }), held('c', 'a', paths, { heldAtIso: '2027-01-01T00:00:00.000Z' })],
    };
    const waiting = holds(facts, { [R1]: [conduct(R1, 'parked')] })[0]!.waiting;
    expect(waiting[0]).toMatchObject({ files: paths.slice(0, PARKED_HOLD_MAX_FILES), filesOmitted: 3 });
    expect(waiting.map((wait) => wait.waitedMinutes)).toEqual(['unknown', 'unknown']);
  });

  it('ignores a registration held by a pull request of the same number text', () => {
    const facts = { runs: [run(R1, '7')], workOrders: [order('7')], held: [held('b', '7', ['src/a.ts'], { blockerKind: 'open-pr' })] };
    expect(holds(facts, { [R1]: [conduct(R1, 'parked')] })).toEqual([]);
  });

  it('lists the longest parked run first', () => {
    const facts = { runs: [run(R1, 'a'), run(R2, 'b')], workOrders: [order('a'), order('b')], held: [held('x', 'a', ['src/a.ts']), held('y', 'b', ['src/a.ts'])] };
    const found = holds(facts, { [R1]: [conduct(R1, 'parked')], [R2]: [conduct(R2, 'parked', '2026-01-01T09:00:00.000Z')] });
    expect(found.map((hold) => hold.runId)).toEqual([R2, R1]);
  });
});
