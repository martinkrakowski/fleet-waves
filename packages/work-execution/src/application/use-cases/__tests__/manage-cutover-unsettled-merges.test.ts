// Live merges whose result the forge has not settled hold switch and retire, and are shown by status.
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ShellStopRead } from '../../../domain/merge-owner.js';
import type { UnsettledMerge } from '../../../domain/unsettled-merges.js';
import type { ManageCutoverResult } from '../../ports/in/ManageCutoverPort.in-port.js';
import type { ShellTrainStopPort, ShellTrainStopWriteResult } from '../../ports/out/ShellTrainStopPort.out-port.js';
import { ManageCutoverUseCase, type ManageCutoverDependencies } from '../ManageCutoverUseCase.use-case.js';
import {
  AT_WINDOW_NOW, FUTURE_DEADLINE, NOW, PLAN_DIGEST, SWITCHED_AT,
  harness, journalEntries, readers, retireRequest, rollbackRequest, switchRequest, switchedRecord,
  validRetirementLedger, type Harness,
} from './manage-cutover-fixture.js';

type Reader = NonNullable<ManageCutoverDependencies['readUnsettledMerges']>;
type Move = 'switch' | 'retire';
const HOUR_MS = 3_600_000;
const SETTLE_MS = 600_000;
const iso = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();
const requestFor = (move: Move, overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  move === 'switch' ? switchRequest(overrides) : retireRequest(overrides);
const defaultNow = (move: Move): string => move === 'switch' ? NOW : AT_WINDOW_NOW;
class StopMark implements ShellTrainStopPort {
  revision: number | null = null;
  lifted: number | null = null;
  answer = false;
  constructor(public autoAnswer = true) {}
  async requestStop({ revision }: { revision: number; nowIso: string }): Promise<ShellTrainStopWriteResult> {
    this.revision = revision; this.answer = this.autoAnswer; return { outcome: 'changed' };
  }
  async read(): Promise<ShellStopRead> {
    if (this.revision === null) return { status: 'running', revision: this.lifted };
    return { status: this.answer ? 'stopped' : 'stopping', revision: this.revision };
  }
  async lift({ revision }: { revision: number; nowIso: string }): Promise<ShellTrainStopWriteResult> {
    this.lifted = revision; this.revision = null; this.answer = false; return { outcome: 'changed' };
  }
}
let mergeSeq = 0;
function merge(pullRequest: number, forge: UnsettledMerge['forge'], sinceIso = NOW): UnsettledMerge {
  mergeSeq += 1;
  const head12 = mergeSeq.toString(16).padStart(12, '0');
  return { key: `merge/0123456789ab/${pullRequest}/${head12}/merge-pr`, pullRequest, head12, sinceIso, forge };
}
const baseStatus = {
  outcome: 'completed', move: 'status', state: 'shadow', revision: 0, record: null,
  daemonStatus: 'missing', daemonLastTickOutcome: null, daemonPause: 'paused', trainPause: 'clear',
  withinRollbackWindow: null,
} as const;
function expectedCompleted(move: Move, nowIso: string, replayed = false): ManageCutoverResult {
  const record = move === 'switch'
    ? { schemaVersion: 1 as const, revision: 1, state: 'switched' as const, updatedAtIso: nowIso, switchedAtIso: nowIso, rolledBackAtIso: null, retiredAtIso: null, relaunchPlanDigest: PLAN_DIGEST, trainPauseSetByCutover: false }
    : { schemaVersion: 1 as const, revision: 2, state: 'retired' as const, updatedAtIso: nowIso, switchedAtIso: SWITCHED_AT, rolledBackAtIso: null, retiredAtIso: nowIso, relaunchPlanDigest: PLAN_DIGEST, trainPauseSetByCutover: false };
  return move === 'switch'
    ? { outcome: 'completed', move: 'switch', key: 'cutover/switch@0', replayed, state: 'switched', revision: 1, record, releasedParks: 0, vetoHoldParks: 0 }
    : { outcome: 'completed', move: 'retire', key: 'cutover/retire@1', replayed, state: 'retired', revision: 2, record };
}
interface Setup { readonly h: Harness; readonly shell: StopMark | undefined; readonly reader: MockInstance<Reader>; readonly useCase: ManageCutoverUseCase; readonly state: () => Promise<unknown>; }
async function setup(options: {
  readonly move: Move; readonly merges?: readonly UnsettledMerge[]; readonly reader?: Reader;
  readonly daemonPaused?: boolean; readonly autoAnswer?: boolean; readonly shellStop?: StopMark | null;
  readonly seed?: ReturnType<typeof switchedRecord> | null; readonly withoutUnsettledReader?: boolean;
  readonly readRetirementLedger?: ManageCutoverDependencies['readRetirementLedger'];
}): Promise<Setup> {
  const h = await harness({ seed: 'seed' in options ? options.seed : (options.move === 'switch' ? null : switchedRecord(1, false)), daemonPaused: options.daemonPaused ?? true });
  const shell = options.shellStop === null ? undefined : (options.shellStop ?? new StopMark(options.autoAnswer ?? true));
  const reader = vi.fn<Reader>(options.reader ?? (async () => ({ status: 'ok', merges: options.merges ?? [] })));
  const deps: ManageCutoverDependencies = {
    ...h.deps, ...readers(), mergeQueue: h.mergeQueue, platformMergeIdle: async () => ({ status: 'idle' }),
    ...(options.shellStop === null ? {} : { shellStop: shell }),
    ...(options.withoutUnsettledReader === true ? {} : { readUnsettledMerges: reader }),
    ...(options.readRetirementLedger === undefined ? {} : { readRetirementLedger: options.readRetirementLedger }),
  };
  return { h, shell, reader, useCase: new ManageCutoverUseCase(deps), state: async () => ({
    record: await h.repo.read(), cutoverJournal: await h.journal.listByKeyPrefix(''),
    shadowParkJournal: await h.shadowParkJournal.listByKeyPrefix(''),
    daemonPause: await h.daemonPause.read(), trainPause: await h.trainPause.read(),
    stop: shell === undefined ? null : { revision: shell.revision, lifted: shell.lifted, answer: shell.answer },
  }) };
}
describe('ManageCutoverUseCase unsettled live merges', () => {
  it.each(['switch', 'retire'] as const)('a %s waits for a merge with an unknown result', async (move) => {
    const s = await setup({ move, merges: [merge(7, 'unknown', iso(-60_000)), merge(9, 'unknown', iso(-30_000)), merge(7, 'unknown', iso(-10_000)), merge(11, 'not-merged', iso(-60_000)), merge(13, 'merged', iso(-60_000)), merge(15, 'not-merged', iso(-SETTLE_MS))] });
    const request = requestFor(move, { nowIso: new Date(Date.parse(defaultNow(move)) + HOUR_MS).toISOString() });
    const before = await s.state();
    expect(await s.useCase.execute(request)).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-7', 'pull-9', 'pull-11'] });
    expect(await s.state()).toEqual(before);
    s.reader.mockImplementation(async () => ({ status: 'ok', merges: [] }));
    expect(await s.useCase.execute(request)).toEqual(expectedCompleted(move, request.nowIso as string));
  });
  it.each(['switch', 'retire'] as const)('a %s goes on when the forge knows the result', async (move) => {
    const s = await setup({ move, merges: [merge(7, 'merged', iso(-60_000)), merge(9, 'not-merged', iso(-SETTLE_MS))] });
    expect(await s.useCase.execute(requestFor(move))).toEqual(expectedCompleted(move, defaultNow(move)));
    expect(s.reader).toHaveBeenCalledTimes(1);
  });
  it.each(['switch', 'retire'] as const)('a %s changes nothing when the live merges cannot be read in time', async (move) => {
    const cases: readonly (readonly [string, 'unreadable' | 'throw' | 'late-ok' | 'late-throw'])[] = [
      ['merge-results-unreadable', 'unreadable'], ['merge-results-unreadable', 'throw'], ['deadline-exceeded', 'late-ok'], ['deadline-exceeded', 'late-throw'],
    ];
    let last: Setup | undefined;
    for (const [reason, kind] of cases) {
      const s = await setup({ move, reader: async () => {
        if (kind === 'late-ok' || kind === 'late-throw') s.h.clock.now = FUTURE_DEADLINE;
        if (kind === 'throw' || kind === 'late-throw') throw new Error('forge silent');
        if (kind === 'unreadable') return { status: 'unreadable' };
        return { status: 'ok', merges: [] };
      } });
      last = s;
      const before = await s.state();
      expect(await s.useCase.execute(requestFor(move, { deadlineIso: FUTURE_DEADLINE }))).toEqual({ outcome: 'unknown', reason });
      expect(s.reader).toHaveBeenCalledWith(FUTURE_DEADLINE);
      expect(await s.state()).toEqual(before);
    }
    const s = last!;
    s.h.clock.now = NOW;
    s.reader.mockImplementation(async () => ({ status: 'ok', merges: [] }));
    expect(await s.useCase.execute(requestFor(move))).toEqual(expectedCompleted(move, defaultNow(move)));
    expect(s.reader).toHaveBeenLastCalledWith(undefined);
  });
  it.each(['switch', 'retire'] as const)('a %s never throws on a malformed merge element', async (move) => {
    const base = await (await setup({ move, reader: async () => ({ status: 'unreadable' }) })).useCase.execute({ move: 'status' });
    const bads: readonly unknown[] = [null, undefined, 7, 'merge', { ...merge(59, 'unknown'), pullRequest: null }, { ...merge(59, 'unknown'), sinceIso: 7 }];
    for (const bad of bads) {
      const s = await setup({ move, reader: async () => ({ status: 'ok', merges: [bad] }) as unknown as Awaited<ReturnType<Reader>> });
      const before = await s.state();
      expect(await s.useCase.execute(requestFor(move))).toEqual({ outcome: 'unknown', reason: 'merge-results-unreadable' });
      expect(await s.state()).toEqual(before);
      expect(await s.useCase.execute({ move: 'status' })).toEqual(base);
    }
  });
  it.each(['switch', 'retire'] as const)('a %s holds for an old merge with an unrecognised forge answer', async (move) => {
    const base = await (await setup({ move, reader: async () => ({ status: 'unreadable' }) })).useCase.execute({ move: 'status' });
    const silent = { ...merge(61, 'unknown', iso(-SETTLE_MS * 2)), forge: 'error' } as unknown as UnsettledMerge;
    const s = await setup({ move, reader: async () => ({ status: 'ok', merges: [silent] }) });
    const before = await s.state();
    expect(await s.useCase.execute(requestFor(move))).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-61'] });
    expect(await s.state()).toEqual(before);
    expect(await s.useCase.execute({ move: 'status' })).toEqual({
      ...base, unsettledMerges: [{ ...silent, forge: 'unknown' }], unsettledMergesRead: 'ok',
    });
  });
  it('shows only the known merge fields in status', async () => {
    const shown = merge(63, 'unknown');
    const s = await setup({ move: 'switch', reader: async () => ({ status: 'ok', merges: [{ ...shown, extra: 'not-yours' }] }) });
    expect(await s.useCase.execute({ move: 'status' })).toEqual({ ...baseStatus, unsettledMerges: [shown], unsettledMergesRead: 'ok' });
  });
  it('takes the age of a merge from before the question', async () => {
    for (const move of ['switch', 'retire'] as const) {
      const young = merge(21, 'not-merged', iso(-SETTLE_MS + 1));
      const s = await setup({ move, reader: async () => { s.h.clock.now = iso(60_000); return { status: 'ok', merges: [young] }; } });
      expect(await s.useCase.execute(requestFor(move))).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-21'] });
      expect(await s.useCase.execute(requestFor(move))).toEqual(expectedCompleted(move, defaultNow(move)));
    }
  });
  it('a repeated switch asks again until it is completed', async () => {
    const s = await setup({ move: 'switch', autoAnswer: false });
    const request = switchRequest();
    expect(await s.useCase.execute(request)).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    expect((await journalEntries(s.h, 'cutover/switch@0')).some((entry) => entry.kind === 'intent')).toBe(true);
    expect(s.shell?.revision).toBe(1);
    s.shell!.autoAnswer = true;
    s.reader.mockImplementation(async () => ({ status: 'ok', merges: [merge(33, 'unknown')] }));
    const before = await s.state();
    expect(await s.useCase.execute(request)).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-33'] });
    expect(await s.state()).toEqual(before);
    s.reader.mockImplementation(async () => ({ status: 'ok', merges: [] }));
    expect(await s.useCase.execute(request)).toEqual(expectedCompleted('switch', NOW));
    const calls = s.reader.mock.calls.length;
    s.reader.mockImplementation(async () => ({ status: 'ok', merges: [merge(33, 'unknown')] }));
    expect(await s.useCase.execute(request)).toEqual(expectedCompleted('switch', NOW, true));
    expect(s.reader).toHaveBeenCalledTimes(calls);
  });
  it('asks after the daemon pause and the ledger, and before the train pause', async () => {
    const events: string[] = [];
    const merges = [merge(44, 'unknown')];
    const reader: Reader = async () => { events.push('merges'); return { status: 'ok', merges }; };
    const withEvents = (s: Setup, overrides: Partial<ManageCutoverDependencies> = {}): ManageCutoverUseCase =>
      new ManageCutoverUseCase({
        ...s.h.deps, ...readers(), readUnsettledMerges: reader,
        daemonPauseRead: { read: async () => { events.push('daemon-pause'); return s.h.deps.daemonPauseRead.read(); } },
        trainPauseRead: { read: async () => { events.push('train-pause'); return s.h.deps.trainPauseRead.read(); } },
        ...overrides,
      });
    const first = await setup({ move: 'switch', daemonPaused: false });
    expect(await withEvents(first).execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'daemon-not-paused' });
    expect(events).toEqual(['daemon-pause']);
    events.length = 0;
    const second = await setup({ move: 'switch' });
    expect(await withEvents(second).execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-44'] });
    expect(events).toEqual(['daemon-pause', 'merges']);
    events.length = 0;
    const third = await setup({ move: 'retire', shellStop: null });
    expect(await withEvents(third).execute(retireRequest())).toEqual({ outcome: 'refused', reason: 'shell-stop-not-bound' });
    expect(events).toEqual([]);
    const fourth = await setup({ move: 'retire' });
    expect(await withEvents(fourth, { shellStop: new StopMark(), readRetirementLedger: async () => { events.push('ledger'); return { status: 'absent' }; } })
      .execute(retireRequest())).toEqual({ outcome: 'refused', reason: 'retirement-ledger-absent' });
    expect(events).toEqual(['ledger']);
    events.length = 0;
    const fifth = await setup({ move: 'retire' });
    expect(await withEvents(fifth, { shellStop: new StopMark(), readRetirementLedger: async () => { events.push('ledger'); return { status: 'ok', ledger: validRetirementLedger() }; } })
      .execute(retireRequest())).toEqual({ outcome: 'refused', reason: 'merge-result-unknown', failed: ['pull-44'] });
    expect(events).toEqual(['ledger', 'merges']);
  });
  it('shows each merge with what the forge says', async () => {
    const shown = [merge(7, 'merged', iso(-60_000)), merge(9, 'not-merged', iso(-SETTLE_MS)), merge(11, 'unknown')];
    expect(await (await setup({ move: 'switch', merges: shown })).useCase.execute({ move: 'status' }))
      .toEqual({ ...baseStatus, unsettledMerges: shown, unsettledMergesRead: 'ok' });
  });
  it('shows the status when the journal cannot be read', async () => {
    const readersToTry: readonly Reader[] = [async () => ({ status: 'unreadable' }), async () => { throw new Error('forge silent'); }, async () => ({ status: 'ok', merges: [merge(7, 'unknown')] })];
    for (const [index, reader] of readersToTry.entries()) {
      const late = index === 2;
      const s = await setup({ move: 'switch', reader: late
        ? async () => { s.h.clock.now = FUTURE_DEADLINE; return { status: 'ok', merges: [merge(7, 'unknown')] }; }
        : reader });
      const result = await s.useCase.execute({ move: 'status', deadlineIso: FUTURE_DEADLINE });
      expect(result).toEqual({ ...baseStatus, unsettledMergesRead: 'unreadable' });
      expect(Object.keys(result)).not.toContain('unsettledMerges');
    }
  });
  it('a rollback and a release of the shell never wait for it', async () => {
    const shell = Object.assign(new StopMark(), { revision: 1, answer: true, lifted: 1 });
    for (const mode of ['rollback', 'release-shell'] as const) {
      const h = await harness({ seed: switchedRecord(1, false), daemonPaused: true });
      const reader = vi.fn<Reader>(async () => ({ status: 'ok', merges: [merge(55, 'unknown')] }));
      const useCase = new ManageCutoverUseCase({ ...h.deps, shellStop: shell, platformMergeIdle: async () => ({ status: 'idle' }), readUnsettledMerges: reader });
      const request = mode === 'rollback' ? rollbackRequest() : { move: 'release-shell', expectedRevision: 1, nowIso: NOW };
      expect(await useCase.execute(request)).toEqual(mode === 'rollback'
        ? { outcome: 'completed', move: 'rollback', key: 'cutover/rollback@1', replayed: false, state: 'rolled-back', revision: 2,
            record: { schemaVersion: 1, revision: 2, state: 'rolled-back', updatedAtIso: NOW, switchedAtIso: SWITCHED_AT, rolledBackAtIso: NOW, retiredAtIso: null, relaunchPlanDigest: PLAN_DIGEST, trainPauseSetByCutover: false } }
        : { outcome: 'completed', move: 'release-shell', state: 'shadow', revision: 2,
            record: { schemaVersion: 1, revision: 2, state: 'shadow', updatedAtIso: NOW, switchedAtIso: null, rolledBackAtIso: null, retiredAtIso: null, relaunchPlanDigest: null, trainPauseSetByCutover: false },
            nextStep: null });
      expect(reader).not.toHaveBeenCalled();
      expect(shell.revision).toBeNull();
      expect(shell.lifted).toBe(2);
    }
  });
  it('answers exactly as before without the dependency', async () => {
    const s = await setup({ move: 'switch', withoutUnsettledReader: true });
    const status = await s.useCase.execute({ move: 'status' });
    expect(status).toEqual(baseStatus);
    expect(Object.keys(status)).toEqual(['outcome', 'move', 'state', 'revision', 'record', 'daemonStatus', 'daemonLastTickOutcome', 'daemonPause', 'trainPause', 'withinRollbackWindow']);
    expect(await s.useCase.execute(switchRequest())).toEqual(expectedCompleted('switch', NOW));
  });
});
